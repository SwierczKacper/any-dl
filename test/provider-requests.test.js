import assert from 'node:assert/strict';
import test from 'node:test';

import * as kick from '../src/providers/kick.js';
import * as twitch from '../src/providers/twitch.js';

/**
 * What the providers actually send, and what they make of the answers.
 *
 * The details pinned here are the ones that broke real downloads: Twitch
 * persisted-query hashes, a Chrome user-agent on web.kick.com, a missing section
 * of Kick's playback body. `fetch` is replaced for the length of each test, so
 * nothing leaves the machine; a request the test did not expect fails loudly.
 */
async function withFetch(answer, run) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const call = {
			url: String(url),
			method: init.method ?? 'GET',
			headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
			body: init.body == null ? null : String(init.body),
		};
		calls.push(call);
		const reply = await answer(call, calls.length - 1);
		if (reply === undefined) throw new Error(`unexpected request: ${call.method} ${call.url}`);
		if (reply instanceof Response) return reply;
		if (typeof reply === 'string') return new Response(reply);
		return new Response(JSON.stringify(reply), { headers: { 'Content-Type': 'application/json' } });
	};
	try {
		return await run(calls);
	} finally {
		globalThis.fetch = original;
	}
}

const gqlBody = (call) => JSON.parse(call.body);

// --- Twitch --------------------------------------------------------------------

const TOKEN = { value: JSON.stringify({ authorization: { forbidden: false, reason: '' } }), signature: 'sig123' };
const VIDEO = {
	id: '2832871456',
	title: '  A stream ',
	lengthSeconds: 3600,
	publishedAt: '2026-12-01T10:00:00Z',
	viewCount: 42,
	owner: { login: 'somechannel' },
	game: { name: 'Chess' },
};

test('Twitch queries are sent in full, never as persisted-query hashes', async () => {
	await withFetch(
		(call) => {
			const { query } = gqlBody(call);
			if (/moments/.test(query)) return { data: { video: { lengthSeconds: 3600, moments: { edges: [] } } } };
			return { data: { video: VIDEO, videoPlaybackAccessToken: TOKEN } };
		},
		async (calls) => {
			await twitch.getVideo('2832871456');
			assert.ok(calls.length >= 1);
			for (const call of calls) {
				assert.equal(call.url, 'https://gql.twitch.tv/gql');
				assert.equal(call.method, 'POST');
				assert.equal(call.headers['client-id'], 'kimne78kx3ncx6brgo4mv6wki5h1ko');
				const body = gqlBody(call);
				assert.equal(typeof body.query, 'string');
				assert.match(body.query, /query \(/);
				assert.equal(body.extensions, undefined, 'no persistedQuery extension');
				assert.equal(body.operationName, undefined);
			}
		}
	);
});

test('a Twitch VOD becomes a signed usher playlist and carries its chapters', async () => {
	await withFetch(
		(call) => {
			const { query, variables } = gqlBody(call);
			assert.equal(variables.id, '2832871456');
			if (/moments/.test(query)) {
				return {
					data: {
						video: {
							lengthSeconds: 3600,
							moments: {
								edges: [
									{ node: { positionMilliseconds: 0, durationMilliseconds: 0, details: { game: { displayName: 'Chess' } } } },
									{ node: { positionMilliseconds: 1_800_000, durationMilliseconds: 0, details: { game: { displayName: 'Go' } } } },
								],
							},
						},
					},
				};
			}
			return { data: { video: VIDEO, videoPlaybackAccessToken: TOKEN } };
		},
		async () => {
			const media = await twitch.getVideo('2832871456');
			assert.equal(media.kind, 'vod');
			assert.equal(media.title, 'A stream');
			assert.equal(media.channel, 'somechannel');
			assert.equal(media.durationSec, 3600);
			assert.equal(media.category, 'Chess');
			const url = new URL(media.masterUrl);
			assert.equal(`${url.origin}${url.pathname}`, 'https://usher.ttvnw.net/vod/2832871456.m3u8');
			assert.equal(url.searchParams.get('sig'), 'sig123');
			assert.equal(url.searchParams.get('token'), TOKEN.value);
			assert.equal(url.searchParams.get('allow_audio_only'), null);
			assert.deepEqual(media.chapters.map((c) => [c.title, c.startSec, c.durationSec]), [
				['Chess', 0, 1800],
				['Go', 1800, 1800],
			]);
		}
	);
});

test('a Twitch VOD still downloads when its chapters cannot be had', async () => {
	await withFetch(
		(call) => {
			if (/moments/.test(gqlBody(call).query)) return { errors: [{ message: 'service error' }] };
			return { data: { video: VIDEO, videoPlaybackAccessToken: TOKEN } };
		},
		async () => {
			const media = await twitch.getVideo('2832871456');
			assert.deepEqual(media.chapters, []);
			assert.ok(media.masterUrl);
		}
	);
});

test('a sub-only Twitch VOD is explained from its token, not left to 403 at the CDN', async () => {
	const forbidden = { value: JSON.stringify({ authorization: { forbidden: true, reason: 'subscriber only' } }), signature: 's' };
	await withFetch(
		(call) =>
			/moments/.test(gqlBody(call).query)
				? { data: { video: null } }
				: { data: { video: VIDEO, videoPlaybackAccessToken: forbidden } },
		async () => {
			await assert.rejects(twitch.getVideo('2832871456'), (error) => {
				assert.equal(error.name, 'UserFacingError');
				assert.match(error.message, /will not play video 2832871456: subscriber only/);
				assert.match(error.hint, /Subscriber-only/);
				return true;
			});
		}
	);
});

test('a Twitch VOD with no token, or that does not exist, says which', async () => {
	await withFetch(
		(call) => (/moments/.test(gqlBody(call).query) ? { data: {} } : { data: { video: VIDEO, videoPlaybackAccessToken: null } }),
		() => assert.rejects(twitch.getVideo('1'), /would not issue a playback token/)
	);
	await withFetch(
		(call) => (/moments/.test(gqlBody(call).query) ? { data: {} } : { data: { video: null } }),
		() => assert.rejects(twitch.getVideo('1'), /Twitch has no video 1/)
	);
});

test('a GraphQL error from Twitch becomes a user-facing message', async () => {
	await withFetch(
		() => ({ errors: [{ message: 'PersistedQueryNotFound' }] }),
		() => assert.rejects(twitch.getChannelVods('x'), (error) => error.name === 'UserFacingError' && /rejected the request: PersistedQueryNotFound/.test(error.message))
	);
});

test('Twitch clip listings only ever ask for VIEWS_DESC, and say when the cap cut them short', async () => {
	const notes = [];
	await withFetch(
		(call) => {
			const { query, variables } = gqlBody(call);
			assert.match(query, /sort: VIEWS_DESC/);
			assert.doesNotMatch(query, /CREATED_AT/);
			assert.equal(variables.period, 'LAST_WEEK');
			assert.equal(variables.first, 100, 'a date sort filters afterwards, so it asks for the whole page');
			return {
				data: {
					user: {
						clips: {
							pageInfo: { hasNextPage: true },
							edges: [{ node: { slug: 'Slug-abc', title: 'Clip', durationSeconds: 30, createdAt: '2026-12-01T00:00:00Z', viewCount: 9 } }],
						},
					},
				},
			};
		},
		async () => {
			const clips = await twitch.getChannelClips('somechannel', { period: 'week', sort: 'date', onLimit: (n) => notes.push(n) });
			assert.equal(clips.length, 1);
			assert.equal(clips[0].id, 'Slug-abc');
			assert.equal(clips[0].channel, 'somechannel', 'falls back to the channel asked for');
			assert.equal(notes.length, 1);
			assert.match(notes[0], /100 most-viewed clips of the past week/);
		}
	);
});

test('a Twitch channel listing caps a page at 100 and explains an unknown login', async () => {
	await withFetch(
		(call) => {
			assert.equal(gqlBody(call).variables.first, 100);
			return { data: { user: { videos: { edges: [{ node: VIDEO }] } } } };
		},
		async () => {
			const vods = await twitch.getChannelVods('somechannel', { limit: 500 });
			assert.equal(vods[0].id, '2832871456');
		}
	);
	await withFetch(
		() => ({ data: { user: null } }),
		() => assert.rejects(twitch.getChannelVods('nobody'), /Twitch has no channel "nobody"/)
	);
});

test('a Twitch clip comes back with its signed sizes, tallest first', async () => {
	await withFetch(
		() => ({
			data: {
				clip: {
					slug: 'Slug-abc',
					title: 'Clip',
					durationSeconds: 30,
					broadcaster: { login: 'somechannel' },
					videoQualities: [
						{ quality: '360', sourceURL: 'https://clips.example/360.mp4' },
						{ quality: '1080', frameRate: 60, sourceURL: 'https://clips.example/1080.mp4' },
					],
					playbackAccessToken: TOKEN,
				},
			},
		}),
		async () => {
			const clip = await twitch.getClip('Slug-abc');
			assert.deepEqual(clip.variants.map((v) => v.name), ['1080p60', '360p']);
			assert.equal(new URL(clip.variants[0].url).searchParams.get('sig'), 'sig123');
		}
	);
	await withFetch(
		() => ({ data: { clip: null } }),
		() => assert.rejects(twitch.getClip('gone'), /Twitch has no clip "gone"/)
	);
});

test('resolvePlayable asks Twitch only for an entry that has no stream yet', async () => {
	const ready = { kind: 'vod', id: '1', masterUrl: 'https://usher.example/1.m3u8' };
	await withFetch(() => undefined, async (calls) => {
		assert.equal(await twitch.resolvePlayable(ready), ready);
		assert.equal(calls.length, 0);
	});
});

test('getLive returns null for an offline channel and a playlist for a live one', async () => {
	await withFetch(
		() => ({ data: { user: { login: 'somechannel', stream: null }, streamPlaybackAccessToken: TOKEN } }),
		async () => assert.equal(await twitch.getLive('somechannel'), null)
	);
	await withFetch(
		() => ({
			data: {
				user: { login: 'somechannel', stream: { id: 77, title: 'Live', createdAt: '2026-12-01T00:00:00Z', viewersCount: 5 } },
				streamPlaybackAccessToken: TOKEN,
			},
		}),
		async () => {
			const live = await twitch.getLive('somechannel');
			assert.equal(live.kind, 'live');
			assert.equal(live.id, '77');
			assert.match(live.masterUrl, /^https:\/\/usher\.ttvnw\.net\/api\/channel\/hls\/somechannel\.m3u8\?/);
		}
	);
});

// --- Kick ----------------------------------------------------------------------

const KICK_ID = '01937d6e-8000-7000-8000-000000000001';
const IVS = 'https://stream.kick.com/abc123/ivs/v1/111/222/2026/12/1/10/0/xyz/media';

test('Kick playback is asked of web.kick.com with a generic user-agent and the full body', async () => {
	await withFetch(
		(call) => {
			if (call.url.endsWith('/playback')) {
				return {
					playback_url: { thumbnail: `${IVS}/thumbnails/thumb0.jpg`, vod: 'https://proxy.example/v.m3u8' },
					video_session: { video_title: ' Title ', video_duration: 7200, video_series: 'chan' },
				};
			}
			return undefined;
		},
		async (calls) => {
			const media = await kick.getVideo(KICK_ID, { channel: 'chan' });
			const [call] = calls;
			assert.equal(call.url, `https://web.kick.com/api/v1/stream/${KICK_ID}/playback`);
			assert.equal(call.method, 'POST');
			// A Chrome user-agent from Node's TLS is refused by Cloudflare here.
			assert.equal(call.headers['user-agent'], 'Mozilla/5.0');
			assert.doesNotMatch(call.headers['user-agent'], /Chrome|HeadlessChrome/);
			assert.equal(call.headers['x-app-platform'], 'web');
			assert.deepEqual(JSON.parse(call.body), kick.playbackRequestBody(KICK_ID, 'chan'));

			assert.equal(media.masterUrl, `${IVS}/hls/master.m3u8`);
			assert.equal(media.title, 'Title');
			assert.equal(media.durationSec, 7200);
			// No listing to read it from: the start time comes out of the UUIDv7.
			assert.equal(media.startTime, new Date(0x01937d6e8000).toISOString());
		}
	);
});

test('a Kick VOD takes its start time and views from the channel listing when it can', async () => {
	await withFetch(
		(call) => {
			if (call.url.endsWith('/playback')) {
				return { playback_url: { thumbnail: `${IVS}/thumbnails/t.jpg` }, video_session: { creator_id: 555, video_series: 'chan' } };
			}
			if (call.url === 'https://web.kick.com/api/v1/channels/555/videos') {
				assert.equal(call.headers['user-agent'], 'Mozilla/5.0');
				return { data: [{ id: KICK_ID, title: 'Listed', start_time: '2026-12-01 10:00:00', duration: 5400, viewer_count: 12 }] };
			}
			return undefined;
		},
		async () => {
			const media = await kick.getVideo(KICK_ID);
			assert.equal(media.title, 'Listed');
			assert.equal(media.durationSec, 5400, 'the web listing gives seconds, not milliseconds');
			assert.equal(media.views, 12);
			assert.equal(media.channel, 'chan');
		}
	);
});

test('a Kick VOD without a thumbnail is traced through the ad proxy to the plain recording', async () => {
	await withFetch(
		(call) => {
			if (call.url.endsWith('/playback')) return { playback_url: { vod: 'https://proxy.example/master.m3u8' }, video_session: {} };
			if (call.url === 'https://proxy.example/master.m3u8') {
				assert.equal(call.headers['user-agent'], 'Mozilla/5.0');
				return '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant/index.m3u8\n';
			}
			if (call.url === 'https://proxy.example/variant/index.m3u8') return `#EXTM3U\n#EXTINF:2,\n${IVS}/hls/1080p60/0.ts\n`;
			return undefined;
		},
		async () => {
			const media = await kick.resolvePlayable({ kind: 'vod', id: KICK_ID, channel: 'chan' });
			assert.equal(media.masterUrl, `${IVS}/hls/master.m3u8`);
		}
	);
});

test('a Kick proxy that cannot be read falls back to the proxy URL itself', async () => {
	await withFetch(
		(call) => {
			if (call.url.endsWith('/playback')) return { playback_url: { vod: 'https://proxy.example/master.m3u8' } };
			return new Response('nope', { status: 500 });
		},
		async () => {
			const media = await kick.resolvePlayable({ kind: 'vod', id: KICK_ID });
			assert.equal(media.masterUrl, 'https://proxy.example/master.m3u8');
		}
	);
});

test('a Kick VOD the endpoint does not know is reported as expired or private', async () => {
	for (const status of [400, 404]) {
		await withFetch(
			() => new Response('{}', { status }),
			() =>
				assert.rejects(kick.getVideo(KICK_ID), (error) => /was not found on Kick/.test(error.message) && /30 days/.test(error.hint))
		);
	}
	await withFetch(
		() => ({ playback_url: {} }),
		() => assert.rejects(kick.getVideo(KICK_ID), /has no playable source/)
	);
});
