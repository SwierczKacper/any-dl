import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { refusedUrl, startFaultServer } from '../scripts/fault-server.mjs';

/**
 * A bad network, played by a local server that misbehaves on request
 * (scripts/fault-server.mjs): stalls, dropped connections, short and long
 * bodies, error bursts, rate limits, redirect loops, garbage and refusals.
 *
 * For every fault the tool must either recover with the right bytes in the
 * right order, or stop with a UserFacingError — never hang, never retry for
 * ever, never leave the resume record ahead of the data, never call a short
 * file finished. Every test carries a hard timeout so a regression to "hangs"
 * fails rather than stalls the suite.
 *
 * --live has its own file, live-faults.test.js.
 *
 * The timings that are minutes in real use are milliseconds here, through the
 * environment the downloader reads on every call. This file runs in a process
 * of its own, so they apply to it alone.
 */
process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
process.env.ANY_DL_RETRY_DELAYS_MS = '10,20,30';
process.env.ANY_DL_MAX_RETRY_AFTER_MS = '1500';
process.env.ANY_DL_FFMPEG_STALL_MS = '300';

// The whole-download tests need the stand-in ffmpeg, which needs a shell.
const POSIX = process.platform !== 'win32';
const NO_SHELL = POSIX ? false : 'the stand-in ffmpeg is a shell script';

let binDir = null;
if (POSIX) {
	const fake = fileURLToPath(new URL('../scripts/fake-ffmpeg.mjs', import.meta.url));
	binDir = mkdtempSync(join(tmpdir(), 'any-dl-fault-ffmpeg-'));
	const wrapper = join(binDir, 'ffmpeg');
	writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`);
	chmodSync(wrapper, 0o755);
	process.env.FFMPEG_PATH = wrapper;
	process.on('exit', () => rmSync(binDir, { recursive: true, force: true }));
}

const { describeFailure, downloadSegments, fetchSegment, retryAfterMs } = await import('../src/downloader.js');
const { getText } = await import('../src/http.js');
const { parseArgs } = await import('../src/args.js');
const { downloadMedia } = await import('../src/cli.js');
const { download } = await import('../src/ffmpeg.js');

const RUNNER = fileURLToPath(new URL('../scripts/segments-runner.mjs', import.meta.url));
const T = { timeout: 15_000 };

const bodyFor = (index) => Buffer.alloc(64, String(index % 10));
const video = (count) => Buffer.concat(Array.from({ length: count }, (_, i) => bodyFor(i)));
const SEG = Buffer.alloc(4096, 's');

function segmentRoutes(count) {
	return Object.fromEntries(Array.from({ length: count }, (_, i) => [`/${i}.ts`, bodyFor(i)]));
}

function segmentList(site, count) {
	return Array.from({ length: count }, (_, index) => ({ index, url: site.url(`/${index}.ts`), seconds: 10, start: index * 10 }));
}

async function withSite(routes, run) {
	const site = await startFaultServer(routes);
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-faults-'));
	try {
		return await run(site, dir);
	} finally {
		await site.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The resume record never names more than the file holds, and its last offset is where the file ends. */
function assertRecordBehindData(target, { exact = true } = {}) {
	const state = JSON.parse(readFileSync(`${target}.state`, 'utf8'));
	const size = statSync(target).size;
	for (const offset of state.offsets) assert.ok(offset <= size, `offset ${offset} is past the ${size}-byte file`);
	// After a clean stop the record is written last and matches the file; after
	// a crash it may lag behind it, which the next run handles by truncating.
	if (exact) assert.equal(state.offsets.at(-1) ?? 0, size, 'the file ends on the last recorded boundary');
	return state;
}

async function elapsed(promise) {
	const start = Date.now();
	try {
		return { value: await promise, ms: Date.now() - start };
	} catch (error) {
		return { error, ms: Date.now() - start };
	}
}

// --- one segment, one fault at a time ------------------------------------

const recovers = [
	['a body that stalls part way', [{ stallAfter: 100 }, {}]],
	['headers that never come', [{ delay: 60_000 }, {}]],
	['headers that come late, but within the stall limit', [{ delay: 100 }]],
	['a connection closed part way through the body', [{ closeAfter: 100 }, {}]],
	['fewer bytes than Content-Length, then a clean close', [{ short: 100 }, {}]],
	['more bytes than Content-Length', [{ extra: 'TRAILING GARBAGE' }]],
	['a wrong Content-Type', [{ contentType: 'text/html; charset=utf-8' }]],
	['a burst of 500, 502 and 503', [{ status: 500 }, { status: 502 }, { status: 503 }, {}]],
	['an empty 200 once', [{ body: '' }, {}]],
	['a redirect to the real file', [{ redirect: '/real' }]],
];

// Each case has a server of its own and changes nothing shared, so they run at once.
test('fetchSegment recovers from', { ...T, concurrency: true }, async (t) => {
	const cases = [];
	for (const [name, faults] of recovers) {
		cases.push(t.test(name, async () => {
			await withSite({ '/s': SEG, '/real': SEG }, async (site) => {
				site.fault('/s', ...faults);
				const body = await fetchSegment(site.url('/s'), null, null);
				assert.deepEqual(body, SEG, 'exactly the segment, nothing short and nothing extra');
			});
		}));
	}
	await Promise.all(cases);
});

const fails = [
	['a body that stalls on every attempt', [{ stallAfter: 100 }], /nothing arrived for 250 ms/, 4],
	['a connection dropped on every attempt', [{ closeAfter: 100 }], /the connection dropped part way through/, 4],
	['404', [{ status: 404 }], /^HTTP 404$/, 4],
	['403', [{ status: 403 }], /^HTTP 403$/, 4],
	['410', [{ status: 410 }], /^HTTP 410$/, 4],
	['500 on every attempt', [{ status: 500 }], /^HTTP 500$/, 4],
	['a 429 without Retry-After', [{ status: 429 }], /^HTTP 429$/, 4],
	['an empty 200 on every attempt', [{ body: '' }], /the server sent an empty segment/, 4],
	['a redirect loop', [{ redirect: '/s' }], /redirect count exceeded/, null],
	['an answer that is not HTTP', [{ garbage: true }], /the server sent something that is not HTTP/, 4],
];

test('fetchSegment gives up, after a bounded number of tries and with a reason, on', { ...T, concurrency: true }, async (t) => {
	const cases = [];
	for (const [name, faults, message, hits] of fails) {
		cases.push(t.test(name, async () => {
			await withSite({ '/s': SEG }, async (site) => {
				site.fault('/s', ...faults);
				const { error, ms } = await elapsed(fetchSegment(site.url('/s'), null, null));
				assert.match(error.message, message);
				if (hits != null) assert.equal(site.hits('/s'), hits);
				// Bounded: fetch follows 20 redirects per attempt, then stops.
				else assert.ok(site.hits('/s') <= 4 * 21, `${site.hits('/s')} requests`);
				assert.ok(ms < 5_000, `${ms} ms`);
			});
		}));
	}
	await Promise.all(cases);
});

test('fetchSegment reports a refused connection in words', T, async () => {
	const { error } = await elapsed(fetchSegment(await refusedUrl('/s'), null, null));
	assert.equal(error.message, 'the connection was refused');
});

test('fetchSegment waits as long as Retry-After asks, then succeeds', T, async () => {
	await withSite({ '/s': SEG }, async (site) => {
		site.fault('/s', { status: 429, headers: { 'Retry-After': '1' } }, {});
		const { value, ms } = await elapsed(fetchSegment(site.url('/s'), null, null));
		assert.deepEqual(value, SEG);
		const [first, second] = site.log.map((entry) => entry.at);
		assert.ok(second - first >= 950, `asked again after ${second - first} ms, not the 1 s asked for`);
		assert.ok(ms < 3_000);
	});
});

test('fetchSegment honours a 503 Retry-After given as an HTTP date', T, async () => {
	await withSite({ '/s': SEG }, async (site) => {
		site.fault('/s', { status: 503, headers: { 'Retry-After': new Date(Date.now() + 1200).toUTCString() } }, {});
		assert.deepEqual(await fetchSegment(site.url('/s'), null, null), SEG);
		const [first, second] = site.log.map((entry) => entry.at);
		// An HTTP date has whole-second precision, so the wait is somewhere in 0.2–1.2 s.
		assert.ok(second - first >= 150, `asked again after ${second - first} ms`);
	});
});

test('fetchSegment does not sit out a Retry-After beyond reason: it fails at once and names the wait', T, async () => {
	await withSite({ '/s': SEG }, async (site) => {
		site.fault('/s', { status: 429, headers: { 'Retry-After': '3600' } });
		const { error, ms } = await elapsed(fetchSegment(site.url('/s'), null, null));
		assert.equal(error.message, 'HTTP 429, asked to wait 3600 s before trying again');
		assert.equal(error.status, 429);
		assert.equal(site.hits('/s'), 1);
		assert.ok(ms < 1_000);
	});
});

test('retryAfterMs reads seconds and HTTP dates, and ignores nonsense', () => {
	const now = Date.parse('2026-12-25T10:00:00Z');
	assert.equal(retryAfterMs('2', now), 2000);
	assert.equal(retryAfterMs('0', now), 0);
	assert.equal(retryAfterMs('Fri, 25 Dec 2026 10:00:30 GMT', now), 30_000);
	assert.equal(retryAfterMs('Fri, 25 Dec 2026 09:00:00 GMT', now), 0, 'a date in the past means now');
	assert.equal(retryAfterMs(null, now), null);
	assert.equal(retryAfterMs('soon', now), null);
});

test('describeFailure turns fetch errors into reasons and leaves the rest alone', () => {
	const wrapped = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) });
	assert.equal(describeFailure(wrapped('ECONNRESET')), 'the connection was reset');
	assert.equal(describeFailure(wrapped('ENOTFOUND')), 'the host could not be found');
	assert.equal(describeFailure(wrapped('HPE_INVALID_CONSTANT')), 'the server sent something that is not HTTP');
	// Node 24: the same error without a code.
	const uncoded = Object.assign(new Error('Response does not match the HTTP/1.1 protocol'), { name: 'HTTPParserError' });
	assert.equal(describeFailure(Object.assign(new TypeError('fetch failed'), { cause: uncoded })), 'the server sent something that is not HTTP');
	assert.equal(describeFailure(Object.assign(new TypeError('fetch failed'), { cause: new Error('redirect count exceeded') })), 'redirect count exceeded');
	assert.equal(describeFailure(Object.assign(new Error('HTTP 404'), { status: 404 })), 'HTTP 404');
	assert.equal(describeFailure(new Error('something else')), 'something else');
});

test('Ctrl+C ends a stalled request at once, however long the stall limit', T, async () => {
	process.env.ANY_DL_STALL_TIMEOUT_MS = '60000';
	try {
		await withSite({ '/s': SEG }, async (site) => {
			site.fault('/s', { stallAfter: 100 });
			const controller = new AbortController();
			const pending = elapsed(fetchSegment(site.url('/s'), controller.signal, null));
			while (site.hits('/s') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 50));
			const pressed = Date.now();
			controller.abort();
			const { error } = await pending;
			assert.ok(error, 'rejected');
			assert.ok(Date.now() - pressed < 500, `took ${Date.now() - pressed} ms to stop`);
			assert.equal(site.hits('/s'), 1, 'not retried after Ctrl+C');
		});
	} finally {
		process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
	}
});

test('Ctrl+C during a Retry-After wait does not sit it out', T, async () => {
	await withSite({ '/s': SEG }, async (site) => {
		site.fault('/s', { status: 503, headers: { 'Retry-After': '1' } }, {});
		const controller = new AbortController();
		const pending = elapsed(fetchSegment(site.url('/s'), controller.signal, null));
		while (site.hits('/s') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 50));
		controller.abort();
		const { error, ms } = await pending;
		assert.ok(error);
		assert.ok(ms < 700, `${ms} ms`);
		assert.equal(site.hits('/s'), 1);
	});
});

// --- many segments, several connections ----------------------------------

test('eight connections through a storm of faults still write every byte, in order', T, async () => {
	const count = 24;
	await withSite(segmentRoutes(count), async (site, dir) => {
		const storms = [
			[{ stallAfter: 10 }, {}],
			[{ closeAfter: 10 }, {}],
			[{ short: 20 }, {}],
			[{ status: 503 }, { status: 502 }, {}],
			[{ body: '' }, {}],
			[{ status: 429, headers: { 'Retry-After': '0' } }, {}],
			[{ delay: 1_000 }, {}],
			[{ extra: 'xx' }],
		];
		for (let i = 0; i < count; i += 1) if (i % 3 !== 0) site.fault(`/${i}.ts`, ...storms[i % storms.length]);
		const target = join(dir, 'out.ts');
		const result = await downloadSegments({ segments: segmentList(site, count), target, concurrency: 8 });
		assert.equal(result.completed, count);
		assert.equal(result.interrupted, false);
		assert.deepEqual(readFileSync(target), video(count));
	});
});

test('a segment that cannot be had stops the download with a reason, the record behind the data', T, async () => {
	const count = 10;
	await withSite(segmentRoutes(count), async (site, dir) => {
		site.fault('/4.ts', { status: 410 });
		// Others stall while it fails: they must not hold the run open.
		site.fault('/6.ts', { stallAfter: 5 });
		const target = join(dir, 'out.ts');
		const { error, ms } = await elapsed(downloadSegments({ segments: segmentList(site, count), target, concurrency: 4 }));
		assert.equal(error.name, 'UserFacingError');
		assert.match(error.message, /Could not fetch part 5 of 10: HTTP 410/);
		assert.ok(ms < 5_000, `${ms} ms`);
		const state = assertRecordBehindData(target);
		assert.deepEqual(readFileSync(target), video(state.offsets.length), 'a valid prefix of the video');
		assert.ok(state.offsets.length <= 4);

		// The fault clears: the next run fetches only what is missing.
		site.clear('/4.ts');
		site.clear('/6.ts');
		site.log.length = 0;
		const result = await downloadSegments({ segments: segmentList(site, count), target, concurrency: 4 });
		assert.equal(result.resumedFrom, state.offsets.length);
		assert.deepEqual(readFileSync(target), video(count));
		assert.ok(!site.log.some((entry) => entry.path === '/0.ts'), 'what was kept is not fetched again');
	});
});

test('a refused connection stops a download at once with the reason in words', T, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-faults-'));
	try {
		const url = await refusedUrl('/0.ts');
		const { error, ms } = await elapsed(
			downloadSegments({ segments: [{ index: 0, url, seconds: 10, start: 0 }], target: join(dir, 'out.ts') })
		);
		assert.equal(error.name, 'UserFacingError');
		assert.equal(error.message, 'Could not fetch part 1 of 1: the connection was refused');
		// Windows retries a refused connection to localhost for about two seconds.
		assert.ok(ms < (process.platform === 'win32' ? 12_000 : 2_000), `${ms} ms`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Ctrl+C while every connection is stalled stops promptly and leaves a resumable partial', T, async () => {
	process.env.ANY_DL_STALL_TIMEOUT_MS = '60000';
	try {
		const count = 8;
		await withSite(segmentRoutes(count), async (site, dir) => {
			for (let i = 3; i < count; i += 1) site.fault(`/${i}.ts`, { stallAfter: 10 });
			const controller = new AbortController();
			const target = join(dir, 'out.ts');
			const pending = downloadSegments({ segments: segmentList(site, count), target, concurrency: 4, signal: controller.signal });
			while (site.hits('/6.ts') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 100));
			const pressed = Date.now();
			controller.abort();
			const result = await pending;
			assert.ok(Date.now() - pressed < 1_000, `took ${Date.now() - pressed} ms`);
			assert.equal(result.interrupted, true);
			assert.equal(result.completed, 3);
			assertRecordBehindData(target);
			assert.deepEqual(readFileSync(target), video(3));
		});
	} finally {
		process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
	}
});

test('a crash in the middle of a segment leaves the record behind the data, and the next run finishes byte for byte', T, async () => {
	const count = 8;
	await withSite(segmentRoutes(count), async (site, dir) => {
		// Segment 5 sends half its bytes and then nothing: the process is killed
		// right there, mid-segment, as a crash or a power cut would.
		process.env.ANY_DL_STALL_TIMEOUT_MS = '60000';
		site.fault('/5.ts', { stallAfter: 32 }, {});
		const target = join(dir, 'out.ts');
		const child = spawn(process.execPath, [RUNNER, site.base, String(count), target], { stdio: 'ignore' });
		const exited = new Promise((resolve) => child.on('exit', resolve));
		try {
			while (site.hits('/5.ts') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
			child.kill('SIGKILL');
		}
		await exited;

		// Whatever the file holds, the record never claims more.
		assertRecordBehindData(target, { exact: false });
		const size = statSync(target).size;
		assert.ok(size % 64 === 0 && size <= 5 * 64, `${size} bytes: whole segments only, never half of segment 5`);

		site.log.length = 0;
		const result = await downloadSegments({ segments: segmentList(site, count), target, concurrency: 3 });
		assert.ok(result.resumedFrom >= 1);
		assert.deepEqual(readFileSync(target), video(count));
		assert.ok(!site.log.some((entry) => entry.path === '/0.ts'));
	});
});

test('a playlist that changed between runs starts the partial over instead of extending it', T, async () => {
	await withSite(segmentRoutes(8), async (site, dir) => {
		const target = join(dir, 'out.ts');
		site.fault('/3.ts', { status: 404 });
		await assert.rejects(downloadSegments({ segments: segmentList(site, 6), target, concurrency: 1 }));
		assert.equal(statSync(target).size, 3 * 64);

		// Segments added at the end (and one dropped from the start, its index
		// shifted): not the same video as far as the partial is concerned.
		site.clear('/3.ts');
		site.log.length = 0;
		const changed = segmentList(site, 8).slice(1);
		const result = await downloadSegments({ segments: changed, target, concurrency: 2 });
		assert.equal(result.resumedFrom, 0);
		assert.deepEqual(readFileSync(target), Buffer.concat(changed.map((segment) => bodyFor(segment.index))));
	});
});

// --- the playlist itself -----------------------------------------------------

test('a playlist request that stalls times out with the host named', T, async () => {
	await withSite({ '/media.m3u8': '#EXTM3U\n' }, async (site) => {
		site.fault('/media.m3u8', { stallAfter: 3 });
		const { error, ms } = await elapsed(getText(site.url('/media.m3u8'), { timeout: 300 }));
		assert.equal(error.name, 'UserFacingError');
		assert.match(error.message, /127\.0\.0\.1/);
		assert.ok(ms < 2_000);
	});
});

test('a rate-limited playlist request carries the Retry-After it was given', T, async () => {
	await withSite({}, async (site) => {
		site.fault('/media.m3u8', { status: 429, headers: { 'Retry-After': '7' } });
		const { error } = await elapsed(getText(site.url('/media.m3u8')));
		assert.equal(error.status, 429);
		assert.equal(error.retryAfter, '7');
	});
});

// --- whole downloads, from playlist to MP4 -----------------------------------

const MASTER = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=51200,RESOLUTION=640x360,FRAME-RATE=30.000', 'media.m3u8', ''].join('\n');
const mediaPlaylist = (count) =>
	['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:0', ...Array.from({ length: count }, (_, i) => `#EXTINF:10.000,\n${i}.ts`), '#EXT-X-ENDLIST', ''].join('\n');

const provider = { key: 'test', label: 'Test', webUrl: () => 'https://example.invalid/videos/1' };
const OUTPUT = 'tester - 2026-12-01 - Faults.mp4';

function vod(site, count) {
	return {
		kind: 'vod',
		id: 'v1',
		title: 'Faults',
		channel: 'tester',
		startTime: '2026-12-01T12:00:00Z',
		durationSec: count * 10,
		views: 0,
		category: null,
		masterUrl: site.url('/master.m3u8'),
	};
}

async function withVod(count, run) {
	return withSite({ '/master.m3u8': MASTER, '/media.m3u8': mediaPlaylist(count), '/clip.mp4': 'clip', ...segmentRoutes(count) }, async (site, dir) => {
		const originalErr = process.stderr.write;
		process.stderr.write = () => true;
		try {
			return await run(site, dir, (...extra) => parseArgs(['x', '--yes', '--progress', 'none', '--dir', dir, ...extra]));
		} finally {
			process.stderr.write = originalErr;
			delete process.env.FAKE_FFMPEG_MODE;
		}
	});
}

const files = (dir) => readdirSync(dir).sort();

test('a whole VOD through transient faults on every kind of request is saved intact', { ...T, skip: NO_SHELL }, async () => {
	await withVod(9, async (site, dir, options) => {
		site.fault('/master.m3u8', { delay: 50 });
		for (let i = 0; i < 9; i += 1) site.fault(`/${i}.ts`, ...[[{ stallAfter: 5 }, {}], [{ status: 502 }, {}], [{ closeAfter: 9 }, {}]][i % 3]);
		const result = await downloadMedia(vod(site, 9), provider, options('--connections', '3'), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.deepEqual(files(dir), [OUTPUT]);
		assert.deepEqual(readFileSync(join(dir, OUTPUT)), video(9));
	});
});

test('a VOD with a segment gone for good fails with a reason and writes no MP4; the next run finishes it', { ...T, skip: NO_SHELL }, async () => {
	await withVod(6, async (site, dir, options) => {
		site.fault('/4.ts', { status: 404 });
		await assert.rejects(downloadMedia(vod(site, 6), provider, options(), { from: null, to: null }), (error) => {
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /Could not fetch part 5 of 6: HTTP 404/);
			return true;
		});
		assert.ok(!existsSync(join(dir, OUTPUT)), 'no MP4 passed off as the video');
		assert.ok(!files(dir).some((name) => name.endsWith('.lock')), 'the lock is released');
		assertRecordBehindData(join(dir, `${OUTPUT}.part`));

		site.clear('/4.ts');
		site.log.length = 0;
		const result = await downloadMedia(vod(site, 6), provider, options(), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.deepEqual(readFileSync(join(dir, OUTPUT)), video(6));
		assert.ok(!site.log.some((entry) => entry.path === '/0.ts'));
	});
});

for (const [name, fault, message, tries] of [
	['answers 503 for good', { status: 503 }, /returned HTTP 503/, 3],
	['answers 404', { status: 404 }, /returned HTTP 404/, 1],
	['asks to wait an hour', { status: 429, headers: { 'Retry-After': '3600' } }, /returned HTTP 429/, 1],
	['is an HTML page', { body: '<html>captive portal</html>', contentType: 'text/html' }, /listed no segments/, 1],
	['never arrives', { garbage: true }, /Could not reach 127\.0\.0\.1/, 3],
]) {
	test(`a VOD whose media playlist ${name} fails with a reason and leaves nothing`, { ...T, skip: NO_SHELL }, async () => {
		await withVod(3, async (site, dir, options) => {
			site.fault('/media.m3u8', fault);
			await assert.rejects(downloadMedia(vod(site, 3), provider, options(), { from: null, to: null }), (error) => {
				assert.equal(error.name, 'UserFacingError');
				assert.match(error.message, message);
				return true;
			});
			assert.equal(site.hits('/media.m3u8'), tries, 'asked again only when it could help');
			assert.deepEqual(files(dir), []);
		});
	});
}

test('a media playlist that fails twice and then answers costs nothing but the wait', { ...T, skip: NO_SHELL }, async () => {
	await withVod(3, async (site, dir, options) => {
		site.fault('/media.m3u8', { status: 503, headers: { 'Retry-After': '0' } }, { closeAfter: 5, body: 'x'.repeat(40) }, {});
		const result = await downloadMedia(vod(site, 3), provider, options(), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.deepEqual(readFileSync(join(dir, OUTPUT)), video(3));
	});
});

test('a segment that keeps coming back empty fails the download instead of leaving a hole in a "saved" MP4', { ...T, skip: NO_SHELL }, async () => {
	// One empty 10 s segment out of six is within the remux length check's
	// tolerance, so before empty answers were refused this was reported saved.
	await withVod(6, async (site, dir, options) => {
		site.fault('/2.ts', { body: '' });
		await assert.rejects(
			downloadMedia(vod(site, 6), provider, options(), { from: null, to: null }),
			/Could not fetch part 3 of 6: the server sent an empty segment/
		);
		assert.ok(!existsSync(join(dir, OUTPUT)));
		assertRecordBehindData(join(dir, `${OUTPUT}.part`));
	});
});

/** Call the SIGINT handlers a download added, as Ctrl+C would, without signalling the test process. */
function pressCtrlC(before) {
	for (const listener of process.listeners('SIGINT')) if (!before.includes(listener)) listener('SIGINT');
}

test('Ctrl+C during a stalled segment stops the download promptly, resumable', { ...T, skip: NO_SHELL }, async () => {
	process.env.ANY_DL_STALL_TIMEOUT_MS = '60000';
	try {
		await withVod(6, async (site, dir, options) => {
			site.fault('/3.ts', { stallAfter: 10 });
			const listeners = process.listeners('SIGINT');
			const pending = downloadMedia(vod(site, 6), provider, options('--connections', '1'), { from: null, to: null });
			while (site.hits('/3.ts') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 50));
			const pressed = Date.now();
			pressCtrlC(listeners);
			const result = await pending;
			assert.ok(Date.now() - pressed < 1_000, `took ${Date.now() - pressed} ms`);
			assert.equal(result.code, 130);
			assert.ok(!existsSync(join(dir, OUTPUT)));
			assertRecordBehindData(join(dir, `${OUTPUT}.part`));
		});
	} finally {
		process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
	}
});

function singleFile(site, durationSec = 600) {
	return { ...vod(site, 1), masterUrl: null, durationSec, directUrl: site.url('/clip.mp4') };
}

test('ffmpeg reading over HTTP is given a read timeout, so a silent connection reconnects', { ...T, skip: NO_SHELL }, async () => {
	await withVod(1, async (site, dir, options) => {
		const log = join(dir, '..', `ffmpeg-${process.pid}.log`);
		process.env.FAKE_FFMPEG_LOG = log;
		// Only the arguments matter here. Under the file-wide 300 ms watchdog a
		// loaded machine could stop the stand-in before it had started and logged them.
		process.env.ANY_DL_FFMPEG_STALL_MS = '10000';
		try {
			await assert.rejects(downloadMedia(singleFile(site), provider, options(), { from: null, to: null }));
			const args = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]);
			assert.equal(args[args.indexOf('-rw_timeout') + 1], '30000000');
			assert.ok(args.indexOf('-rw_timeout') < args.indexOf('-i'), 'an input option, before -i');
		} finally {
			delete process.env.FAKE_FFMPEG_LOG;
			process.env.ANY_DL_FFMPEG_STALL_MS = '300';
			rmSync(log, { force: true });
		}
	});
});

test('a single-file download whose connection goes silent for good fails, and leaves no MP4 behind', { ...T, skip: NO_SHELL }, async () => {
	await withVod(1, async (site, dir, options) => {
		process.env.FAKE_FFMPEG_MODE = 'hang';
		const { error, ms } = await elapsed(downloadMedia(singleFile(site), provider, options(), { from: null, to: null }));
		assert.equal(error?.name, 'UserFacingError');
		assert.match(error.message, /nothing arrived/);
		assert.ok(ms < 5_000, `${ms} ms`);
		assert.ok(!existsSync(join(dir, OUTPUT)), 'the half-written MP4 is not left under the final name');
		assert.ok(!files(dir).some((name) => name.endsWith('.lock')));
	});
});

test('Ctrl+C during a silent single-file download still stops it', { ...T, skip: NO_SHELL }, async () => {
	process.env.ANY_DL_FFMPEG_STALL_MS = '60000';
	try {
		await withVod(1, async (site, dir, options) => {
			process.env.FAKE_FFMPEG_MODE = 'hang';
			const listeners = process.listeners('SIGINT');
			const pending = downloadMedia(singleFile(site), provider, options(), { from: null, to: null });
			await new Promise((resolve) => setTimeout(resolve, 400));
			const pressed = Date.now();
			pressCtrlC(listeners);
			const result = await pending;
			assert.ok(Date.now() - pressed < 2_000, `took ${Date.now() - pressed} ms`);
			assert.equal(result.code, 130);
		});
	} finally {
		process.env.ANY_DL_FFMPEG_STALL_MS = '300';
	}
});

test('a local remux is never watched for silence: only HTTP inputs can stall', { ...T, skip: NO_SHELL }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-faults-'));
	process.env.FAKE_FFMPEG_MODE = 'hang';
	try {
		writeFileSync(join(dir, 'in.ts'), 'x');
		const listeners = process.listeners('SIGINT');
		const pending = download({ url: join(dir, 'in.ts'), output: join(dir, 'out.mp4') });
		// Well past the 300 ms stall limit, and still running.
		await new Promise((resolve) => setTimeout(resolve, 800));
		pressCtrlC(listeners);
		const result = await pending;
		assert.equal(result.interrupted, true, 'stopped by Ctrl+C, not by the watchdog');
	} finally {
		delete process.env.FAKE_FFMPEG_MODE;
		rmSync(dir, { recursive: true, force: true });
	}
});
