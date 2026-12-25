import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startFaultServer } from '../scripts/fault-server.mjs';

/**
 * --live against a bad network: the real playlist and segment requests, sent
 * to a local server that misbehaves on request (scripts/fault-server.mjs),
 * with the clock and the waits replaced so fifteen minutes of polling a dead
 * host take a second. The fault cases for VODs are in network-faults.test.js;
 * these are kept apart so the two run side by side.
 */
process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
process.env.ANY_DL_RETRY_DELAYS_MS = '10,20,30';
process.env.ANY_DL_MAX_RETRY_AFTER_MS = '1500';

const { recordLive } = await import('../src/live.js');

const T = { timeout: 15_000 };

async function withSite(routes, run) {
	const site = await startFaultServer(routes);
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-live-faults-'));
	try {
		return await run(site, dir);
	} finally {
		await site.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const livePlaylist = (sequence, names, { ended = false } = {}) =>
	['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${sequence}`, ...names.map((name) => `#EXTINF:2.000,live\n${name}`), ...(ended ? ['#EXT-X-ENDLIST'] : []), ''].join('\n');

/** Live segments are their own name in brackets, so repeats and order read straight off the file. */
function liveRoutes(names) {
	return Object.fromEntries(names.map((name) => [`/${name}`, `[${name}]`]));
}

const pieces = (file) => readFileSync(file, 'utf8').match(/\[[^\]]+\]/g) ?? [];

/** A clock that moves only when the recorder sleeps, recording what it asked for. */
function fakeTime() {
	let clock = 0;
	const waits = [];
	return {
		waits,
		deps: {
			sleep: async (ms) => {
				waits.push(ms);
				clock += ms;
			},
			now: () => clock,
		},
	};
}

async function record(site, dir, { reopen = async () => null, deps = fakeTime().deps, signal } = {}) {
	const target = join(dir, 'live.mp4.part');
	const result = await recordLive({ playlistUrl: site.url('/live.m3u8'), reopen, target, broadcast: 'b1', signal, deps });
	return { result, target };
}

test('--live rides out a burst of playlist errors and records every segment once', T, async () => {
	const names = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
	await withSite(liveRoutes(names), async (site, dir) => {
		const playlists = [livePlaylist(0, ['a.ts', 'b.ts']), livePlaylist(1, ['b.ts', 'c.ts']), livePlaylist(2, ['c.ts', 'd.ts'], { ended: true })];
		let served = 0;
		site.set('/live.m3u8', () => playlists[Math.min(served++, playlists.length - 1)]);
		site.fault('/live.m3u8', {}, { status: 503 }, { status: 500 }, { closeAfter: 5, body: 'x'.repeat(50) }, {});
		const { result, target } = await record(site, dir);
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[a.ts]', '[b.ts]', '[c.ts]', '[d.ts]']);
	});
});

test('--live waits out a rate-limited playlist for as long as Retry-After says, within reason', T, async () => {
	await withSite(liveRoutes(['a.ts', 'b.ts']), async (site, dir) => {
		site.set('/live.m3u8', livePlaylist(0, ['a.ts', 'b.ts'], { ended: true }));
		site.fault('/live.m3u8', { status: 429, headers: { 'Retry-After': '7' } }, { status: 429, headers: { 'Retry-After': '86400' } }, {});
		const time = fakeTime();
		const { result } = await record(site, dir, { deps: time.deps });
		assert.equal(result.reason, 'ended');
		assert.deepEqual(time.waits, [7_000, 60_000], 'seven seconds as asked, then a day capped at a minute');
	});
});

test('--live writes nothing twice when a lagging CDN edge serves an older playlist', T, async () => {
	const names = ['0.ts', '1.ts', '2.ts', '3.ts', '4.ts'];
	await withSite(liveRoutes(names), async (site, dir) => {
		// No broadcast numbering and no dates: only the media sequence to go on,
		// and it steps back on the third look.
		const playlists = [
			livePlaylist(0, ['0.ts', '1.ts', '2.ts']),
			livePlaylist(1, ['1.ts', '2.ts', '3.ts']),
			livePlaylist(0, ['0.ts', '1.ts', '2.ts']),
			livePlaylist(2, ['2.ts', '3.ts', '4.ts'], { ended: true }),
		];
		site.set('/live.m3u8', (hits) => playlists[Math.min(hits - 1, playlists.length - 1)]);
		const { result, target } = await record(site, dir);
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[0.ts]', '[1.ts]', '[2.ts]', '[3.ts]', '[4.ts]']);
	});
});

test('--live reports segments that slid out of the window between looks, and repeats nothing', T, async () => {
	const names = Array.from({ length: 10 }, (_, i) => `${i}.ts`);
	await withSite(liveRoutes(names), async (site, dir) => {
		const playlists = [livePlaylist(0, ['0.ts', '1.ts', '2.ts']), livePlaylist(6, ['6.ts', '7.ts', '8.ts', '9.ts'], { ended: true })];
		site.set('/live.m3u8', (hits) => playlists[Math.min(hits - 1, 1)]);
		const { result, target } = await record(site, dir);
		assert.deepEqual(pieces(target), ['[0.ts]', '[1.ts]', '[2.ts]', '[6.ts]', '[7.ts]', '[8.ts]', '[9.ts]']);
		assert.equal(result.missedSeconds, 3 * 2);
	});
});

test('--live skips a segment that stalls or comes back empty, and carries on', T, async () => {
	await withSite(liveRoutes(['a.ts', 'b.ts', 'c.ts', 'd.ts']), async (site, dir) => {
		site.set('/live.m3u8', livePlaylist(0, ['a.ts', 'b.ts', 'c.ts', 'd.ts'], { ended: true }));
		site.fault('/b.ts', { stallAfter: 1 });
		site.fault('/c.ts', { body: '' });
		const { result, target } = await record(site, dir);
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[a.ts]', '[d.ts]']);
		assert.equal(result.missedSeconds, 4);
		assert.equal(result.bytes, statSync(target).size);
	});
});

test('--live gives up on a network that stays down, saving what it has rather than polling for ever', T, async () => {
	await withSite(liveRoutes(['a.ts']), async (site, dir) => {
		site.set('/live.m3u8', livePlaylist(0, ['a.ts']));
		// The first look works; after that no request gets an HTTP answer (a
		// refused connection takes the same path, but costs seconds a try on
		// Windows), and the site cannot be asked either.
		site.fault('/live.m3u8', {}, { garbage: true });
		const time = fakeTime();
		let asked = 0;
		const { result, target } = await record(site, dir, {
			deps: time.deps,
			reopen: async () => {
				asked += 1;
				throw new Error('network down');
			},
		});
		assert.equal(result.reason, 'unreachable');
		assert.deepEqual(pieces(target), ['[a.ts]']);
		assert.ok(asked > 1, 'the site was asked more than once before giving up');
		const waited = time.waits.reduce((total, ms) => total + ms, 0);
		assert.ok(waited > 900_000 && waited < 960_000, `gave up after ${waited / 1000} s`);
	});
});

test('Ctrl+C during a stalled live segment stops the recording promptly', T, async () => {
	process.env.ANY_DL_STALL_TIMEOUT_MS = '60000';
	try {
		await withSite(liveRoutes(['a.ts', 'b.ts']), async (site, dir) => {
			site.set('/live.m3u8', livePlaylist(0, ['a.ts', 'b.ts']));
			site.fault('/b.ts', { stallAfter: 1 });
			const controller = new AbortController();
			const pending = record(site, dir, { signal: controller.signal });
			while (site.hits('/b.ts') === 0) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 50));
			const pressed = Date.now();
			controller.abort();
			const { result } = await pending;
			assert.ok(Date.now() - pressed < 1_000, `took ${Date.now() - pressed} ms`);
			assert.equal(result.reason, 'interrupted');
		});
	} finally {
		process.env.ANY_DL_STALL_TIMEOUT_MS = '250';
	}
});
