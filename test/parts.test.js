import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	hasRoomFor,
	isChapterSplit,
	loadRegistry,
	parseSplit,
	partFilename,
	planChapterParts,
	planParts,
	registryComplete,
	registryPath,
	registrySignature,
	saveRegistry,
} from '../src/parts.js';
import { UserFacingError } from '../src/util.js';

// 1080p60 at ~9.1 Mbps, the shape this was written for.
const BYTES_PER_SECOND = 9_110_000 / 8;

test('parseSplit reads durations', () => {
	assert.equal(parseSplit('2h'), 7200);
	assert.equal(parseSplit('90m'), 5400);
	assert.equal(parseSplit('45min'), 2700);
	assert.equal(parseSplit('30s'), 30);
	assert.equal(parseSplit('1.5h'), 5400);
});

test('parseSplit converts a size through the bitrate', () => {
	const seconds = parseSplit('10GB', { bytesPerSecond: BYTES_PER_SECOND });
	// 10 GiB at ~1.14 MB/s of video is a bit over two and a half hours.
	assert.ok(seconds > 9000 && seconds < 9800, `unexpected ${seconds}`);
});

test('parseSplit auto fits a part into half the free space, with room to spare', () => {
	const freeBytes = 12 * 1024 ** 3;
	const seconds = parseSplit('auto', { bytesPerSecond: BYTES_PER_SECOND, freeBytes });

	// Both the part and the MP4 built from it must fit, so a part can never be
	// more than half of what is free — and this keeps back a further tenth.
	assert.ok(seconds * BYTES_PER_SECOND * 2 < freeBytes, 'a part and its MP4 must fit together');
	assert.ok(seconds > 3600, `expected over an hour per part, got ${seconds}`);
});

test('a part planned by auto always passes the check that admits it', () => {
	// The two used the same margin once, which put every planned part exactly on
	// the limit: the first one was then refused by the check meant to let it in.
	for (const freeGb of [8, 12, 20, 60, 200]) {
		const freeBytes = freeGb * 1024 ** 3;
		const seconds = parseSplit('auto', { bytesPerSecond: BYTES_PER_SECOND, freeBytes });
		const estimate = seconds * BYTES_PER_SECOND;
		assert.ok(
			hasRoomFor(estimate, freeBytes),
			`a part planned for ${freeGb} GB free was refused by hasRoomFor`
		);
	}
});

test('parseSplit refuses auto when the disk cannot hold a usable part', () => {
	assert.throws(
		() => parseSplit('auto', { bytesPerSecond: BYTES_PER_SECOND, freeBytes: 50 * 1024 ** 2 }),
		UserFacingError
	);
});

test('parseSplit rejects nonsense', () => {
	assert.throws(() => parseSplit('later'), UserFacingError);
	assert.throws(() => parseSplit(''), UserFacingError);
	// A size without a bitrate cannot be converted, and guessing would be worse.
	assert.throws(() => parseSplit('10GB'), UserFacingError);
});

test('planParts cuts a range into consecutive pieces that cover it exactly', () => {
	const parts = planParts({ from: 0, to: 79200, splitSeconds: 14400 });

	assert.equal(parts[0].from, 0);
	assert.equal(parts.at(-1).to, 79200);
	for (let i = 1; i < parts.length; i += 1) {
		assert.equal(parts[i].from, parts[i - 1].to, 'parts must not overlap or leave gaps');
	}
});

test('planParts honours a starting offset', () => {
	const parts = planParts({ from: 600, to: 4200, splitSeconds: 1800 });
	assert.deepEqual(
		parts.map((part) => [part.from, part.to]),
		[
			[600, 2400],
			[2400, 4200],
		]
	);
});

test('planParts folds a tiny remainder into the part before it', () => {
	// 4h05m split at 4h would otherwise end with a five-minute file.
	const parts = planParts({ from: 0, to: 14700, splitSeconds: 14400 });
	assert.equal(parts.length, 1);
	assert.equal(parts[0].to, 14700);
});

test('planParts keeps a remainder that is worth having on its own', () => {
	const parts = planParts({ from: 0, to: 18000, splitSeconds: 14400 });
	assert.equal(parts.length, 2);
	assert.equal(parts[1].to, 18000);
});

test('planParts rejects an empty range', () => {
	assert.throws(() => planParts({ from: 100, to: 100, splitSeconds: 60 }), UserFacingError);
});

test('partFilename numbers parts so they sort in order', () => {
	assert.equal(partFilename('stream.mp4', 3, 18), 'stream - part 03.mp4');
	assert.equal(partFilename('stream', 7, 120), 'stream - part 007.mp4');
});

test('hasRoomFor demands space for the part and the MP4 at once', () => {
	const part = 5 * 1024 ** 3;
	assert.equal(hasRoomFor(part, 12 * 1024 ** 3), true);
	// 9 GB free cannot hold a 5 GB part twice over.
	assert.equal(hasRoomFor(part, 9 * 1024 ** 3), false);
	// Nothing known means nothing to object to.
	assert.equal(hasRoomFor(null, 1000), true);
});

test('registryPath sits beside the output, without doubling the extension', () => {
	assert.equal(registryPath('/videos/stream.mp4'), '/videos/stream.parts.json');
});

test('loadRegistry returns a register only when it describes this same download', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-parts-'));
	try {
		const path = join(directory, 'stream.parts.json');
		const signature = registrySignature({ provider: 'kick', id: 'abc', quality: '1080p60', from: 0, to: 79200 });

		await saveRegistry(path, {
			version: 1,
			signature,
			parts: [{ index: 1, from: 0, to: 100, done: true }],
		});

		const loaded = await loadRegistry(path, signature);
		assert.equal(loaded.parts[0].done, true);

		// A different quality is a different set of files entirely.
		const other = registrySignature({ provider: 'kick', id: 'abc', quality: '720p60', from: 0, to: 79200 });
		assert.equal(await loadRegistry(path, other), null);

		await writeFile(path, 'not json');
		assert.equal(await loadRegistry(path, signature), null);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a register survives its parts being moved away', async () => {
	// The point of the register: finished parts are copied elsewhere and deleted,
	// so progress can never be read from which files are present.
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-parts-'));
	try {
		const path = join(directory, 'stream.parts.json');
		const signature = 'kick:abc:1080p60:0:79200';
		await saveRegistry(path, {
			version: 1,
			signature,
			parts: [
				{ index: 1, from: 0, to: 14400, file: 'stream - part 01.mp4', done: true },
				{ index: 2, from: 14400, to: 28800, done: false },
			],
		});

		// No part files exist in the directory at all.
		const loaded = await loadRegistry(path, signature);
		assert.equal(loaded.parts.filter((part) => part.done).length, 1);
		assert.equal(loaded.parts.find((part) => !part.done).index, 2);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('registryComplete is true only when every part is done', () => {
	const parts = (...done) => ({ parts: done.map((d, i) => ({ index: i + 1, done: d })) });
	assert.equal(registryComplete(parts(true, true, true)), true);
	assert.equal(registryComplete(parts(true, false, true)), false);
	assert.equal(registryComplete({ parts: [] }), false);
	assert.equal(registryComplete(null), false);
});

// The chapters of the VOD the feature was written against, as Twitch hands them over.
const CHAPTERS = [
	{ title: 'Fortnite', startSec: 0, durationSec: 6532 },
	{ title: 'Exodus', startSec: 6532, durationSec: 5322 },
	{ title: 'Just Chatting', startSec: 11854, durationSec: 120 },
	{ title: 'World of Warcraft', startSec: 11974, durationSec: 26697 },
];
const VOD_END = 38671;

test('isChapterSplit recognises the keyword and nothing else', () => {
	assert.equal(isChapterSplit('chapters'), true);
	assert.equal(isChapterSplit(' Chapters '), true);
	assert.equal(isChapterSplit('2h'), false);
	assert.equal(isChapterSplit('auto'), false);
	assert.equal(isChapterSplit(null), false);
});

test('parseSplit points at chapters when it does not understand a value', () => {
	assert.throws(() => parseSplit('later'), (error) => error.hint.includes('chapters'));
});

test('planChapterParts makes one part per chapter, covering the range exactly', () => {
	const parts = planChapterParts({ chapters: CHAPTERS, from: 0, to: VOD_END });
	assert.deepEqual(parts, [
		{ index: 1, from: 0, to: 6532, title: 'Fortnite' },
		{ index: 2, from: 6532, to: 11854, title: 'Exodus' },
		{ index: 3, from: 11854, to: 11974, title: 'Just Chatting' },
		{ index: 4, from: 11974, to: VOD_END, title: 'World of Warcraft' },
	]);
});

test('planChapterParts keeps only the chapters a --from/--to range touches, clipped to it', () => {
	// The live check: 6400-6700 straddles the change from Fortnite to Exodus.
	const parts = planChapterParts({ chapters: CHAPTERS, from: 6400, to: 6700 });
	assert.deepEqual(parts, [
		{ index: 1, from: 6400, to: 6532, title: 'Fortnite' },
		{ index: 2, from: 6532, to: 6700, title: 'Exodus' },
	]);
	// Times stay against the whole VOD, as planParts() gives them.
	assert.deepEqual(
		planChapterParts({ chapters: CHAPTERS, from: 7000, to: 8000 }).map((p) => [p.from, p.to, p.title]),
		[[7000, 8000, 'Exodus']]
	);
});

test('planChapterParts folds a chapter of a few seconds into its neighbour', () => {
	const flicker = [
		{ title: 'Fortnite', startSec: 0, durationSec: 600 },
		{ title: 'Menu', startSec: 600, durationSec: 4 },
		{ title: 'Exodus', startSec: 604, durationSec: 600 },
	];
	assert.deepEqual(
		planChapterParts({ chapters: flicker, from: 0, to: 1204 }).map((p) => [p.index, p.from, p.to, p.title]),
		[
			[1, 0, 604, 'Fortnite'],
			[2, 604, 1204, 'Exodus'],
		]
	);
	// A range that catches only the last moments of a chapter: those go forward
	// into the next part rather than becoming a file of their own.
	assert.deepEqual(
		planChapterParts({ chapters: CHAPTERS, from: 6527, to: 6700 }).map((p) => [p.from, p.to, p.title]),
		[[6527, 6700, 'Exodus']]
	);
});

test('planChapterParts refuses a video without chapters and points at a time-based split', () => {
	for (const chapters of [[], null, undefined]) {
		assert.throws(
			() => planChapterParts({ chapters, from: 0, to: 3600 }),
			(error) => error instanceof UserFacingError && error.hint.includes('--split 2h')
		);
	}
});

test('planChapterParts refuses a range no chapter reaches', () => {
	const gappy = [{ title: 'Fortnite', startSec: 0, durationSec: 600 }];
	assert.throws(() => planChapterParts({ chapters: gappy, from: 1000, to: 2000 }), UserFacingError);
});

test('partFilename adds the game for a chapter part', () => {
	assert.equal(partFilename('stream.mp4', 3, 12, 'Exodus'), 'stream - part 03 - Exodus.mp4');
	// Cleaned like any other name: no separators, no characters Windows refuses.
	assert.equal(partFilename('stream.mp4', 1, 2, 'Half-Life: Alyx / VR'), 'stream - part 01 - Half-Life Alyx VR.mp4');
	// A title that cleans away to nothing leaves the plain name.
	assert.equal(partFilename('stream.mp4', 1, 2, '???'), 'stream - part 01.mp4');
});

test('partFilename for a time-based part is byte-for-byte what it always was', () => {
	// Archive jobs resume by these names; any change orphans the parts on disk.
	const base = 'xmerghani - 2026-11-21 - GTA VI.mp4';
	assert.equal(partFilename(base, 3, 21), 'xmerghani - 2026-11-21 - GTA VI - part 03.mp4');
	assert.equal(partFilename(base, 3, 21, null), 'xmerghani - 2026-11-21 - GTA VI - part 03.mp4');
	assert.equal(partFilename(base, 3, 21, undefined), 'xmerghani - 2026-11-21 - GTA VI - part 03.mp4');
	assert.equal(partFilename(base, 7, 120), 'xmerghani - 2026-11-21 - GTA VI - part 007.mp4');
});

test('registrySignature is unchanged for a time-based split and distinct for chapters', () => {
	const base = { provider: 'kick', id: 'abc', quality: '1080p60', from: 0, to: 79200 };
	assert.equal(registrySignature(base), 'kick:abc:1080p60:0:79200');
	// A register planned by time must never be resumed as a plan by chapter.
	assert.equal(registrySignature({ ...base, mode: 'chapters' }), 'kick:abc:1080p60:0:79200:chapters');
});
