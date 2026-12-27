import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { clocks, fragment, INIT } from '../scripts/fragmented-mp4.mjs';
import { closeGaps } from '../src/fragments.js';

/**
 * Pieces of one fragment each, or of those given; `starts` is where the playlist
 * has them, every 2 s unless told, and `broken` which of them follow a break.
 */
async function closed(fragments, { broken = [], starts = fragments.map((_, i) => i * 2), init = INIT, cut = 0, rerun = null } = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'any-dl-fragments-'));
	try {
		const path = join(dir, 'out.mp4.part');
		const pieces = starts.map((start, i) => ({ start, ...(broken.includes(i) && { broken: true }) }));
		const offsets = [];
		fragments.reduce((end, piece) => (offsets.push(end + piece.length), end + piece.length), init.length);
		const before = Buffer.concat([init, ...fragments]);
		await writeFile(path, before.subarray(0, before.length - cut));
		const seconds = await closeGaps(path, { pieces: pieces.slice(0, rerun ?? undefined), offsets });
		if (rerun) await closeGaps(path, { pieces, offsets });
		return { seconds, before: before.subarray(0, before.length - cut), after: await readFile(path) };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const pictures = (buffer) => clocks(buffer).map(([picture]) => picture);

test('a clock that went on during a break is brought back to the playlist', async () => {
	for (const wide of [true, false]) {
		const { seconds, before, after } = await closed([180, 182, 191.5, 193.5, 300].map((at) => fragment(at, { wide })), { broken: [2, 4] });
		assert.deepEqual(clocks(after), [180, 182, 184, 186, 188].map((at) => [at, at]));
		assert.equal(seconds, 7.5 + 7.5 + 112);
		assert.equal(after.length, before.length);
	}
});

test('stopped at any piece and run again, it comes to the same', async () => {
	const fragments = [0, 2, 10, 12, 30, 32].map((at) => fragment(at));
	for (let rerun = 1; rerun <= fragments.length; rerun += 1) {
		assert.deepEqual(pictures((await closed(fragments, { broken: [2, 4], rerun })).after), [0, 2, 4, 6, 8, 10], `after ${rerun}`);
	}
});

test('a stall the playlist counts stays, before a break and behind it', async () => {
	// Nothing for 12 s inside a piece that is listed as that much longer.
	const { after } = await closed([0, 14, 46, 60].map((at) => fragment(at)), { broken: [2], starts: [0, 14, 16, 30] });
	assert.deepEqual(pictures(after), [0, 14, 16, 30]);
});

test('picture and sound are moved together, and never onto what they had', async () => {
	const apart = [fragment(0), fragment(2), fragment(9, { soundLate: 0.3 }), fragment(11, { soundLate: 0.3 })];
	const { after } = await closed(apart, { broken: [2] });
	assert.deepEqual(clocks(after).map((pair) => pair.map((at) => Math.round(at * 10) / 10)), [[0, 0], [2, 2], [4, 4.3], [6, 6.3]]);
	// Listed half a second shorter than it was.
	const long = await closed([fragment(0), fragment(9)], { broken: [1], starts: [0, 1] });
	assert.deepEqual(pictures(long.after), [0, 2]);
});

test('a piece listed as longer than it is makes no standstill', async () => {
	const { before, after } = await closed([0, 2, 4].map((at) => fragment(at)), { broken: [2], starts: [0, 2, 7] });
	assert.deepEqual(after, before);
});

test('a clock that started anew carries on, or is left alone where it is too narrow', async () => {
	const { after } = await closed([fragment(6936), fragment(0), fragment(2)], { broken: [1] });
	assert.deepEqual(pictures(after), [6936, 6938, 6940]);

	// 32 bits of a clock with a million ticks a second end after 71 minutes.
	const late = [4_300_000, 0].map((at) => fragment(at, { wide: at > 0 }));
	const narrow = await closed(late, { broken: [1] });
	assert.deepEqual(narrow.after, narrow.before);
});

test('without a break not a byte changes, nor in what is no such file', async () => {
	const steady = [5, 7.1, 9.1].map((at) => fragment(at, { soundLate: 0.02 }));
	const cases = [
		[steady, {}],
		[steady, { broken: [1] }],
		[[fragment(0), fragment(9)], {}],
		[[Buffer.alloc(500, 0x47), Buffer.alloc(500, 0x47)], { broken: [1], init: Buffer.alloc(0) }],
		[[fragment(0), fragment(9)], { broken: [1], cut: 200 }],
	];
	for (const [fragments, options] of cases) {
		const { seconds, before, after } = await closed(fragments, options);
		assert.equal(seconds, 0);
		assert.deepEqual(after, before);
	}
	// A count of samples that cannot be.
	const damaged = fragment(9);
	damaged.writeUInt32BE(0x7fffffff, damaged.lastIndexOf('trun') + 8);
	const { before, after } = await closed([fragment(0), damaged], { broken: [1] });
	assert.deepEqual(after, before);
});
