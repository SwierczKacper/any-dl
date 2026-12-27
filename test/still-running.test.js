import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { expectManyListeners, fetchSegment } from '../src/downloader.js';
import { getJson, mayPass } from '../src/http.js';
import { patienceMs, readLiveState, recordLive } from '../src/live.js';
import * as kick from '../src/providers/kick.js';
import { windowClips } from '../src/providers/twitch.js';
import { formatStretch, parseStretch, stretchCovers, stretchOf } from '../src/stretch.js';
import { plainTitle } from '../src/util.js';

/** Broadcasts that go on, answers that do not come, and what is said of them. */

/** `fetch` answered by `answer(url)`: an object for JSON, a number for a bare status. */
async function withFetch(answer, body) {
	const real = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const found = answer(String(url));
		return typeof found === 'number' ? new Response('', { status: found }) : new Response(JSON.stringify(found), { status: 200 });
	};
	try {
		return await body();
	} finally {
		globalThis.fetch = real;
	}
}

test('a stream with no length yet is not taken for saved while it runs', () => {
	const tag = (complete) => parseStretch(formatStretch(stretchOf({ playlist: { totalSeconds: 881, complete } })));
	assert.equal(tag(false).soFar, true);
	assert.equal(stretchCovers(tag(false), {}), false);
	assert.equal(stretchCovers(tag(false), { itemSec: 941 }), false);
	// One that was over when it was saved is all there is, length or not.
	assert.equal(stretchCovers(tag(true), {}), true);
	assert.equal(stretchCovers(tag(false), { from: 0, to: 600 }), true);
});

test('a Kick VOD of a running broadcast says so', async () => {
	const id = '01a2a9ae-30d8-7bfe-9e4f-46316d8a934e';
	const playback = (dvr) => ({
		playback_url: { vod: 'https://x.example/v.m3u8', dvr },
		thumbnail: 'https://stream.kick.com/p/ivs/v1/1/a/2026/12/27/1/1/b/media/thumbnails/t.jpg',
		video_session: { creator_id: 7, video_title: 'T' },
	});
	const get = (dvr, listed) => withFetch((url) => (url.includes('/playback') ? playback(dvr) : { data: listed }), () => kick.getVideo(id, { channel: 'c' }));
	assert.equal((await get('https://x.example/dvr.m3u8', [])).running, true);
	assert.equal((await get('', [{ id, title: 'T', is_live: true }])).running, true);
	assert.equal((await get('', [{ id, title: 'T', is_live: false }])).running, undefined);
});

test('a clip the web API could not be asked about is not called deleted', async () => {
	await withFetch(
		(url) => (url.includes('web.kick.com') ? 503 : { message: 'no clip' }),
		() => assert.rejects(kick.getClip('clip_1'), /HTTP 503/)
	);
	await withFetch(
		(url) => (url.includes('web.kick.com') ? 404 : { message: 'no clip' }),
		() => assert.rejects(kick.getClip('clip_1'), /no downloadable video/)
	);
});

test('the tabs of a Kick channel are the channel', () => {
	for (const tab of ['', '/videos', '/clips', '/about', '/videos/']) assert.deepEqual(kick.parseTarget(`https://kick.com/some${tab}`), { type: 'channel', channel: 'some' });
	assert.equal(kick.parseTarget('https://kick.com/some/clips/clip_1').type, 'clip');
	assert.throws(() => kick.parseTarget('https://kick.com/some/other'), /Could not tell/);
});

test('escape sequences do not come through in a title', () => {
	assert.equal(plainTitle(' a\x1b[31mb\x07\x9bc\u0000 '), 'a[31mbc');
	assert.equal(plainTitle('two\nlines 🎅 日本'), 'two\nlines 🎅 日本');
	assert.equal(plainTitle('\x1b'), null);
	assert.equal(kick.normalizeClip({ id: '1', title: 'x\x1b]0;y\x07' }).title, 'x]0;y');
});

test('a request without an answer may pass, one with a wrong answer may not', async () => {
	const server = createServer((_request, response) => response.end('nothing'));
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	await assert.rejects(getJson(`http://127.0.0.1:${port}/`), (error) => !mayPass(error));
	await new Promise((resolve) => server.close(resolve));
	await assert.rejects(getJson(`http://127.0.0.1:${port}/`), (error) => mayPass(error));
	for (const [status, expected] of [[429, true], [502, true], [403, false], [404, false]]) assert.equal(mayPass({ status }), expected);
});

test('a piece at the live edge is tried for as long as the ones behind it are listed', async () => {
	const window = (count) => ({ targetDuration: 2, segments: Array.from({ length: count }, () => ({ seconds: 2 })) });
	assert.equal(patienceMs(window(15)), 26_000);
	assert.equal(patienceMs(window(3)), 24_000);
	assert.equal(patienceMs(window(100)), 60_000);

	const waits = process.env.ANY_DL_RETRY_DELAYS_MS;
	try {
		for (const [wait, tries] of [['1', 4], ['15000', 1]]) {
			process.env.ANY_DL_RETRY_DELAYS_MS = wait;
			let asked = 0;
			const answer = () => {
				asked += 1;
				return 500;
			};
			await withFetch(answer, () => assert.rejects(fetchSegment('https://x.example/1.ts', null, null, null, { withinMs: 24_000 }), /HTTP 500/));
			assert.equal(asked, tries);
		}
	} finally {
		if (waits == null) delete process.env.ANY_DL_RETRY_DELAYS_MS;
		else process.env.ANY_DL_RETRY_DELAYS_MS = waits;
	}
});

test('Twitch clips cut off part way are said to be so, whatever the limit', async () => {
	const said = [];
	let asked = 0;
	const fetchWindow = async () => {
		asked += 1;
		if (asked > 1) throw Object.assign(new Error('HTTP 500'), { status: 500 });
		return { clips: Array.from({ length: 100 }, (_, i) => ({ id: String(i), views: 100 - i, startTime: '2026-12-01T00:00:00Z' })), more: true };
	};
	const end = Date.parse('2026-12-27T00:00:00Z');
	const clips = await windowClips({ fetchWindow, start: end - 30 * 86_400_000, end, sort: 'date', limit: 5, wait: async () => {}, rateLimitWaits: [1], onLimit: (message, more) => said.push([message, more]) });
	assert.ok(clips.length > 0);
	assert.match(said[0][0], /\(HTTP 500\)/);
	assert.deepEqual(said[0][1], { always: true });
});

test('many pieces listening for one stop is not reported as a leak', async () => {
	const warned = [];
	const onWarning = (warning) => warned.push(warning.name);
	process.on('warning', onWarning);
	const { signal } = new AbortController();
	expectManyListeners(signal);
	for (let i = 0; i < 40; i += 1) signal.addEventListener('abort', () => {});
	await new Promise((resolve) => setTimeout(resolve, 20));
	process.off('warning', onWarning);
	assert.equal(getEventListeners(signal, 'abort').length, 40);
	assert.deepEqual(warned, []);
	expectManyListeners(null);
});

test('a recording stopped during a fetch does not pass over what it was fetching', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-running-'));
	try {
		const target = join(dir, 'out.mp4.part');
		const playlist = (first, count, ended = '') =>
			`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${first}\n#EXT-X-TWITCH-LIVE-SEQUENCE:${first}\n` +
			Array.from({ length: count }, (_, i) => `#EXTINF:2.000,live\n${first + i}.ts\n`).join('') + ended;
		const run = (looks, { append = false, stopAt = null } = {}) => {
			const controller = new AbortController();
			let look = 0;
			return recordLive({
				playlistUrl: 'https://cdn.example.net/list.m3u8',
				reopen: async () => null,
				target,
				broadcast: 'b1',
				append,
				signal: controller.signal,
				deps: {
					getText: async () => looks[Math.min(look++, looks.length - 1)],
					fetchSegment: async (url) => {
						const name = url.split('/').pop();
						if (name === stopAt) controller.abort();
						return Buffer.from(`[${name}]`);
					},
					sleep: async () => {},
				},
			});
		};
		await run([playlist(0, 2), playlist(0, 5)], { stopAt: '3.ts' });
		assert.equal((await readLiveState(target)).lastLiveSeq, 1);
		// Stopped again before anything came: the gap is not counted twice.
		await run([playlist(4, 3)], { append: true, stopAt: '4.ts' });
		assert.equal((await readLiveState(target)).missedSeconds, 0);
		const later = await run([playlist(4, 3, '#EXT-X-ENDLIST\n')], { append: true });
		assert.equal(readFileSync(target, 'utf8'), '[0.ts][1.ts][4.ts][5.ts][6.ts]');
		assert.equal(later.missedSeconds, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
