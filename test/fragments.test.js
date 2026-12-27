import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { box } from '../scripts/tagged-mp4.mjs';
import { closeGaps } from '../src/fragments.js';

const words = (...values) => {
	const buffer = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => buffer.writeUInt32BE(value, i * 4));
	return buffer;
};
const trak = (id, timescale, type) =>
	box('trak', box('tkhd', words(0, 0, 0, id)), box('mdia', box('mdhd', words(0, 0, 0, timescale, 0)), box('hdlr', words(0, 0), Buffer.from(type, 'latin1'))));

// Picture at 1000 ticks a second, its lengths said once; sound at 48000, each its own.
const INIT = Buffer.concat([
	box('ftyp', Buffer.from('iso6')),
	box('moov', trak(1, 1000, 'vide'), trak(2, 48000, 'soun'), box('mvex', box('trex', words(0, 1, 1, 500, 0, 0)), box('trex', words(0, 2, 1, 0, 0, 0)))),
]);

/** Two seconds of both tracks, beginning at `at` seconds. */
function fragment(at, { wide = true, soundLate = 0 } = {}) {
	const tfdt = (ticks) => {
		if (!wide) return box('tfdt', words(0, ticks));
		const body = Buffer.alloc(12);
		body[0] = 1;
		body.writeBigUInt64BE(BigInt(ticks), 4);
		return box('tfdt', body);
	};
	return Buffer.concat([
		box(
			'moof',
			box('mfhd', words(0, 1)),
			box('traf', box('tfhd', words(0, 1)), tfdt(Math.round(at * 1000)), box('trun', words(0, 4))),
			box('traf', box('tfhd', words(0, 2)), tfdt(Math.round((at + soundLate) * 48000)), box('trun', words(0x301, 2, 0, 48000, 7, 48000, 7)))
		),
		box('mdat', Buffer.from('pictures')),
	]);
}

/** Where each fragment's two tracks say they begin, in seconds. */
function clocks(buffer) {
	const found = [];
	for (let i = buffer.indexOf('tfdt'); i !== -1; i = buffer.indexOf('tfdt', i + 4)) {
		found.push((buffer[i + 4] === 1 ? Number(buffer.readBigUInt64BE(i + 8)) : buffer.readUInt32BE(i + 8)) / (found.length % 2 ? 48000 : 1000));
	}
	return Array.from({ length: found.length / 2 }, (_, i) => [found[i * 2], found[i * 2 + 1]]);
}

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
