import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	hasRoomFor,
	isChapterSplit,
	keptPlanNotice,
	loadRegistry,
	parseSplit,
	partFilename,
	planChapterParts,
	planHeadline,
	planParts,
	planSeconds,
	registryComplete,
	registryPartFilename,
	checkPlan,
	isShortCopy,
	claimPartsName,
	extendNotice,
	extendPlan,
	parseSignature,
	registerCovers,
	registryPath,
	registrySignature,
	renameOver,
	replanNotice,
	replanRemaining,
	saveRegistry,
} from '../src/parts.js';
import { taggedMp4 } from '../scripts/tagged-mp4.mjs';
import { formatStretch } from '../src/stretch.js';
import { NAME_MAX_BYTES, sanitizeFilename, UserFacingError } from '../src/util.js';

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

test('a part --split auto planned can be resumed, however much of it is there', () => {
	const free = 100 * 1024 ** 3;
	const part = parseSplit('auto', { bytesPerSecond: 1024 ** 2, freeBytes: free }) * 1024 ** 2;
	for (const share of [0, 0.1, 0.3, 0.5, 0.9, 1]) {
		assert.equal(hasRoomFor(part, free - part * share, part * share), true, `${share * 100}% fetched`);
	}
	assert.equal(hasRoomFor(part, part * 0.5, part * 0.9), false, 'and is still refused where the rest does not fit');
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

test('a register whose parts could name a file outside the folder is not loaded', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-parts-'));
	try {
		const path = join(directory, 'stream.parts.json');
		const signature = 'kick:abc:1080p60:0:79200';
		const part = { index: 1, from: 0, to: 100, done: false };
		// Built straight from the fields, the first would have been saved as
		// "<folder>/../../evil.mp4".
		assert.match(partFilename('stream.mp4', '/../../evil', 1), /\/\.\.\/\.\.\/evil\.mp4$/);
		for (const bad of [
			{ ...part, index: '/../../evil' },
			{ ...part, index: 0 },
			{ ...part, index: 1.5 },
			{ ...part, from: 'x' },
			{ ...part, to: null },
			{ ...part, title: { toString: null } },
			null,
		]) {
			await saveRegistry(path, { version: 1, signature, parts: [bad] });
			assert.equal(await loadRegistry(path, signature), null, JSON.stringify(bad));
		}
		await saveRegistry(path, { version: 1, signature, nameWidth: 1e9, parts: [part] });
		assert.equal(await loadRegistry(path, signature), null, 'a padding width that would eat the memory');

		await saveRegistry(path, { version: 1, signature, nameWidth: 3, parts: [{ ...part, title: 'Exodus' }] });
		assert.ok(await loadRegistry(path, signature));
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

test('planChapterParts leaves no stretch of the range out, wherever the markers fall', () => {
	// A first marker after the start, a gap between two, and a last chapter whose
	// stated length stops short of the end: every second still lands in a part.
	const sparse = [
		{ title: 'Fortnite', startSec: 120, durationSec: 600 },
		{ title: 'Exodus', startSec: 900, durationSec: 600 },
	];
	assert.deepEqual(
		planChapterParts({ chapters: sparse, from: 0, to: 2000 }).map((p) => [p.from, p.to, p.title]),
		[
			[0, 900, 'Fortnite'],
			[900, 2000, 'Exodus'],
		]
	);
	// Overlapping markers do not save the same minutes twice.
	const overlapping = [
		{ title: 'A', startSec: 0, durationSec: 700 },
		{ title: 'B', startSec: 600, durationSec: 600 },
	];
	assert.deepEqual(
		planChapterParts({ chapters: overlapping, from: 0, to: 1200 }).map((p) => [p.from, p.to]),
		[
			[0, 600],
			[600, 1200],
		]
	);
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

test('registrySignature leaves the part length out, so a re-run with another --split keeps its plan', () => {
	const base = { provider: 'kick', id: 'abc', quality: '1080p60', from: 0, to: 79200 };
	// --split auto works its length out from the free space of the moment: were
	// it part of the signature, every re-run would orphan the finished parts.
	assert.equal(registrySignature({ ...base, splitSeconds: 3360 }), registrySignature({ ...base, splitSeconds: 4860 }));
	assert.equal(registrySignature({ ...base, split: '2h' }), registrySignature(base));
	// What does belong to the download still tells two apart.
	assert.notEqual(registrySignature({ ...base, to: 79201 }), registrySignature(base));
	assert.notEqual(registrySignature({ ...base, id: 'abd' }), registrySignature(base));
});

// --- Re-planning the parts still to come -------------------------------------

/** A register as a run leaves it: 6 x 10 min over an hour, the first two saved. */
function sampleRegistry() {
	const parts = planParts({ from: 0, to: 3600, splitSeconds: 600 }).map((part) => ({ ...part, done: false }));
	for (const part of parts.slice(0, 2)) {
		part.done = true;
		part.file = partFilename('stream.mp4', part.index, parts.length);
		part.bytes = 1000 + part.index;
	}
	return { version: 1, signature: 'twitch:1:160p30:0:3600', quality: '160p30', parts };
}

test('replanRemaining re-cuts only the parts not yet saved and records the change', () => {
	const before = sampleRegistry();
	const snapshot = structuredClone(before);
	const { registry: after, changed } = replanRemaining(before, {
		splitSeconds: 300,
		split: '5m',
		at: '2026-01-01T00:00:00.000Z',
	});

	assert.equal(changed, true);
	// The input is left alone: the caller decides whether to save the result.
	assert.deepEqual(before, snapshot);

	// Finished parts, their files and sizes are exactly as they were.
	assert.deepEqual(after.parts.slice(0, 2), snapshot.parts.slice(0, 2));

	// The rest of the range, 20:00 to 1:00:00, is cut again into 5-minute parts,
	// numbered on from the last finished one.
	const tail = after.parts.slice(2);
	assert.deepEqual(
		tail.map((part) => [part.index, part.from, part.to, part.done]),
		[3, 4, 5, 6, 7, 8, 9, 10].map((index, i) => [index, 1200 + i * 300, 1500 + i * 300, false])
	);
	assert.equal(after.parts.at(-1).to, 3600);
	for (let i = 1; i < after.parts.length; i += 1) {
		assert.equal(after.parts[i].from, after.parts[i - 1].to, 'no gap or overlap after a re-plan');
	}

	// One plan, and a record of the one it replaced.
	assert.equal(after.splitSeconds, 300);
	assert.equal(after.split, '5m');
	assert.equal(after.signature, snapshot.signature, 'the signature does not depend on the part size');
	assert.deepEqual(after.replans, [
		{
			at: '2026-01-01T00:00:00.000Z',
			afterPart: 2,
			from: 1200,
			split: '5m',
			previous: { splitSeconds: 600, parts: 6 },
			splitSeconds: 300,
			parts: 10,
		},
	]);
});

test('replanRemaining can also make the parts still to come longer', () => {
	const { registry: after } = replanRemaining(sampleRegistry(), { splitSeconds: 1800 });
	assert.deepEqual(
		after.parts.map((part) => [part.index, part.from, part.to]),
		[
			[1, 0, 600],
			[2, 600, 1200],
			[3, 1200, 3000],
			[4, 3000, 3600],
		]
	);
});

test('replanRemaining leaves a register alone when the new cut is the same', () => {
	const before = sampleRegistry();
	const result = replanRemaining(before, { splitSeconds: 600 });
	assert.equal(result.changed, false);
	assert.equal(result.registry, before);
	assert.equal(before.replans, undefined);
});

test('replanRemaining has nothing to do once every part is saved', () => {
	const before = sampleRegistry();
	for (const part of before.parts) part.done = true;
	assert.equal(replanRemaining(before, { splitSeconds: 60 }).changed, false);
});

test('replanRemaining refuses a register whose finished parts are not a prefix', () => {
	const before = sampleRegistry();
	before.parts[4].done = true;
	assert.throws(() => replanRemaining(before, { splitSeconds: 60 }), UserFacingError);
});

test('a second re-plan keeps the first finished parts and the history of both', () => {
	const first = replanRemaining(sampleRegistry(), { splitSeconds: 300, at: 'a' }).registry;
	first.parts[2].done = true;
	first.parts[2].file = registryPartFilename('stream.mp4', first, first.parts[2]);

	const second = replanRemaining(first, { splitSeconds: 1200, at: 'b' }).registry;
	assert.deepEqual(second.parts.slice(0, 3), first.parts.slice(0, 3));
	assert.equal(second.replans.length, 2);
	assert.deepEqual(second.replans[1].previous, { splitSeconds: 300, parts: 10 });
	assert.equal(second.replans[1].afterPart, 3);
	assert.equal(second.parts.at(-1).to, 3600);
});

test('a register that is never re-planned names its parts exactly as before', () => {
	// Long-running jobs find their files by these names; they must not move.
	const registry = sampleRegistry();
	for (const part of registry.parts) {
		assert.equal(
			registryPartFilename('stream.mp4', registry, part),
			partFilename('stream.mp4', part.index, registry.parts.length)
		);
	}
	assert.equal(registryPartFilename('stream.mp4', registry, registry.parts[2]), 'stream - part 03.mp4');

	const wide = { parts: planParts({ from: 0, to: 120 * 60, splitSeconds: 60 }) };
	assert.equal(registryPartFilename('stream.mp4', wide, wide.parts[6]), 'stream - part 007.mp4');
});

test('re-planned parts continue the numbering, and the width only ever grows', () => {
	// 6 parts, 2 saved as "part 01" and "part 02"; the rest cut into 1-minute
	// parts makes 42 in all — still two digits, so nothing changes shape.
	const narrow = replanRemaining(sampleRegistry(), { splitSeconds: 60 }).registry;
	assert.equal(narrow.parts.length, 42);
	assert.equal(registryPartFilename('stream.mp4', narrow, narrow.parts[2]), 'stream - part 03.mp4');
	assert.equal(registryPartFilename('stream.mp4', narrow, narrow.parts.at(-1)), 'stream - part 42.mp4');

	// Past 99 the new parts need a third digit; the saved ones keep their names.
	const wide = replanRemaining(sampleRegistry(), { splitSeconds: 20 }).registry;
	assert.equal(wide.parts.length, 122);
	assert.equal(wide.parts[0].file, 'stream - part 01.mp4');
	assert.equal(registryPartFilename('stream.mp4', wide, wide.parts[2]), 'stream - part 003.mp4');
	assert.equal(registryPartFilename('stream.mp4', wide, wide.parts.at(-1)), 'stream - part 122.mp4');

	// Cutting back down keeps three digits, so the files still line up.
	wide.parts[2].done = true;
	const back = replanRemaining(wide, { splitSeconds: 1200 }).registry;
	assert.equal(back.parts.length, 5);
	assert.equal(registryPartFilename('stream.mp4', back, back.parts[3]), 'stream - part 004.mp4');
});

test('planSeconds reads the recorded plan, or the first part of an older register', () => {
	assert.equal(planSeconds(sampleRegistry()), 600);
	assert.equal(planSeconds({ splitSeconds: 45, parts: [{ from: 0, to: 600 }] }), 45);
	assert.equal(planSeconds(replanRemaining(sampleRegistry(), { splitSeconds: 300 }).registry), 300);
});

test('planHeadline describes the plan in use, not the --split just parsed', () => {
	const fresh = sampleRegistry();
	for (const part of fresh.parts) part.done = false;
	assert.equal(planHeadline(fresh), 'Splitting into 6 parts of about 00:10:00.');

	assert.equal(planHeadline(sampleRegistry()), '6 parts of about 00:10:00, 2 already done.');

	const replanned = replanRemaining(sampleRegistry(), { splitSeconds: 300 }).registry;
	assert.equal(planHeadline(replanned), '10 parts, 2 already done; the rest about 00:05:00 each.');
});

test('keptPlanNotice speaks up only when --split no longer matches the plan', () => {
	const registry = sampleRegistry();
	const registryFile = '/v/stream.parts.json';

	assert.equal(keptPlanNotice({ registry, requestedSeconds: 600, split: '10m', registryFile }), null);
	assert.equal(
		keptPlanNotice({ registry, requestedSeconds: 30, split: '30s', registryFile }),
		'Kept the earlier plan of 6 x 00:10:00 (--split 30s now means 00:00:30); add --replan to re-cut the parts still to come, or delete /v/stream.parts.json and its parts to start over.'
	);
	// auto on a disk that has filled up since: the plan still stands.
	assert.equal(
		keptPlanNotice({ registry, requestedSeconds: null, split: 'auto', registryFile }),
		'Kept the earlier plan of 6 x 00:10:00; add --replan to re-cut the parts still to come, or delete /v/stream.parts.json and its parts to start over.'
	);
});

test('replanNotice says what was cut and what was kept', () => {
	const before = sampleRegistry();
	const after = replanRemaining(before, { splitSeconds: 300 }).registry;
	assert.equal(
		replanNotice(before, after),
		'Re-cut the 4 parts still to come into 8 of about 00:05:00 (parts 3-10); parts 1-2 are unchanged.'
	);
});

test('saveRegistry replaces the register whole and leaves no temporary file', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-parts-'));
	try {
		const path = join(directory, 'stream.parts.json');
		const before = sampleRegistry();
		await saveRegistry(path, before);
		const after = replanRemaining(before, { splitSeconds: 300 }).registry;
		await saveRegistry(path, after);

		assert.deepEqual(await loadRegistry(path, before.signature), after);
		assert.deepEqual(await readdir(directory), ['stream.parts.json']);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a plan by chapter is never re-cut, and speaks of chapters rather than lengths', () => {
	const registry = {
		version: 1,
		signature: registrySignature({ provider: 'twitch', id: '1', quality: '160p30', from: 0, to: VOD_END, mode: 'chapters' }),
		parts: planChapterParts({ chapters: CHAPTERS, from: 0, to: VOD_END }).map((part) => ({ ...part, done: false })),
	};
	assert.equal(planHeadline(registry), 'Splitting into 4 parts, one per chapter.');
	registry.parts[0].done = true;
	assert.equal(planHeadline(registry), '4 parts, one per chapter, 1 already done.');

	assert.throws(() => replanRemaining(registry, { splitSeconds: 600 }), UserFacingError);
	assert.equal(keptPlanNotice({ registry, requestedSeconds: null, split: 'chapters', registryFile: 'x' }), null);

	// Names still carry the game, exactly as partFilename gives them.
	assert.equal(registryPartFilename('stream.mp4', registry, registry.parts[1]), 'stream - part 02 - Exodus.mp4');
});

test('a plan longer than the range is described by what it actually cuts', () => {
	// --split auto on a roomy disk works out to days; two minutes of video cut
	// that way is one part of two minutes, and should say so.
	const registry = {
		signature: 'twitch:1:160p30:0:120',
		splitSeconds: 222351,
		parts: planParts({ from: 0, to: 120, splitSeconds: 222351 }).map((part) => ({ ...part, done: false })),
	};
	assert.equal(planHeadline(registry), 'Splitting into 1 part of about 00:02:00.');

	const before = sampleRegistry();
	const after = replanRemaining(before, { splitSeconds: 222351 }).registry;
	assert.equal(
		replanNotice(before, after),
		'Re-cut the 4 parts still to come into 1 of about 00:40:00 (part 3); parts 1-2 are unchanged.'
	);
	assert.equal(planHeadline(after), '3 parts, 2 already done; the rest about 00:40:00 each.');
});

/** A rename that fails with each code in turn before it works, and what was waited. */
function flakyRename(...codes) {
	const waits = [];
	let calls = 0;
	return {
		waits,
		calls: () => calls,
		wait: async (ms) => void waits.push(ms),
		renameFile: async (from, to) => {
			calls += 1;
			const code = codes.shift();
			if (code) throw Object.assign(new Error(`${code}: rename`), { code });
			await rename(from, to);
		},
	};
}

test('on Windows the register is saved once whatever held the old one lets go', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-parts-'));
	try {
		const path = join(directory, 'stream.parts.json');
		await saveRegistry(path, { version: 1, signature: 's', parts: [{ index: 1, from: 0, to: 5, done: false }] });
		const flaky = flakyRename('EPERM', 'EACCES', 'EBUSY');
		await saveRegistry(path, { version: 1, signature: 's', parts: [{ index: 1, from: 0, to: 5, done: true }] }, { platform: 'win32', ...flaky });
		assert.equal((await loadRegistry(path, 's')).parts[0].done, true);
		assert.deepEqual(await readdir(directory), ['stream.parts.json']);
		assert.deepEqual(flaky.waits, [50, 100, 200]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a rename is given up on in the end, and at once where waiting cannot help', async () => {
	const held = flakyRename(...Array(20).fill('EPERM'));
	await assert.rejects(renameOver('a', 'b', { platform: 'win32', ...held }), { code: 'EPERM' });
	assert.equal(held.calls(), 6);
	assert.ok(held.waits.reduce((sum, ms) => sum + ms, 0) < 2000);

	const full = flakyRename('ENOSPC');
	await assert.rejects(renameOver('a', 'b', { platform: 'win32', ...full }), { code: 'ENOSPC' });
	assert.equal(full.calls(), 1);

	const denied = flakyRename('EPERM');
	await assert.rejects(renameOver('a', 'b', { platform: 'linux', ...denied }), { code: 'EPERM' });
	assert.equal(denied.calls(), 1);
});

// --- which name the parts are numbered from -------------------------------------

const WANTED = 'twitch:42:1080p60:0:7200';
const registerFor = (signature, extra = {}) =>
	JSON.stringify({ version: 1, signature, parts: [{ index: 1, from: 0, to: 7200, done: true }], ...extra });

/** A folder holding `files` (name → content), handed to `check`. */
async function withFolder(files, check) {
	const dir = await mkdtemp(join(tmpdir(), 'any-dl-claim-'));
	try {
		for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
		await check(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const claimIn = (dir, options = {}) => claimPartsName({ dir, file: 's.mp4', signature: WANTED, ...options });

test('parseSignature reads every form a register has been written with', () => {
	const base = { provider: 'kick', id: '019fdd44-f600', quality: '1080p60', from: 0, to: 60 };
	assert.deepEqual(parseSignature('kick:019fdd44-f600:1080p60:0:60'), { ...base, mode: null });
	assert.deepEqual(parseSignature('kick:019fdd44-f600:1080p60:0:60:chapters'), { ...base, mode: 'chapters' });
	assert.equal(parseSignature('kick:019fdd44-f600:1080p60:0:60:chapters=a:1:2|b').mode, 'chapters=a:1:2|b');
	for (const bad of ['s', '', null, undefined, 'a:b:c', 7]) assert.equal(parseSignature(bad), null);
	const made = registrySignature({ provider: 'twitch', id: '1', quality: null, from: null, to: 59.6, mode: 'chapters' });
	assert.deepEqual(parseSignature(made), { provider: 'twitch', id: '1', quality: 'default', from: 0, to: 60, mode: 'chapters' });
});

test('registerCovers compares the stretch of the video, not the quality or the cut', () => {
	const covers = (signature, wanted) => registerCovers({ signature }, { provider: 'twitch', id: '42', from: 0, to: 7200, ...wanted });
	assert.ok(covers(WANTED));
	assert.ok(covers('twitch:42:360p30:0:7200:chapters'));
	assert.ok(covers(WANTED, { from: 60, to: 120 }), 'a range inside it');
	assert.equal(covers(WANTED, { to: null }), false, 'of unknown length: it may well be longer');
	assert.ok(covers('twitch:42:1080p60:0:7198', { openEnd: true }), 'a listing that moved by two seconds');
	assert.equal(covers('twitch:42:1080p60:0:7198'), false, 'an end asked for by name is not rounded');
	assert.equal(covers('twitch:42:1080p60:0:7190', { openEnd: true }), false);
	assert.equal(covers('twitch:42:1080p60:0:3600', { openEnd: true }), false);
	assert.equal(covers('twitch:42:1080p60:60:7200', { openEnd: true }), false);
	assert.equal(covers('twitch:42:1080p60:0:7200:chapters=exodus'), false, 'only some of the games');
	assert.equal(covers('twitch:43:1080p60:0:7200'), false);
	assert.equal(covers('nonsense'), false);
});

test('claimPartsName keeps the plain name when nothing is in the way', async () => {
	const free = { file: 's.mp4', registry: null, why: null };
	await withFolder({}, async (dir) => {
		assert.deepEqual(await claimIn(dir), free);
		assert.deepEqual(await claimIn(join(dir, 'not made yet')), free);
	});
	// None of these is a part of "s" or a register of it.
	const harmless = ['s.mp4', 's.mp4.lock', 's.mp4.part', 's (2).mp4', 's - part 2.mp4', 's - part two.mp4', 's - part 02.txt', 'other - part 01.mp4', 'sx.parts.json', 's (02).parts.json', 's (1).parts.json'];
	await withFolder(Object.fromEntries(harmless.map((name) => [name, 'x'])), async (dir) => {
		assert.deepEqual(await claimIn(dir), free);
	});
});

test('claimPartsName never takes a name with another plan or stray parts under it', async () => {
	const cases = [
		['s.parts.json', registerFor('twitch:42:1080p60:0:3600'), /another download of this video \(range 00:00:00 → 01:00:00\)/],
		['s.parts.json', registerFor('twitch:42:720p60:0:7200'), /\(quality 720p60\)/],
		['s.parts.json', registerFor(`${WANTED}:chapters`), /\(cut by chapter\)/],
		['s.parts.json', registerFor(`${WANTED}:chapters=exodus|just chat`), /only the chapters exodus, just chat/],
		['s.parts.json', registerFor('twitch:43:1080p60:0:7200'), /another video/],
		['s.parts.json', '{"version": 1, "sig', /cannot be read/],
		['s.parts.json', JSON.stringify({ version: 1, signature: WANTED, parts: [] }), /cannot be read/],
		['s - part 01.mp4', 'x', /without their \.parts\.json/],
		['s - part 07.mp4', 'x', /without their \.parts\.json/],
		['s - part 02 - Exodus.mp4', 'x', /without their \.parts\.json/],
		['s - part 01.mp4.part', 'x', /without their \.parts\.json/],
		['s - part 01.mp4.part.state', 'x', /without their \.parts\.json/],
		['s - part 01.mp4.sound.part', 'x', /without their \.parts\.json/],
		['s - part 01.mp4.sound.part.state', 'x', /without their \.parts\.json/],
	];
	for (const [name, content, why] of cases) {
		await withFolder({ [name]: content }, async (dir) => {
			const claimed = await claimIn(dir);
			assert.equal(claimed.file, 's (2).mp4', name);
			assert.equal(claimed.registry, null);
			assert.match(claimed.why, why);
		});
	}
	await withFolder({ 's.parts.json': registerFor('twitch:42:1080p60:0:60'), 's (2) - part 01.mp4': 'x', 's (3).parts.json': 'torn' }, async (dir) => {
		assert.equal((await claimIn(dir)).file, 's (4).mp4');
	});
});

test('claimPartsName finds the register of this very download under any number', async () => {
	await withFolder({ 's.parts.json': registerFor(WANTED), 's - part 01.mp4': 'x' }, async (dir) => {
		const claimed = await claimIn(dir);
		assert.equal(claimed.file, 's.mp4');
		assert.equal(claimed.registry.signature, WANTED);
		assert.equal(claimed.why, null);
	});
	await withFolder({ 's.parts.json': registerFor('twitch:42:1080p60:0:60'), 's (12).parts.json': registerFor(WANTED) }, async (dir) => {
		const claimed = await claimIn(dir);
		assert.equal(claimed.file, 's (12).mp4');
		assert.equal(claimed.registry.signature, WANTED);
		assert.match(claimed.why, /range/);
	});
	// The plain name has become free since: the download stays where it is.
	await withFolder({ 's (2).parts.json': registerFor(WANTED) }, async (dir) => {
		const claimed = await claimIn(dir);
		assert.equal(claimed.file, 's (2).mp4');
		assert.equal(claimed.why, null);
	});
});

test('claimPartsName follows an end of the video that moved by a second or two', async () => {
	await withFolder({ 's.parts.json': registerFor('twitch:42:1080p60:0:7201') }, async (dir) => {
		assert.equal((await claimIn(dir, { openEnd: true })).registry.signature, 'twitch:42:1080p60:0:7201');
		assert.equal((await claimIn(dir)).file, 's (2).mp4', 'an end asked for with --to is taken at its word');
	});
	await withFolder({ 's.parts.json': registerFor('twitch:42:1080p60:0:7210') }, async (dir) => {
		assert.equal((await claimIn(dir, { openEnd: true })).file, 's (2).mp4');
	});
});

test('the longest name still fits with a number, a chapter and the pieces of a part', () => {
	const stem = 'ż'.repeat(300);
	const name = sanitizeFilename(stem);
	const part = partFilename(`${name} (99).mp4`, 3, 9, 'A chapter with a rather long title of its own');
	assert.ok(Buffer.byteLength(`${part}.part.state`) <= NAME_MAX_BYTES);
});

test('a register covers nothing when the length asked for is unknown', () => {
	const register = { signature: 'twitch:1:1080p60:0:60', complete: true };
	assert.equal(registerCovers(register, { provider: 'twitch', id: '1', from: 0, to: 60 }), true);
	assert.equal(registerCovers(register, { provider: 'twitch', id: '1', from: 0, to: undefined, openEnd: true }), false);
});

test('a folder that cannot be listed is a message, not a stack trace', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-unlistable-'));
	try {
		chmodSync(dir, 0o300);
		await assert.rejects(async () => claimPartsName({ dir, file: 'x.mp4', signature: 'twitch:1:1080p60:0:60' }), (error) => error instanceof UserFacingError && /Could not look into/.test(error.message));
	} finally {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- a plan nothing was saved from ------------------------------------------------

const unusedPlan = (signature, extra = {}) =>
	JSON.stringify({ version: 1, signature, parts: [{ index: 1, from: 0, to: 3600, done: false }, { index: 2, from: 3600, to: 7200, done: false }], ...extra });

test('claimPartsName gives the name of a plan nothing was saved from to the next one', async () => {
	await withFolder({ 's.parts.json': unusedPlan('twitch:42:1080p60:0:7200') }, async (dir) => {
		const claimed = await claimPartsName({ dir, file: 's.mp4', signature: 'twitch:42:480p30:0:7200' });
		assert.deepEqual(claimed, { file: 's.mp4', registry: null, why: null, replaces: 'quality 1080p60' });
		assert.ok((await claimIn(dir)).registry, 'the same download still finds its plan');
	});
	// A plan re-cut before anything was saved is no more used than it was.
	const recut = unusedPlan('twitch:42:720p60:0:7200', { replans: [{ afterPart: 0 }], nameWidth: 2 });
	await withFolder({ 's.parts.json': recut }, async (dir) => {
		assert.equal((await claimIn(dir)).file, 's.mp4');
	});
	// Under a number: with the plain name taken for good, "(2)" is used again.
	await withFolder({ 's.parts.json': registerFor('twitch:42:360p30:0:7200'), 's (2).parts.json': unusedPlan('twitch:42:720p60:0:7200') }, async (dir) => {
		const claimed = await claimIn(dir);
		assert.equal(claimed.file, 's (2).mp4');
		assert.equal(claimed.replaces, 'quality 720p60');
		assert.match(claimed.why, /quality 360p30/);
	});
});

test('claimPartsName keeps the name of a plan that anything was, or may be, saved from', async () => {
	const other = 'twitch:42:720p60:0:7200';
	const plan = unusedPlan(other);
	const parts = (change) => JSON.stringify({ ...JSON.parse(plan), parts: JSON.parse(plan).parts.map((part, i) => ({ ...part, ...change[i] })) });
	const cases = {
		'a finished part that was moved away': { 's.parts.json': parts([{ done: true }]) },
		'a part not marked done but with its file noted': { 's.parts.json': parts([{ file: 's - part 01.mp4' }]) },
		'a finished part on disk': { 's.parts.json': plan, 's - part 01.mp4': 'x' },
		'pieces of a part': { 's.parts.json': plan, 's - part 01.mp4.part': 'x' },
		'the sound of a part': { 's.parts.json': plan, 's - part 01.mp4.sound.part': 'x' },
		'the record of its pieces': { 's.parts.json': plan, 's - part 01.mp4.part.state': 'x' },
		'a re-cut made after a finished part': { 's.parts.json': unusedPlan(other, { replans: [{ afterPart: 1 }] }) },
		'another video': { 's.parts.json': unusedPlan('twitch:43:1080p60:0:7200') },
		'a version not known here': { 's.parts.json': unusedPlan(other, { version: 2 }) },
		'a run in progress': { 's.parts.json': plan, 's.mp4.lock': JSON.stringify({ pid: process.ppid }) },
	};
	for (const [name, files] of Object.entries(cases)) {
		await withFolder(files, async (dir) => {
			const claimed = await claimIn(dir);
			assert.equal(claimed.file, 's (2).mp4', name);
			assert.equal(claimed.replaces, undefined, name);
		});
	}
	// This run holds the lock on the plain name itself by then.
	await withFolder({ 's.parts.json': plan, 's.mp4.lock': JSON.stringify({ pid: process.pid }) }, async (dir) => {
		assert.equal((await claimIn(dir)).file, 's.mp4');
	});
});

// --- a video that has grown since it was split ------------------------------------

const grownPlan = (extra = {}) => ({
	version: 1,
	signature: 'twitch:42:1080p60:0:5000',
	openEnd: true,
	splitSeconds: 1800,
	parts: [
		{ index: 1, from: 0, to: 1800, done: true },
		{ index: 2, from: 1800, to: 3600, done: true },
		{ index: 3, from: 3600, to: 5000, done: true, savedTo: 4990 },
	],
	complete: true,
	...extra,
});

test('claimPartsName finds this download from when the video was shorter', async () => {
	const claimGrown = (dir, options = {}) => claimIn(dir, { openEnd: true, grows: true, ...options });
	await withFolder({ 's.parts.json': JSON.stringify(grownPlan()) }, async (dir) => {
		const claimed = await claimGrown(dir);
		assert.equal(claimed.file, 's.mp4');
		assert.equal(claimed.grown, true);
		assert.equal(claimed.registry.signature, 'twitch:42:1080p60:0:5000');
		assert.equal((await claimIn(dir)).file, 's (2).mp4', 'an end asked for with --to is another download');
	});
	// The one that already has this length wins over the one it grew from.
	await withFolder({ 's.parts.json': JSON.stringify(grownPlan()), 's (2).parts.json': registerFor(WANTED) }, async (dir) => {
		const claimed = await claimGrown(dir);
		assert.equal(claimed.file, 's (2).mp4');
		assert.equal(claimed.grown, undefined);
	});
	const not = {
		'an end that was asked for, or an older version': { openEnd: undefined },
		'another quality': { signature: 'twitch:42:720p60:0:5000' },
		'another start': { signature: 'twitch:42:1080p60:60:5000' },
		'a longer video': { signature: 'twitch:42:1080p60:0:9000' },
		'a plan by chapter': { signature: 'twitch:42:1080p60:0:5000:chapters' },
	};
	for (const [name, extra] of Object.entries(not)) {
		await withFolder({ 's.parts.json': JSON.stringify(grownPlan(extra)) }, async (dir) => {
			assert.equal((await claimGrown(dir)).file, 's (2).mp4', name);
		});
	}
	const chapters = grownPlan({ signature: 'twitch:42:1080p60:0:5000:chapters' });
	await withFolder({ 's.parts.json': JSON.stringify(chapters) }, async (dir) => {
		const claimed = await claimGrown(dir, { signature: `${WANTED}:chapters` });
		assert.equal(claimed.file, 's (2).mp4');
		assert.equal(claimed.why, 'parts of this video from when it was shorter (01:23:20)');
	});
});

test('extendPlan keeps finished parts and follows on from where the last one ended', () => {
	const before = grownPlan();
	const copy = structuredClone(before);
	const after = extendPlan(before, { signature: 'twitch:42:1080p60:0:9000', to: 9000, at: 'now' });
	assert.deepEqual(before, copy, 'the register given is not touched');
	assert.deepEqual(after.parts.slice(0, 3), before.parts);
	assert.deepEqual(after.parts.slice(3), [
		{ index: 4, from: 4990, to: 6790, done: false },
		{ index: 5, from: 6790, to: 8590, done: false },
		{ index: 6, from: 8590, to: 9000, done: false },
	]);
	assert.equal(after.complete, undefined);
	assert.equal(registryComplete(after), false);
	assert.equal(after.signature, 'twitch:42:1080p60:0:9000');
	assert.deepEqual(after.extensions, [{ at: 'now', from: 4990, to: 9000, previous: { to: 5000, parts: 3 } }]);
	assert.equal(
		extendNotice(before, after),
		'The video has grown since this download was planned, from 01:23:20 to 02:30:00: carrying on to its new end; the 3 finished parts are kept.'
	);
	// Again, once those are saved.
	const saved = { ...after, parts: after.parts.map((part) => ({ ...part, done: true })) };
	const twice = extendPlan(saved, { signature: 'twitch:42:1080p60:0:9100', to: 9100 });
	assert.deepEqual(twice.parts.at(-1), { index: 7, from: 9000, to: 9100, done: false });
	assert.equal(twice.extensions.length, 2);
});

test('extendPlan plans an unfinished last part again and leaves the others before it', () => {
	const parts = grownPlan().parts.map(({ savedTo, ...part }) => ({ ...part, done: part.index === 1 }));
	const after = extendPlan(grownPlan({ parts, complete: undefined }), { signature: 'x', to: 6000 });
	assert.deepEqual(after.parts, [
		{ index: 1, from: 0, to: 1800, done: true },
		{ index: 2, from: 1800, to: 3600, done: false },
		{ index: 3, from: 3600, to: 5400, done: false },
		{ index: 4, from: 5400, to: 6000, done: false },
	]);
});

test('extendPlan never adds a part too short to hold a picture', () => {
	const after = extendPlan(grownPlan(), { signature: 'x', to: 5003 });
	assert.deepEqual(after.parts.at(-1), { index: 4, from: 4988, to: 5003, done: false });
});

test('a stream that ended just past the length listed while it ran still has its end fetched', async () => {
	const register = {
		version: 1,
		signature: 'twitch:42:720p60:0:3600',
		openEnd: true,
		splitSeconds: 1800,
		complete: true,
		parts: [{ index: 1, from: 0, to: 1800, done: true }, { index: 2, from: 1800, to: 3600, done: true, savedTo: 3589 }],
	};
	await withFolder({ 's.parts.json': JSON.stringify(register) }, async (dir) => {
		const claim = (to) => claimPartsName({ dir, file: 's.mp4', signature: `twitch:42:720p60:0:${to}`, openEnd: true, grows: true });
		const covers = (to) => registerCovers(register, { provider: 'twitch', id: '42', from: 0, to, openEnd: true });
		for (const to of [3598, 3601, 3602, 3700]) {
			assert.equal((await claim(to)).grown, true, `${to}`);
			assert.equal(covers(to), false, `${to}`);
		}
		// Nothing new to go by, or what was saved is all there is.
		for (const to of [3600, 3590]) assert.notEqual((await claim(to)).grown, true, `${to}`);
		assert.equal(covers(3600), true);
	});
});

// --- a plan of an earlier version that went on past the end of a running stream ---

/** Parts of 60 s up to `to`, the first `done` of them saved; the last of those says it ends at `endsAt`. */
async function pastTheEnd({ to, done, endsAt = null, soFar = true, total = 150, count = Math.ceil(to / 60) }, run) {
	const dir = await mkdtemp(join(tmpdir(), 'any-dl-past-'));
	const { taggedMp4 } = await import('../scripts/tagged-mp4.mjs');
	const { formatStretch } = await import('../src/stretch.js');
	try {
		const parts = Array.from({ length: count }, (_, i) => ({ index: i + 1, from: i * 60, to: Math.min((i + 1) * 60, to), done: i < done }));
		const signature = `twitch:42:720p60:0:${to}`;
		const registry = { version: 1, signature, splitSeconds: 60, parts, ...(done === count && { complete: true }) };
		writeFileSync(join(dir, 's.parts.json'), JSON.stringify(registry));
		if (endsAt != null) {
			const from = parts[done - 1].from;
			const description = formatStretch({ from, to: endsAt, end: true, soFar, total });
			writeFileSync(join(dir, `s - part ${String(done).padStart(Math.max(2, String(count).length), '0')}.mp4`), taggedMp4({ description, durationSec: endsAt - from }));
		}
		const claim = (now) =>
			claimPartsName({
				dir,
				file: 's.mp4',
				signature: `twitch:42:720p60:0:${Math.min(now, to)}`,
				openEnd: to >= now,
				grows: true,
				pastEnd: to > now ? signature : null,
				length: now,
			});
		await run({ dir, claim });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const planOf = ({ registry }) => registry.parts.map((part) => `${part.from}-${part.to}${part.done ? '*' : ''}${part.savedTo ? `@${part.savedTo}` : ''}`).join(' ');

/** The claim, and the plan after an extension it still needs. */
const settled = async (claim, now, to = now) => {
	const claimed = await claim(now);
	const registry = claimed.grown ? extendPlan(claimed.registry, { signature: `twitch:42:720p60:0:${to}`, to }) : claimed.registry;
	return { ...claimed, registry };
};

test('a last part cut short is followed from where it ended', async () => {
	await pastTheEnd({ to: 400, done: 3, endsAt: 150 }, async ({ claim }) => {
		assert.equal(planOf(await settled(claim, 150)), '0-60* 60-120* 120-150*@150');
		const later = await settled(claim, 280);
		assert.equal(planOf(later), '0-60* 60-120* 120-180*@150 150-210 210-270 270-280');
	});
	// The listed length runs a little ahead of what there is.
	await pastTheEnd({ to: 400, done: 3, endsAt: 146 }, async ({ claim }) => assert.equal(planOf(await settled(claim, 150)), '0-60* 60-120* 120-150*@146'));
	// However little is missing.
	await pastTheEnd({ to: 180, done: 3, endsAt: 179, total: 179 }, async ({ claim }) => assert.equal(planOf(await settled(claim, 280, 180)), '0-60* 60-120* 120-180*@179 165-180'));

	const long = { version: 1, signature: 'twitch:42:720p60:0:9000', splitSeconds: 9000, parts: [{ index: 1, from: 0, to: 9000, done: true, savedTo: 5000, listed: 5003 }], complete: true };
	const checked = checkPlan('/nowhere', 's.mp4', long, { to: 9000, length: 9500 });
	assert.equal(checked.grown, true);
	assert.equal(planOf({ registry: extendPlan(checked.registry, { signature: long.signature, to: 9000 }) }), '0-9000*@5000 5000-9000');
	assert.equal(checkPlan('/nowhere', 's.mp4', long, { to: 9000, length: 5003 }).changed, false);

	// A stream that has stalled: the added part is fetched again, not followed by more.
	const added = { index: 2, from: 135, to: 150, done: true, savedTo: 140, listed: 151 };
	const stalled = { version: 1, signature: 'twitch:42:720p60:0:150', splitSeconds: 60, parts: [{ index: 1, from: 0, to: 150, done: true, savedTo: 140, listed: 149 }, added] };
	const next = checkPlan('/nowhere', 's.mp4', stalled, { to: 150, length: 152 });
	const plan = extendPlan(next.registry, { signature: stalled.signature, to: 150 });
	assert.equal(planOf({ registry: plan }), '0-150*@140 135-150');
	assert.equal(plan.parts[1].again, true);
});

test('every finished part has to reach the next, whoever wrote the register', async () => {
	const parts = [
		{ index: 1, from: 0, to: 60, done: true },
		{ index: 2, from: 60, to: 120, done: true, savedTo: 90, listed: 91 },
		{ index: 3, from: 120, to: 180, done: true, savedTo: 150, listed: 151 },
		{ index: 4, from: 150, to: 210, done: true },
	];
	const register = { version: 1, signature: 'twitch:42:720p60:0:210', openEnd: true, splitSeconds: 60, parts, complete: true };
	const checked = checkPlan('/nowhere', 's.mp4', register, { to: 210, openEnd: true });
	assert.equal(planOf(checked), '0-60* 60-120 120-180*@150 150-210*');
	assert.equal(checked.registry.complete, undefined);
	assert.equal(checked.grown, false);
	// It can be re-cut all the same; there is nothing left to cut.
	assert.equal(replanRemaining(checked.registry, { splitSeconds: 30 }).changed, false);
	// What was asked for lies before the hole.
	assert.equal(checkPlan('/nowhere', 's.mp4', register, { to: 80, length: 210 }).changed, false);
});

test('a plan by chapter that a running stream has outgrown is left alone', async () => {
	const parts = [{ index: 1, from: 0, to: 100, done: true, title: 'A' }, { index: 2, from: 100, to: 400, done: true, title: 'B', savedTo: 150, listed: 150 }];
	const register = { version: 1, signature: 'twitch:42:720p60:0:400:chapters', parts, complete: true };
	assert.equal(checkPlan('/nowhere', 's.mp4', register, { to: 280, doubtLast: true }), null);
	assert.equal(checkPlan('/nowhere', 's.mp4', register, { to: 150, doubtLast: true }).changed, false);
});

test('a split by chapter is carried on once the stream has grown', async () => {
	const done = (index, from, to, title, more) => ({ index, from, to, title, done: true, file: `s - part 0${index} - ${title}.mp4`, bytes: 1, ...more });
	const claim = async (parts, now, { length = now.at(-1).to, openEnd = true, had = parts.at(-1).to } = {}) => {
		const register = { version: 1, signature: `twitch:42:720p60:0:${had}:chapters`, ...(openEnd && { openEnd }), parts, complete: true };
		let claimed;
		await withFolder({ 's.parts.json': JSON.stringify(register) }, async (dir) => {
			const chapters = now.map((part, i) => ({ index: i + 1, ...part }));
			claimed = await claimPartsName({ dir, file: 's.mp4', signature: `twitch:42:720p60:0:${length}:chapters`, openEnd: true, grows: true, length, chapters });
		});
		return claimed;
	};
	const A = { from: 0, to: 100, title: 'A' };
	const saved = [done(1, 0, 100, 'A'), done(2, 100, 200, 'B', { savedTo: 197, listed: 200 })];

	// The last game went on: it is one file, so it is fetched again; the first stays.
	const on = await claim(saved, [A, { from: 100, to: 300, title: 'B' }, { from: 300, to: 400, title: 'C' }]);
	assert.equal(on.file, 's.mp4');
	assert.equal(planOf(on), '0-100* 100-300 300-400');
	assert.equal(on.registry.parts[1].again, true);
	assert.equal(on.registry.parts[1].file, undefined);
	assert.equal(on.registry.signature, 'twitch:42:720p60:0:400:chapters');
	assert.equal(on.registry.complete, undefined);
	assert.ok(on.changed && on.longer);

	// It was over where it was saved: only the new one is missing.
	assert.equal(planOf(await claim([saved[0], done(2, 100, 200, 'B')], [A, { from: 100, to: 200, title: 'B' }, { from: 200, to: 400, title: 'C' }])), '0-100* 100-200* 200-400');
	// The next had been going for seconds, and belonged to it.
	assert.equal(planOf(await claim([done(1, 0, 105, 'A')], [A, { from: 100, to: 400, title: 'B' }])), '0-100* 100-400');

	// Other games than those it was planned by, or an end that was asked for.
	for (const [now, options] of [
		[[A, { from: 100, to: 400, title: 'X' }]],
		[[{ ...A, to: 50 }, { from: 50, to: 400, title: 'B' }]],
		[[{ from: 0, to: 400, title: 'A' }]],
		[[A, { from: 100, to: 400, title: 'B' }], { openEnd: false }],
	]) {
		const other = await claim(saved, now, options);
		assert.equal(other.file, 's (2).mp4');
		assert.equal(other.registry, null);
	}
});

test('chapters kept with --chapter need not touch, finished or not', async () => {
	const parts = [{ index: 1, from: 0, to: 100, done: true, title: 'A' }, { index: 2, from: 200, to: 280, done: true, title: 'A' }];
	await withFolder({}, async (dir) => {
		for (const [i, part] of parts.entries()) {
			await writeFile(join(dir, `s - part 0${i + 1} - A.mp4`), taggedMp4({ durationSec: part.to - part.from, description: formatStretch({ from: part.from, to: part.to, total: 280 }) }));
		}
		for (const more of [[], [{ index: 3, from: 300, to: 400, done: false, title: 'A' }]]) {
			const register = { version: 1, signature: 'twitch:42:720p60:0:400:chapters=a', parts: [...parts, ...more] };
			const checked = checkPlan(dir, 's.mp4', register, { to: 400 });
			assert.equal(checked?.changed, false);
			assert.equal(checked.registry, register);
		}
	});
});

test('a plan by chapter past the end is put right while the chapters are the same', () => {
	const parts = [{ index: 1, from: 0, to: 100, done: true, title: 'A' }, { index: 2, from: 100, to: 400, done: true, title: 'B' }];
	const register = { version: 1, signature: 'twitch:42:720p60:0:400:chapters', parts, complete: true };
	const now = [{ from: 0, to: 100, title: 'A' }, { from: 100, to: 280, title: 'B' }];
	const check = (chapters) => checkPlan('/nowhere', 's.mp4', register, { to: 280, openEnd: true, doubtLast: true, chapters });
	assert.equal(planOf(check(now)), '0-100* 100-400');
	assert.equal(check([now[0], { ...now[1], to: 200 }, { from: 200, to: 280, title: 'C' }]), null);
	assert.equal(check([now[0], { ...now[1], title: 'C' }]), null);
});

test('only the short copy of a part, from the same link, is written over', async () => {
	await withFolder({}, async (dir) => {
		const registry = { parts: [{ index: 1, from: 0, to: 60, done: false, again: true }] };
		const write = (to, comment) => writeFile(join(dir, 's - part 01.mp4'), taggedMp4({ durationSec: to, comment, description: formatStretch({ from: 0, to, total: 200 }) }));
		const short = (part = registry.parts[0]) => isShortCopy(dir, 's.mp4', registry, part, 'https://x/1');
		await write(30, 'https://x/1');
		assert.equal(short(), true);
		assert.equal(short({ ...registry.parts[0], again: undefined }), false);
		await write(60, 'https://x/1');
		assert.equal(short(), false);
		await write(30, 'https://x/2');
		assert.equal(short(), false);
	});
});

test('a register that makes no sense does not stop a batch', async () => {
	const { savedInParts } = await import('../src/batch.js');
	const good = { index: 1, from: 0, to: 60, done: true };
	for (const parts of [undefined, [], [null], [{ ...good, file: 5 }]]) {
		await withFolder({ 's.parts.json': JSON.stringify({ version: 1, signature: 'twitch:42:720p60:0:60', complete: true, parts }) }, async (dir) => {
			assert.equal(savedInParts(join(dir, 's.mp4'), { provider: 'twitch', id: '42', from: 0, to: 60, length: 60 }), null);
		});
	}
});

test('a complete register with a short last part is neither believed nor skipped by a batch', async () => {
	await pastTheEnd({ to: 180, done: 3, endsAt: 150 }, async ({ dir, claim }) => {
		const { savedInParts } = await import('../src/batch.js');
		assert.equal(planOf(await settled(claim, 170)), '0-60* 60-120* 120-170*@150 150-170');
		const claimed = await settled(claim, 280, 180);
		assert.equal(planOf(claimed), '0-60* 60-120* 120-180*@150 150-180');
		assert.equal(claimed.registry.complete, undefined);
		const wanted = { provider: 'twitch', id: '42', from: 0, to: 180, openEnd: false };
		assert.equal(savedInParts(join(dir, 's.mp4'), { ...wanted, length: 280 }), null);
		assert.equal(savedInParts(join(dir, 's.mp4'), { ...wanted, to: 140, length: 280 }), join(dir, 's.mp4'));
	});
	// Saved when the video was over, or long enough: nothing to add.
	await pastTheEnd({ to: 180, done: 3, endsAt: 180, total: 200 }, async ({ claim }) => assert.ok(!(await claim(280)).changed));
});

test('a part of such a plan that was moved away is fetched once more rather than believed', async () => {
	await pastTheEnd({ to: 400, done: 3 }, async ({ claim }) => {
		const claimed = await claim(280);
		assert.equal(planOf(claimed), '0-60* 60-120* 120-180 180-240 240-280');
		assert.equal(claimed.registry.complete, undefined);
	});
});

test('cutting such a plan keeps the width of its numbers', async () => {
	await pastTheEnd({ to: 6600, done: 2, endsAt: 120, soFar: false, total: 280 }, async ({ claim }) => {
		const { registry } = await claim(280);
		assert.equal(registryPartFilename('s.mp4', registry, registry.parts[2]), 's - part 003.mp4');
	});
});

test('an end asked for a second past the listed one is carried on to once the stream gets there', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'any-dl-past-'));
	try {
		const parts = [{ index: 1, from: 0, to: 149, done: true }];
		writeFileSync(join(dir, 's.parts.json'), JSON.stringify({ version: 1, signature: 'twitch:42:720p60:0:149', openEnd: true, splitSeconds: 600, parts, complete: true }));
		const claimed = await claimPartsName({ dir, file: 's.mp4', signature: 'twitch:42:720p60:0:150', grows: true, length: 200 });
		assert.equal(claimed.file, 's.mp4');
		assert.equal(claimed.grown, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
