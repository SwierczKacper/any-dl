import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { run } from '../src/cli.js';
import { getText } from '../src/http.js';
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

const fixture = (name) => JSON.parse(readFileSync(new URL(`../scripts/fixtures/twitch/${name}`, import.meta.url), 'utf8'));

test('Twitch clip listings ask for VIEWS_DESC in time windows, never a next page or CREATED_AT', async () => {
	const now = Date.parse('2026-12-21T00:00:00Z');
	const windows = [];
	await withFetch(
		(call) => {
			const { query, variables } = gqlBody(call);
			assert.match(query, /sort: VIEWS_DESC, startAt: \$from, endAt: \$to/);
			assert.doesNotMatch(query, /CREATED_AT|after:/);
			windows.push([variables.from, variables.to]);
			// The whole week has more than a page; each half fits.
			if (windows.length === 1) return fixture('clips-window.json');
			return { data: { user: { clips: { pageInfo: { hasNextPage: false }, edges: [] } } } };
		},
		async () => {
			const clips = await twitch.getChannelClips('somechannel', { period: 'week', sort: 'date', limit: null, now });
			assert.equal(clips.length, 3);
			assert.equal(clips[0].channel, 'xqc');
			assert.ok(clips[0].views >= clips[1].views, 'kept in the order Twitch gave');
		}
	);
	assert.deepEqual(windows, [
		['2026-12-14T00:00:00.000Z', '2026-12-21T00:10:00.000Z'],
		['2026-12-17T12:00:00.000Z', '2026-12-21T00:10:00.000Z'],
		['2026-12-14T00:00:00.000Z', '2026-12-17T12:00:00.000Z'],
	]);
});

test('a Twitch channel listing of up to 100 VODs is one request, newest first', async () => {
	await withFetch(
		(call) => {
			const { variables } = gqlBody(call);
			assert.equal(variables.sort, 'TIME');
			assert.equal(variables.first, 20);
			return { data: { user: { videos: { totalCount: 1, pageInfo: { hasNextPage: false }, edges: [{ node: VIDEO }] } } } };
		},
		async () => assert.equal((await twitch.getChannelVods('somechannel'))[0].id, '2832871456')
	);
});

test('past 100 VODs the oldest page is asked for too, and the stretch between them is said', async () => {
	const notes = [];
	const sorts = [];
	await withFetch(
		(call) => {
			const { variables } = gqlBody(call);
			sorts.push(variables.sort);
			assert.equal(variables.first, 100);
			return fixture(variables.sort === 'TIME' ? 'vods-newest.json' : 'vods-oldest.json');
		},
		async () => {
			const vods = await twitch.getChannelVods('lirik', { limit: Infinity, onLimit: (n) => notes.push(n) });
			assert.equal(vods.length, 6);
			const times = vods.map((vod) => vod.startTime);
			assert.deepEqual(times, [...times].sort().reverse(), 'newest first across both pages');
		}
	);
	assert.deepEqual(sorts, ['TIME', 'TIME_ASC']);
	assert.equal(notes.length, 1);
	assert.match(notes[0], /newest and oldest 100 VODs; about 730 VODs between 2024-08-\d\d and 2026-12-\d\d cannot be reached/);
});

test('the next page of a Twitch listing is refused with an integrity check, and says so', async () => {
	await withFetch(
		() => fixture('next-page-refused.json'),
		() => assert.rejects(twitch.getChannelVods('lirik'), /rejected the request: failed integrity check/)
	);
});

test('a Twitch channel listing explains an unknown login', async () => {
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
		async (calls) => {
			const live = await twitch.getLive('somechannel');
			// As "site" an anonymous viewer gets a preroll instead of the broadcast.
			assert.match(gqlBody(calls[0]).query, /streamPlaybackAccessToken\([^)]*playerType: "popout"/);
			assert.equal(live.kind, 'live');
			assert.equal(live.id, '77');
			assert.match(live.masterUrl, /^https:\/\/usher\.ttvnw\.net\/api\/channel\/hls\/somechannel\.m3u8\?/);
		}
	);
});

test('getLiveArchive finds the VOD Twitch is writing of the running broadcast', async () => {
	const media = { kind: 'live', id: '77', channel: 'somechannel' };
	const answers = (stream, token = TOKEN) => (call) =>
		/archiveVideo/.test(JSON.stringify(call.body ?? call)) ? { data: { user: { stream } } } : { data: { videoPlaybackAccessToken: token } };

	await withFetch(answers({ id: 77, archiveVideo: { id: '2968' } }), async (calls) => {
		assert.match(await twitch.getLiveArchive(media), /^https:\/\/usher\.ttvnw\.net\/vod\/2968\.m3u8\?/);
		assert.equal(calls.length, 2);
	});
	// No VODs kept, offline by now, or already on to another broadcast.
	for (const stream of [{ id: 77, archiveVideo: null }, null, { id: 78, archiveVideo: { id: '2969' } }]) {
		await withFetch(answers(stream), async () => assert.equal(await twitch.getLiveArchive(media), null));
	}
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

test('adverts at the start of a Kick VOD do not hide the recording behind them', async () => {
	const advert = '#EXTINF:6,\n../../../../segment/abc/production-kick-vod/def/0/0\n';
	await withFetch(
		(call) => {
			if (call.url.endsWith('/playback')) return { playback_url: { thumbnail: '', vod: 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=x' } };
			if (call.url.startsWith('https://web.kick.com/api/v1/stream/manifest.m3u8')) return '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://proxy.example/v1/manifest/abc/production-kick-vod/def/0.m3u8\n';
			if (call.url.endsWith('/0.m3u8')) return `#EXTM3U\n${advert.repeat(4)}#EXT-X-DISCONTINUITY\n#EXTINF:10,\n${IVS}/hls/1080p60/0.ts\n`;
			return undefined;
		},
		async () => assert.equal((await kick.resolvePlayable({ kind: 'vod', id: KICK_ID, channel: 'chan' })).masterUrl, `${IVS}/hls/master.m3u8`)
	);
});

test('web.kick.com is never told that Node is Chrome, other hosts still are', async () => {
	await withFetch(
		() => 'ok',
		async (calls) => {
			await getText('https://web.kick.com/api/v1/stream/manifest.m3u8?init=x');
			await getText('https://stream.kick.com/master.m3u8');
			assert.equal(calls[0].headers['user-agent'], 'Mozilla/5.0');
			assert.match(calls[1].headers['user-agent'], /Chrome/);
		}
	);
});

test('a Kick proxy that cannot be read is asked again, and is then an error rather than a download with adverts', async () => {
	const MASTER = 'https://proxy.example/master.m3u8';
	const VARIANT = 'https://proxy.example/v.m3u8';
	const segment = 'https://stream.kick.com/p/ivs/v1/1/a/media/hls/720p60/0.ts';
	const get = async (answers) => {
		const waits = [];
		const wait = async (ms) => void waits.push(ms);
		const asked = [];
		const media = await withFetch(
			(call) => {
				if (call.url.endsWith('/playback')) return { playback_url: { vod: MASTER } };
				asked.push(call.url);
				return answers(call.url, asked.length);
			},
			() => kick.getVideo(KICK_ID, { wait }).catch((error) => ({ error }))
		);
		return { media, waits, asked };
	};
	const good = (url, first) => (url === MASTER ? '#EXTM3U\nv.m3u8\n' : `#EXTM3U\n#EXTINF:2,\n${first}\n`);

	const once = await get((url, n) => (n === 2 ? new Response('', { status: 503 }) : good(url, segment)));
	assert.equal(once.media.masterUrl, 'https://stream.kick.com/p/ivs/v1/1/a/media/hls/master.m3u8');
	assert.deepEqual(once.waits, [1000]);
	assert.deepEqual(once.asked, [MASTER, VARIANT, VARIANT]);

	const never = await get(() => new Response('nope', { status: 500 }));
	assert.match(never.media.error.message, /HTTP 500/);
	assert.deepEqual(never.waits, [1000, 4000]);

	// Read, and pointing nowhere else: the proxy is all there is.
	const other = await get((url) => good(url, 'https://proxy.example/0.ts'));
	assert.equal(other.media.masterUrl, MASTER);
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

const KICK_CHANNEL = 'https://kick.com/api/v2/channels/chan';
const noBrowser = { viaBrowser: () => assert.fail('no browser expected'), chromePath: () => assert.fail('no browser expected') };

test('a Kick channel is looked up with a plain request, then listed by its numeric id', async () => {
	await withFetch(
		(call) => {
			if (call.url === KICK_CHANNEL) return { id: 555, slug: 'chan' };
			if (call.url === 'https://web.kick.com/api/v1/channels/555/videos') {
				return { data: [{ id: KICK_ID, title: 'Listed', start_time: '2026-12-01 10:00:00', duration: 60 }] };
			}
			return undefined;
		},
		async (calls) => {
			const [vod] = await kick.getChannelVods('chan');
			assert.equal(vod.title, 'Listed');
			assert.equal(calls[0].headers['user-agent'], 'Mozilla/5.0');
		}
	);
});

test('a Kick channel or clip that does not exist is said to be missing, without a browser', async () => {
	await withFetch(
		() => new Response('{"message":"not found"}', { status: 404 }),
		async () => {
			await assert.rejects(kick.getChannelVods('chan'), /Channel "chan" not found on Kick/);
			await assert.rejects(kick.getChannelClips('chan'), /Channel "chan" not found on Kick/);
			await assert.rejects(kick.getClip('clip_X'), /Clip clip_X has no downloadable video/);
			await assert.rejects(kick.kickApi('/v2/channels/chan', noBrowser), { status: 404 });
		}
	);
});

test('Kick is asked through the browser when it refuses a plain request or answers with a challenge page', async () => {
	for (const refusal of [() => new Response('no', { status: 403 }), () => new Response('no', { status: 429 }), () => '<html>Just a moment</html>']) {
		await withFetch(refusal, async () => {
			const asked = [];
			const viaBrowser = async (url) => {
				asked.push(url);
				return { id: 555 };
			};
			assert.deepEqual(await kick.kickApi('/v2/channels/chan', { viaBrowser, chromePath: () => '/chrome' }), { id: 555 });
			assert.deepEqual(asked, [KICK_CHANNEL]);
		});
	}
});

test('a server error at Kick is reported as it is, not retried in a browser', async () => {
	await withFetch(
		() => new Response('oops', { status: 500 }),
		() => assert.rejects(kick.kickApi('/v2/channels/chan', noBrowser), { status: 500 })
	);
});

test('with no browser to fall back on, the refusal is reported rather than a missing Chrome', async () => {
	const without = { viaBrowser: noBrowser.viaBrowser, chromePath: () => null };
	await withFetch(
		() => new Response('no', { status: 429, headers: { 'Retry-After': '30' } }),
		() =>
			assert.rejects(
				kick.kickApi('/v2/channels/chan', without),
				(error) => error.status === 429 && error.retryAfter === '30' && /refused the request \(HTTP 429\)/.test(error.message) && /Wait a minute/.test(error.hint)
			)
	);
	await withFetch(
		() => Promise.reject(new TypeError('fetch failed')),
		() => assert.rejects(kick.kickApi('/v2/channels/chan', without), /Could not reach kick\.com/)
	);
});

test("getLiveArchive finds Kick's recording of the running broadcast through the video list", async () => {
	const dvr = `${IVS}/hls/byte-range-multivariant.m3u8`;
	const site = (videos, playback) => (call) => {
		if (call.url.endsWith('/v2/channels/chan')) return { id: 42 };
		if (call.url.endsWith('/channels/42/videos')) return { data: videos };
		if (call.url.endsWith(`/stream/${KICK_ID}/playback`)) return { playback_url: playback };
		return undefined;
	};
	const media = { kind: 'live', id: '145', channel: 'chan' };
	const running = [{ id: 'older', is_live: false }, { id: KICK_ID, is_live: true }];
	await withFetch(site(running, { dvr }), async () => assert.equal(await kick.getLiveArchive(media), dvr));
	await withFetch(site(running, { dvr: '' }), async () => assert.equal(await kick.getLiveArchive(media), null));
	await withFetch(site([{ id: 'older', is_live: false }], { dvr }), async () => assert.equal(await kick.getLiveArchive(media), null));

	// The broadcast before this one can still be marked as live for a moment.
	const dated = { ...media, startTime: '2026-12-26T00:44:14.000000Z' };
	const at = (start_time) => site([{ id: KICK_ID, is_live: true, start_time }], { dvr });
	await withFetch(at('2026-12-26T00:44:09Z'), async () => assert.equal(await kick.getLiveArchive(dated), dvr));
	await withFetch(at('2026-12-25T20:10:00Z'), async () => assert.equal(await kick.getLiveArchive(dated), null));
});

// --- Kick refusing playback for a while ------------------------------------------

const refusal = (status, retryAfter) => new Response('{}', { status, headers: retryAfter == null ? {} : { 'Retry-After': String(retryAfter) } });
const PLAYABLE = { playback_url: { thumbnail: `${IVS}/thumbnails/t.jpg` }, video_session: {} };

/** resolvePlayable with a clock of its own, against `answers` given in turn. */
async function askKick(answers, { items = 1, signal = null, onSleep = null } = {}) {
	const waits = [];
	const said = [];
	const results = [];
	const ask = kick.createRefusalRetry({
		wait: async (ms) => {
			waits.push(ms);
			onSleep?.();
		},
	});
	const queue = [...answers];
	await withFetch(
		() => (queue.length > 1 ? queue.shift() : queue[0]).clone?.() ?? PLAYABLE,
		async (calls) => {
			for (let i = 0; i < items; i += 1) {
				const before = calls.length;
				const waited = waits.length;
				const outcome = await kick
					.resolvePlayable({ kind: 'vod', id: KICK_ID, channel: 'chan' }, { ask, signal, onWait: (message) => said.push(message) })
					.catch((error) => error);
				results.push({ outcome, requests: calls.length - before, waits: waits.slice(waited) });
			}
		}
	);
	return { results, said };
}

test('a playback request Kick refuses is asked again after a wait', async () => {
	for (const status of [403, 429]) {
		const { results, said } = await askKick([refusal(status), refusal(status), PLAYABLE]);
		assert.equal(results[0].outcome.masterUrl, `${IVS}/hls/master.m3u8`);
		assert.deepEqual(results[0].waits, [5_000, 20_000]);
		assert.deepEqual(said, [5, 20].map((s) => `Kick refused the playback request (HTTP ${status}); asking again in ${s} s.`));
	}
	// Any other answer is one.
	for (const status of [401, 404, 500]) {
		const { results } = await askKick([refusal(status)]);
		assert.ok(results[0].outcome instanceof Error);
		assert.equal(results[0].requests, 1, String(status));
	}
});

test('a refusal that lasts is explained, and later items hardly wait', async () => {
	const { results } = await askKick([refusal(403)], { items: 3 });
	assert.deepEqual(results.map((result) => result.waits), [[5_000, 20_000], [2_000], [2_000]]);
	for (const { outcome } of results) {
		assert.equal(outcome.name, 'UserFacingError');
		assert.equal(outcome.message, 'Kick keeps refusing the playback request (HTTP 403).');
		assert.match(outcome.hint, /run the same command again/);
		assert.equal(outcome.status, 403);
	}
	// Once one is served the refusal is over, or was about that one item only.
	const mixed = await askKick([refusal(403), refusal(403), refusal(403), PLAYABLE, refusal(403), PLAYABLE], { items: 3 });
	assert.deepEqual(mixed.results.map((result) => result.waits), [[5_000, 20_000], [], [5_000]]);
	assert.ok(mixed.results[2].outcome.masterUrl);
});

test('Retry-After is honoured within a limit on all the waiting', async () => {
	const asked = await askKick([refusal(429, 12), refusal(429, 3), PLAYABLE]);
	assert.deepEqual(asked.results[0].waits, [12_000, 20_000], 'never less than planned');

	const tooLong = await askKick([refusal(429, 600)], { items: 2 });
	assert.deepEqual(tooLong.results.map((result) => [result.waits, result.requests]), [[[], 1], [[], 1]]);
	assert.match(tooLong.results[0].outcome.message, /HTTP 429, asking to wait 600 s/);

	const adding = await askKick([refusal(429, 50)], { items: 2 });
	assert.deepEqual(adding.results.map((result) => result.waits), [[50_000], []], 'a minute in all, then five seconds');
});

test('Ctrl+C ends the wait for Kick', async () => {
	const controller = new AbortController();
	const { results } = await askKick([refusal(403)], { signal: controller.signal, onSleep: () => controller.abort() });
	assert.equal(results[0].outcome, controller.signal.reason);
	assert.equal(results[0].requests, 1);
});

// --- An empty channel ----------------------------------------------------------

/** The command itself with its output collected: `[]` on stdout, or the error. */
async function list(args, answer) {
	const out = [];
	const { write } = process.stdout;
	const { write: writeErr } = process.stderr;
	// Only the listing: the test runner reports over stdout as well.
	process.stdout.write = function capture(chunk, ...rest) {
		if (typeof chunk === 'string' && chunk.startsWith('[')) return out.push(chunk) > 0;
		return write.call(this, chunk, ...rest);
	};
	process.stderr.write = () => true;
	try {
		const code = await withFetch(answer, () => run(args));
		return { code, out: out.join('') };
	} catch (error) {
		return { error, out: out.join('') };
	} finally {
		process.stdout.write = write;
		process.stderr.write = writeErr;
	}
}

const kickAnswers = (listing) => (call) => (/\/api\/v2\/channels\/somechannel$/.test(call.url) ? { id: 7 } : listing);
const twitchAnswers = (user) => () => ({ data: { user } });
const EMPTY = [
	['kick', [], kickAnswers({ data: [], message: 'Success' })],
	['kick', ['--clips'], kickAnswers({ data: { clips: [], cursor: null } })],
	['twitch', [], twitchAnswers({ videos: { totalCount: 0, pageInfo: { hasNextPage: false }, edges: [] } })],
	['twitch', ['--clips', '--period', 'day'], twitchAnswers({ clips: { pageInfo: { hasNextPage: false }, edges: [] } })],
];

for (const [site, extra, answer] of EMPTY) {
	const name = [site, ...extra].join(' ');

	test(`--list --json of a channel with nothing on it is an empty list: ${name}`, async () => {
		const { code, out, error } = await list([site, 'somechannel', '--list', '--json', ...extra], answer);
		assert.equal(error, undefined);
		assert.equal(code, 0);
		assert.deepEqual(JSON.parse(out), []);
	});

	test(`without --json that is still an error: ${name}`, async () => {
		const { error, out } = await list([site, 'somechannel', '--list', ...extra], answer);
		assert.equal(error?.name, 'UserFacingError');
		assert.match(error.message, /^No (VODs|clips) found for channel "somechannel"\.$/);
		assert.equal(out, '');
	});
}

test('an answer without a list, or a channel that does not exist, is never an empty list', async () => {
	const cases = [
		['kick', [], kickAnswers({ message: 'Success' }), /^Kick answered, but not with a list of VODs/],
		['kick', ['--clips'], kickAnswers({ data: {} }), /^Kick answered, but not with a list of clips/],
		['twitch', [], twitchAnswers({ videos: null }), /^Twitch answered, but not with a list of VODs/],
		['twitch', ['--clips', '--period', 'day'], twitchAnswers({}), /^Twitch answered, but not with a list of clips/],
		['twitch', [], twitchAnswers(null), /^Twitch has no channel "somechannel"/],
		['kick', [], () => new Response('{}', { status: 404 }), /^Channel "somechannel" not found on Kick/],
	];
	for (const [site, extra, answer, message] of cases) {
		const { error, out } = await list([site, 'somechannel', '--list', '--json', ...extra], answer);
		assert.equal(error?.name, 'UserFacingError', String(message));
		assert.match(error.message, message);
		assert.equal(out, '');
	}
});
