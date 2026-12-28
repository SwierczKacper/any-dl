import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { clocks, fragment, INIT } from '../scripts/fragmented-mp4.mjs';
import { readLiveState, recordLive } from '../src/live.js';

/**
 * Fragments carry their own clock. Whatever a recording goes without — a
 * reconnect, an advert, a piece that was missed, the time between two runs — it
 * must not leave the picture standing still for as long.
 */

/** Pieces of two seconds: `[number, clock, tag before it, title]`. */
const playlist = (pieces, { ended = false } = {}) =>
	`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${pieces[0][0]}\n#EXT-X-MAP:URI="init.mp4"\n` +
	pieces.map(([, at, before = '', title = 'live']) => `${before && `${before}\n`}#EXTINF:2.000,${title}\n${at}.m4s\n`).join('') +
	(ended ? '#EXT-X-ENDLIST\n' : '');

const BREAK = '#EXT-X-DISCONTINUITY';

async function record(runs, { fromStart = false, fails = [], wide = true, init = INIT, cut = 0 } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-breaks-'));
	try {
		const target = join(dir, 'out.mp4.part');
		let result;
		for (const [i, looks] of runs.entries()) {
			if (i > 0 && cut) truncateSync(target, statSync(target).size - cut);
			const controller = new AbortController();
			let look = 0;
			let clock = 0;
			result = await recordLive({
				playlistUrl: 'https://cdn.example.net/rec/list.m3u8',
				reopen: async () => null,
				target,
				broadcast: 'b1',
				append: i > 0,
				fromStart,
				signal: controller.signal,
				deps: {
					getText: async () => {
						if (look === looks.length) controller.abort();
						return looks[Math.min(look++, looks.length - 1)];
					},
					fetchSegment: async (url) => {
						const name = url.split('/').pop();
						if (name === 'init.mp4') return Buffer.from(init);
						if (fails.includes(name)) throw new Error('HTTP 500');
						return fragment(Number(name.replace('.m4s', '')), { wide });
					},
					sleep: async (ms) => {
						clock += ms;
					},
					now: () => clock,
				},
			});
		}
		const file = readFileSync(target);
		return { result, file, state: await readLiveState(target), starts: clocks(file).map(([picture, sound]) => (assert.equal(picture, sound), picture)) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('a reconnect leaves no standstill in a recording, from the live edge or from the start', async () => {
	const look = playlist([[0, 100], [1, 102], [2, 131.5, BREAK], [3, 133.5], [4, 90, BREAK], [5, 92]], { ended: true });
	for (const fromStart of [false, true]) {
		for (const wide of [true, false]) {
			assert.deepEqual((await record([[look]], { fromStart, wide })).starts, [100, 102, 104, 106, 108, 110]);
		}
	}
});

test('an advert left out of a recording leaves no standstill', async () => {
	const look = playlist([[0, 100], [1, 7, BREAK, 'Amazon|1'], [2, 9, '', 'Amazon|1'], [3, 106, BREAK], [4, 108]], { ended: true });
	const { starts, result } = await record([[look]]);
	assert.deepEqual(starts, [100, 102, 104]);
	assert.equal(result.advertSeconds, 4);
});

test('a piece that could not be had leaves no standstill', async () => {
	const pieces = [[0, 100], [1, 102], [2, 104], [3, 106]];
	const live = await record([[playlist(pieces, { ended: true })]], { fails: ['102.m4s'] });
	assert.deepEqual(live.starts, [100, 102, 104]);
	assert.equal(live.result.missedSeconds, 2);

	const window = await record([[playlist(pieces.slice(0, 1)), playlist([[6, 112], [7, 114]], { ended: true })]]);
	assert.deepEqual(window.starts, [100, 102, 104]);
});

test('a recording carried on later goes on where it stopped', async () => {
	const first = [playlist([[0, 100], [1, 131.5, BREAK]])];
	const second = [playlist([[9, 147.5], [10, 149.5]], { ended: true })];
	const { starts, state } = await record([first, second]);
	assert.deepEqual(starts, [100, 102, 104, 106]);
	assert.equal(state.clock.lost, false);
});

test('a file that lost its end keeps what was put right before', async () => {
	const first = [playlist([[0, 100], [1, 131.5, BREAK], [2, 133.5], [3, 135.5]])];
	const second = [playlist([[4, 137.5]], { ended: true })];
	const { starts } = await record([first, second], { cut: fragment(0).length });
	assert.deepEqual(starts, [100, 102, 104, 106]);
});

test('a playlist that starts its numbering anew is a break too', async () => {
	const { starts } = await record([[playlist([[50, 100], [51, 102]]), playlist([[3, 131.5], [4, 133.5]], { ended: true })]]);
	assert.deepEqual(starts, [100, 102, 104, 106]);
});

test('without a break the clock is left alone, stalls and all', async () => {
	const look = playlist([[0, 100], [1, 102], [2, 111], [3, 113]], { ended: true });
	for (const fromStart of [false, true]) assert.deepEqual((await record([[look]], { fromStart })).starts, [100, 102, 111, 113]);
});

test('an init segment that cannot be read leaves the recording as it came', async () => {
	const look = playlist([[0, 100], [1, 131.5, BREAK]], { ended: true });
	const { file, state } = await record([[look]], { init: Buffer.from('[init.mp4]') });
	assert.deepEqual(file, Buffer.concat([Buffer.from('[init.mp4]'), fragment(100), fragment(131.5)]));
	assert.equal(state.segments, 2);
});
