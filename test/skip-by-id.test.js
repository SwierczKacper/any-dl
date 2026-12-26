import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	copyByName,
	createIdIndex,
	findPartSet,
	holdsWholeItem,
	isPartTitle,
	keyFromUrl,
	mediaKey,
	scanForIds,
	summarizeBatch,
} from '../src/batch.js';
import { downloadMedia } from '../src/cli.js';
import { parseMvhd, readMp4Tags } from '../src/mp4tags.js';
import { planParts } from '../src/parts.js';
import { PROVIDERS } from '../src/providers/index.js';
import * as twitch from '../src/providers/twitch.js';

// Made by ffmpeg exactly as the tool tags its files:
//   -metadata title=... artist=somechannel date=2026-12-24
//   comment=https://www.twitch.tv/videos/2345678901
// once plain (moov after mdat) and once with -movflags +faststart.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fixtures', 'mp4');
const fixture = (name) => join(FIXTURES, name);
const SOURCE = 'https://www.twitch.tv/videos/2345678901';

function tempDir() {
	return mkdtempSync(join(tmpdir(), 'any-dl-skipid-'));
}

// --- the box reader ------------------------------------------------------------

test('readMp4Tags reads the tags ffmpeg wrote, with moov at the end or at the front', () => {
	for (const name of ['moov-at-end.mp4', 'faststart.mp4']) {
		const tags = readMp4Tags(fixture(name));
		assert.equal(tags.title, 'Zażółć fixture', name);
		assert.equal(tags.artist, 'somechannel', name);
		assert.equal(tags.date, '2026-12-24', name);
		assert.equal(tags.comment, SOURCE, name);
		assert.equal(tags.durationSec, 2, name);
	}
});

test('readMp4Tags gives null tags for an untagged MP4 and null for anything that is not one', () => {
	const untagged = readMp4Tags(fixture('untagged.mp4'));
	assert.equal(untagged.comment, null);
	assert.equal(untagged.title, null);
	assert.ok(untagged.durationSec > 0);

	const dir = tempDir();
	try {
		writeFileSync(join(dir, 'text.mp4'), 'not a video at all, just some text in a file');
		writeFileSync(join(dir, 'empty.mp4'), '');
		assert.equal(readMp4Tags(join(dir, 'text.mp4')), null);
		assert.equal(readMp4Tags(join(dir, 'empty.mp4')), null);
		assert.equal(readMp4Tags(join(dir, 'missing.mp4')), null);
		// A file cut off before its moov, as one still being written is.
		const whole = readFileSync(fixture('moov-at-end.mp4'));
		writeFileSync(join(dir, 'cut.mp4'), whole.subarray(0, whole.length - 100));
		assert.equal(readMp4Tags(join(dir, 'cut.mp4')), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** The fixture's moov behind an mdat of `mdatBytes`, its header 32- or 64-bit. */
function withBigMdat(path, mdatBytes, large) {
	const whole = readFileSync(fixture('moov-at-end.mp4'));
	const ftyp = whole.subarray(0, 32);
	const moov = whole.subarray(828);
	assert.equal(moov.toString('latin1', 4, 8), 'moov');
	const header = Buffer.alloc(large ? 16 : 8);
	if (large) {
		header.writeUInt32BE(1, 0);
		header.write('mdat', 4, 'latin1');
		header.writeBigUInt64BE(BigInt(16 + mdatBytes), 8);
	} else {
		header.writeUInt32BE(8 + mdatBytes, 0);
		header.write('mdat', 4, 'latin1');
	}
	writeFileSync(path, Buffer.concat([ftyp, header, Buffer.alloc(mdatBytes), moov]));
}

test('readMp4Tags steps over the media data instead of reading it', () => {
	const dir = tempDir();
	try {
		for (const large of [false, true]) {
			const path = join(dir, `big-${large}.mp4`);
			withBigMdat(path, 4 * 1024 * 1024, large);
			const tags = readMp4Tags(path);
			assert.equal(tags.comment, SOURCE);
			// Headers plus mvhd and udta: well under a kilobyte of a 4 MB file.
			assert.ok(tags.bytesRead < 1024, `read ${tags.bytesRead} bytes`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('parseMvhd reads version 0 and version 1 headers', () => {
	const v0 = Buffer.alloc(20);
	v0.writeUInt32BE(1000, 12);
	v0.writeUInt32BE(90500, 16);
	assert.equal(parseMvhd(v0), 90.5);

	const v1 = Buffer.alloc(32);
	v1[0] = 1;
	v1.writeUInt32BE(90000, 20);
	v1.writeBigUInt64BE(90000n * 36000n, 24);
	assert.equal(parseMvhd(v1), 36000);

	assert.equal(parseMvhd(Buffer.alloc(4)), null);
	assert.equal(parseMvhd(Buffer.alloc(20)), null); // timescale 0
});

// --- keys -------------------------------------------------------------------------

test('keyFromUrl reads the same key from every form of a link that mediaKey builds', () => {
	const kick = PROVIDERS.find((p) => p.key === 'kick');
	const vod = { kind: 'vod', id: '2345678901', channel: 'somechannel' };
	const clip = { kind: 'clip', id: 'FunnySlug-abc_123', channel: 'somechannel' };
	assert.equal(keyFromUrl(twitch.webUrl(vod), PROVIDERS), mediaKey(twitch, vod));
	assert.equal(keyFromUrl(twitch.webUrl(clip), PROVIDERS), mediaKey(twitch, clip));
	assert.equal(keyFromUrl('https://clips.twitch.tv/FunnySlug-abc_123', PROVIDERS), mediaKey(twitch, clip));

	const kvod = { kind: 'vod', id: '019fdd44-f600-7184-bf35-ff795a9b372c', channel: 'x' };
	const kclip = { kind: 'clip', id: 'clip_01KABC', channel: 'x' };
	assert.equal(keyFromUrl(kick.webUrl(kvod), PROVIDERS), 'kick:vod:019fdd44-f600-7184-bf35-ff795a9b372c');
	assert.equal(keyFromUrl(kick.webUrl(kclip), PROVIDERS), mediaKey(kick, kclip));

	// A --live recording is tagged with the channel: nothing to match by.
	assert.equal(keyFromUrl('https://www.twitch.tv/somechannel', PROVIDERS), null);
	assert.equal(keyFromUrl('not a link', PROVIDERS), null);
	assert.equal(keyFromUrl('https://example.com/videos/1', PROVIDERS), null);
	assert.equal(mediaKey(twitch, { kind: 'live', id: '1' }), null);
});

test('isPartTitle tells a --split part from a whole download', () => {
	assert.equal(isPartTitle('Stream (part 2/5)'), true);
	assert.equal(isPartTitle('Stream (part 2/5: Just Chatting)'), true);
	// Game names carry brackets of their own; the part is still a part, or a
	// chapter filling most of the VOD would be taken for the whole of it.
	assert.equal(isPartTitle('Stream (part 2/3: Resident Evil 4 (2005))'), true);
	assert.equal(isPartTitle('Stream (part 1/2: Half-Life 2 (Episode One) Remastered)'), true);
	assert.equal(isPartTitle('Stream (part two)'), false);
	assert.equal(isPartTitle('Stream'), false);
	assert.equal(isPartTitle(null), false);
});

test('holdsWholeItem lets listings round, and refuses a range or a short remux', () => {
	assert.equal(holdsWholeItem(3600, 3600), true);
	assert.equal(holdsWholeItem(3595, 3600), true);
	assert.equal(holdsWholeItem(3530, 3600), true); // 2% of an hour
	assert.equal(holdsWholeItem(1800, 3600), false); // --from/--to, or cut short
	assert.equal(holdsWholeItem(191, 200), true); // 10 s from 200 s up, as ever
	assert.equal(holdsWholeItem(189, 200), false);
	assert.equal(holdsWholeItem(50, 46), true); // a Kick clip, longer than listed
	assert.equal(holdsWholeItem(58, 60), true);
	assert.equal(holdsWholeItem(25, 30), false); // a cut of a clip
	assert.equal(holdsWholeItem(5, 10), false);
	assert.equal(holdsWholeItem(4.2, 5), true); // a second, however short the clip
	assert.equal(holdsWholeItem(3, 5), false);
	assert.equal(holdsWholeItem(null, 3600), false);
	assert.equal(holdsWholeItem(100, null), true); // nothing to compare with
});

// --- scanning ------------------------------------------------------------------

test('scanForIds finds tagged files, one level down, and leaves out parts and untagged ones', () => {
	const dir = tempDir();
	try {
		mkdirSync(join(dir, 'somechannel'));
		mkdirSync(join(dir, 'somechannel', 'deeper'));
		mkdirSync(join(dir, '.hidden'));
		copyFileSync(fixture('faststart.mp4'), join(dir, 'renamed by hand.mp4'));
		copyFileSync(fixture('moov-at-end.mp4'), join(dir, 'somechannel', 'moved.MP4'));
		copyFileSync(fixture('faststart.mp4'), join(dir, 'somechannel', 'deeper', 'too deep.mp4'));
		copyFileSync(fixture('faststart.mp4'), join(dir, '.hidden', 'hidden.mp4'));
		copyFileSync(fixture('untagged.mp4'), join(dir, 'old version.mp4'));
		writeFileSync(join(dir, 'notes.txt'), 'x');

		const { found, stats } = scanForIds(dir, { depth: 1, providers: PROVIDERS });
		const paths = found.get('twitch:vod:2345678901').map((entry) => entry.path).sort();
		assert.deepEqual(paths, [join(dir, 'renamed by hand.mp4'), join(dir, 'somechannel', 'moved.MP4')].sort());
		assert.equal(stats.files, 3);
		assert.equal(stats.tagged, 2);

		// Parts carry the same link, but one part is not the item.
		const parts = scanForIds(dir, {
			providers: PROVIDERS,
			readTags: () => ({ title: 'Stream (part 1/3)', comment: SOURCE, durationSec: 2 }),
		});
		assert.equal(parts.found.size, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('createIdIndex scans a folder once per run however many items ask', () => {
	let reads = 0;
	let listings = 0;
	const file = { name: 'a.mp4', isDirectory: () => false, isFile: () => true };
	const index = createIdIndex({
		providers: PROVIDERS,
		listDir: () => {
			listings++;
			return [file];
		},
		readTags: () => {
			reads++;
			return { title: 't', comment: SOURCE, durationSec: 3600 };
		},
	});
	assert.equal(index.find('/out', 1, 'twitch:vod:2345678901', { itemSec: 3600 }), join('/out', 'a.mp4'));
	assert.equal(index.find('/out', 1, 'twitch:vod:1', { itemSec: 3600 }), null);
	assert.equal(index.find('/out', 1, 'twitch:vod:2345678901', { itemSec: 7200 }), null); // a cut, not the VOD
	assert.equal(index.find('/out', 1, null, { itemSec: 3600 }), null);
	assert.equal(listings, 1);
	assert.equal(reads, 1);
});

// --- the decision, end to end -------------------------------------------------------

function quietly(fn) {
	return async () => {
		const original = process.stderr.write;
		process.stderr.write = () => true;
		try {
			await fn();
		} finally {
			process.stderr.write = original;
		}
	};
}

// The real Twitch provider, except that being asked for a stream fails: a
// skip has to be decided from what is on disk alone.
const offline = {
	...twitch,
	resolvePlayable: async () => {
		throw new Error('looked up');
	},
};

const vod = {
	kind: 'vod',
	id: '2345678901',
	channel: 'somechannel',
	title: 'A title edited on the site since',
	startTime: '2026-12-24T10:00:00Z',
	durationSec: 2,
};

test(
	'a batch skips a renamed file by the link in its tags, and says so',
	quietly(async () => {
		const dir = tempDir();
		try {
			copyFileSync(fixture('moov-at-end.mp4'), join(dir, 'whatever I called it.mp4'));
			const options = { dir, yes: true, progress: 'none', split: null };
			const batch = { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }) };

			const result = await downloadMedia(vod, offline, options, { from: null, to: null, batch });
			assert.equal(result.status, 'skipped');
			assert.equal(result.skippedBy, 'id');
			assert.equal(result.file, join(dir, 'whatever I called it.mp4'));

			// Another VOD is not taken for it.
			await assert.rejects(
				downloadMedia({ ...vod, id: '999' }, offline, options, { from: null, to: null, batch }),
				/looked up/
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test(
	'a batch with --channel-dir finds a file left flat in the output directory',
	quietly(async () => {
		const dir = tempDir();
		try {
			copyFileSync(fixture('faststart.mp4'), join(dir, 'flat.mp4'));
			const options = { dir, channelDir: true, yes: true, progress: 'none', split: null };
			const batch = { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }) };
			const result = await downloadMedia(vod, offline, options, { from: null, to: null, batch });
			assert.equal(result.skippedBy, 'id');
			assert.equal(result.file, join(dir, 'flat.mp4'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test(
	'a file found by name is still reported as found by name, and without an index nothing is matched by id',
	quietly(async () => {
		const dir = tempDir();
		try {
			copyFileSync(fixture('untagged.mp4'), join(dir, 'somechannel - 2026-12-24 - A title edited on the site since.mp4'));
			copyFileSync(fixture('faststart.mp4'), join(dir, 'other.mp4'));
			const options = { dir, yes: true, progress: 'none', split: null };
			const withIndex = { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }) };
			const byName = await downloadMedia(vod, offline, options, { from: null, to: null, batch: withIndex });
			assert.equal(byName.skippedBy, 'name');

			// --from/--to, a chapter, {quality} or --split: the run passes no index.
			rmSync(join(dir, 'somechannel - 2026-12-24 - A title edited on the site since.mp4'));
			const noIndex = { index: 1, shouldStop: () => false, idIndex: null };
			await assert.rejects(downloadMedia(vod, offline, options, { from: null, to: null, batch: noIndex }), /looked up/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

// Two VODs of one channel on one day with the same title share the default
// name; the file saved for the first must not count as the second.
const SHARED_NAME = 'somechannel - 2026-12-24 - A title edited on the site since';

test(
	'a batch does not skip a different VOD that only shares the name of a tagged file',
	quietly(async () => {
		const dir = tempDir();
		try {
			copyFileSync(fixture('faststart.mp4'), join(dir, `${SHARED_NAME}.mp4`));
			const options = { dir, yes: true, progress: 'none', split: null };
			const batch = { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }) };

			const same = await downloadMedia(vod, offline, options, { from: null, to: null, batch });
			assert.equal(same.status, 'skipped');
			assert.equal(same.skippedBy, 'name');

			// Not skipped: it goes on to be looked up, and would be saved as "... [999].mp4".
			await assert.rejects(downloadMedia({ ...vod, id: '999' }, offline, options, { from: null, to: null, batch }), /looked up/);

			// Once saved under its own name, a re-run finds it there.
			copyFileSync(fixture('untagged.mp4'), join(dir, `${SHARED_NAME} [999].mp4`));
			const second = await downloadMedia({ ...vod, id: '999' }, offline, options, { from: null, to: null, batch });
			assert.equal(second.status, 'skipped');
			assert.equal(second.file, join(dir, `${SHARED_NAME} [999].mp4`));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test(
	'a --split batch does not skip a different VOD whose name has a finished register',
	quietly(async () => {
		const dir = tempDir();
		try {
			// A register from before the item was recorded: its signature says whose it is.
			writeFileSync(
				join(dir, `${SHARED_NAME}.parts.json`),
				JSON.stringify({
					version: 1,
					signature: 'twitch:2345678901:1080p60:0:2',
					complete: true,
					parts: [{ index: 1, from: 0, to: 2, done: true }],
				})
			);
			const options = { dir, yes: true, progress: 'none', split: '1h' };
			const batch = { index: 1, shouldStop: () => false, idIndex: null };

			const same = await downloadMedia(vod, offline, options, { from: null, to: null, batch });
			assert.equal(same.status, 'skipped');
			await assert.rejects(downloadMedia({ ...vod, id: '999' }, offline, options, { from: null, to: null, batch }), /looked up/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test('summarizeBatch says how many were found by id only once any were', () => {
	assert.deepEqual(summarizeBatch([{ label: 'a', status: 'skipped', skippedBy: 'name' }]).lines, [
		'Done: 0 saved, 1 already present, 0 failed (of 1).',
	]);
	const summary = summarizeBatch([
		{ label: 'a', status: 'skipped', skippedBy: 'name' },
		{ label: 'b', status: 'skipped', skippedBy: 'id' },
		{ label: 'c', status: 'skipped', skippedBy: 'id' },
		{ label: 'd', status: 'saved' },
	]);
	assert.deepEqual(summary.lines, ['Done: 1 saved, 3 already present (1 by name, 2 by id), 0 failed (of 4).']);
	assert.equal(summary.skippedById, 2);
});

// The title is read out of any MP4 in the folder, up to a megabyte of tags.
test('isPartTitle answers a crafted megabyte title at once', () => {
	const started = Date.now();
	assert.equal(isPartTitle('(part 1/2:'.repeat(100_000)), false);
	assert.equal(isPartTitle(`${'(part 1/2:'.repeat(100_000)})`), true);
	assert.equal(isPartTitle(`(part 1/2)${' '.repeat(1_000_000)}`), true);
	assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
	// A line break between the part and the bracket is not one title line.
	assert.equal(isPartTitle('Stream (part 1/2: a\nb)'), false);
	assert.equal(isPartTitle('Stream (part 1/2: a)\n'), true);
	assert.equal(isPartTitle('a\nStream (part 1/2)'), true);
});

// --- a cut under the whole item's own name --------------------------------------

test('copyByName tells a cut from the whole, and trusts files that say nothing', () => {
	const files = {
		'/v/cut.mp4': { title: 't', comment: SOURCE, durationSec: 60 },
		'/v/whole.mp4': { title: 't', comment: SOURCE, durationSec: 3599 },
		'/v/old.mp4': { title: null, comment: null, durationSec: 60 },
		'/v/broken.mp4': null,
		'/v/twice.mp4': { title: 't', comment: SOURCE, durationSec: 60 },
		'/v/twice (2).mp4': { title: 'x', comment: 'https://www.twitch.tv/videos/1', durationSec: 3600 },
		'/v/twice (3).mp4': { title: 't', comment: SOURCE, durationSec: 3600 },
		'/v/short.mp4': { title: 't', comment: SOURCE, durationSec: 60 },
		'/v/short (2).mp4': { title: 't', comment: SOURCE, durationSec: 3000 },
	};
	const at = (name, sec = 3600, key = 'twitch:vod:2345678901') =>
		copyByName(`/v/${name}.mp4`, key, { itemSec: sec }, { providers: PROVIDERS, readTags: (path) => files[path] ?? null, exists: (path) => path in files });

	assert.equal(at('cut'), null);
	assert.equal(at('whole'), '/v/whole.mp4');
	assert.equal(at('old'), '/v/old.mp4');
	assert.equal(at('broken'), '/v/broken.mp4');
	assert.equal(at('cut', null), '/v/cut.mp4', 'nothing to compare the length with');
	assert.equal(at('cut', 3600, null), '/v/cut.mp4', 'no id to compare the link with');
	assert.equal(at('twice'), '/v/twice (3).mp4', 'another video in between is stepped over');
	assert.equal(at('short'), '/v/short (2).mp4', 'fetched once more, not on every run');
});

test(
	'a batch downloads the whole VOD when its name holds only a cut, and skips it from then on',
	quietly(async () => {
		const dir = tempDir();
		try {
			// The fixture is two seconds long; this VOD is an hour.
			const long = { ...vod, durationSec: 3600 };
			copyFileSync(fixture('faststart.mp4'), join(dir, `${SHARED_NAME}.mp4`));
			const options = { dir, yes: true, progress: 'none', split: null };
			const batch = { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }) };
			await assert.rejects(downloadMedia(long, offline, options, { from: null, to: null, batch }), /looked up/);

			// A run with a range of its own asks for no whole, and goes by the name.
			const ranged = await downloadMedia(long, offline, options, { from: 0, to: 2, batch: { ...batch, idIndex: null } });
			assert.equal(ranged.status, 'skipped');

			copyFileSync(fixture('faststart.mp4'), join(dir, `${SHARED_NAME} (2).mp4`));
			const again = await downloadMedia(long, offline, options, { from: null, to: null, batch });
			assert.equal(again.status, 'skipped');
			assert.equal(again.file, join(dir, `${SHARED_NAME} (2).mp4`));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

// --- --split parts whose register is gone ------------------------------------------

/** Parts as a scan returns them: lengths in order, saved one after another. */
function partsOf(lengths, { dir = '/v', stem = 's', total = lengths.length, chapters = [], from = 1, at = 1000 } = {}) {
	return lengths.map((durationSec, i) => {
		const number = String(from + i).padStart(2, '0');
		const chapter = chapters[i] ? `: ${chapters[i]}` : '';
		return {
			path: join(dir, `${stem} - part ${number}.mp4`),
			title: `Stream (part ${from + i}/${total}${chapter})`,
			durationSec,
			mtimeMs: at + i,
		};
	});
}

const HOUR = 3600;
// Three and a half hours: what --split 1h makes of it is 1h, 1h, 1h, 30m.
const LONG = 3.5 * HOUR;
const hourly = planParts({ from: 0, to: LONG, splitSeconds: HOUR });
const wholeSet = [HOUR + 0.03, HOUR, HOUR + 0.21, HOUR / 2 - 0.9];
const noRegister = { exists: () => false };
const setIn = (parts, plan = hourly, durationSec = LONG, deps = noRegister) => findPartSet(parts, { plan, durationSec, ...deps });

test('findPartSet takes a complete set cut the way this run would cut it', () => {
	const set = setIn(partsOf(wholeSet));
	assert.equal(set.files.length, 4);
	assert.equal(set.base, join('/v', 's.mp4'), 'the name the parts are numbered from');

	const renamed = partsOf(wholeSet).map((part, i) => ({ ...part, path: join('/v', `gta ${i}.mp4`) }));
	assert.equal(setIn(renamed).base, join('/v', 'gta 0.mp4'));

	// The order a folder is listed in does not matter.
	assert.ok(setIn(partsOf(wholeSet).reverse()));
});

test('findPartSet refuses anything that may not be the whole item', () => {
	const whole = partsOf(wholeSet);
	const cases = {
		'nothing there': [],
		'a part missing in the middle': [whole[0], whole[1], whole[3]],
		'the last part missing': whole.slice(0, 3),
		'a part cut short': partsOf([HOUR, HOUR - 20, HOUR, HOUR / 2]),
		'the last part cut short': partsOf([HOUR, HOUR, HOUR, HOUR / 2 - 20]),
		'a part of unknown length': partsOf([HOUR, null, HOUR, HOUR / 2]),
		'another --split value': partsOf([2 * HOUR, 1.5 * HOUR]),
		'a range starting later': partsOf([HOUR, HOUR, HOUR, 0.4 * HOUR]),
		'a range of whole parts': partsOf([HOUR, HOUR, HOUR]),
		'a chapter split': partsOf(wholeSet, { chapters: ['A', 'B', 'C', 'D'] }),
		'a re-cut plan, numbered against two totals': [...partsOf([HOUR, HOUR], { total: 4 }), ...partsOf([HOUR, HOUR / 2], { from: 3, total: 5 })],
		'the same part twice': [...whole, { ...whole[1], path: join('/v', 'copy.mp4') }],
		'parts in different folders': [...whole.slice(0, 2), ...partsOf(wholeSet, { dir: '/w' }).slice(2)],
		'a longer video by now': partsOf([HOUR, HOUR, HOUR, HOUR / 4]),
	};
	for (const [name, parts] of Object.entries(cases)) {
		assert.equal(setIn(parts), null, name);
		// --split auto has no cut of its own, so only the other --split passes there.
		if (name !== 'another --split value') assert.equal(setIn(parts, null), null, `${name}, --split auto`);
	}
	assert.equal(setIn(whole, hourly, null), null, 'an item of unknown length');
});

test('findPartSet refuses the last part of one plan beside the first ones of another', () => {
	// The same lengths, cut from a later offset, over a set that was complete:
	// only the time they were saved tells.
	const mixed = partsOf(wholeSet, { at: 5000 });
	mixed[3].mtimeMs = 1000;
	assert.equal(setIn(mixed), null);
	assert.equal(setIn(mixed, null), null);
	// Copied with one time for all of them, there is nothing against it.
	assert.ok(setIn(partsOf(wholeSet).map((part) => ({ ...part, mtimeMs: 1000 }))));
});

test('findPartSet leaves an unfinished register beside the parts in charge', () => {
	const register = join('/v', 's.parts.json');
	const deps = (complete) => ({ exists: (path) => path === register, readRegister: () => ({ complete }) });
	assert.equal(setIn(partsOf(wholeSet), hourly, LONG, deps(false)), null);
	assert.ok(setIn(partsOf(wholeSet), hourly, LONG, deps(true)));
});

test('findPartSet finds a set beside leftovers of another plan, or in another folder', () => {
	const leftovers = partsOf([1500, 1500], { from: 7, total: 9, stem: 'old' });
	assert.ok(setIn([...leftovers, ...partsOf(wholeSet)]));
	assert.ok(setIn([...partsOf(wholeSet.slice(0, 2), { total: 4, dir: '/w' }), ...partsOf(wholeSet)]));
});

test('findPartSet with --split auto takes any cut by time of the whole item', () => {
	const auto = (lengths, options) => setIn(partsOf(lengths, options), null);
	assert.ok(auto(wholeSet));
	assert.ok(auto([2 * HOUR, 1.5 * HOUR]));
	assert.ok(auto([LONG]));
	assert.equal(auto([LONG - 60]), null, 'one part, a minute short');
	assert.equal(auto([HOUR, HOUR, HOUR, HOUR / 2 - 60]), null);
	// A minute short of the whole with every part a little over must not add up.
	assert.equal(auto([...Array(20).fill(600.4), 540]), null);
	// A remainder under a tenth of a part is folded into the last one.
	assert.ok(auto([6100, 6500]));
	assert.equal(auto([5000, 7600]), null, 'no --split cuts like this');
	assert.equal(auto([null, HOUR]), null);
});

test('findPartSet matches a chapter split by the titles and lengths of the chapters', () => {
	const plan = [
		{ index: 1, from: 0, to: 340, title: 'SAROS' },
		{ index: 2, from: 340, to: 510, title: 'Resident Evil 4 (2005)' },
	];
	const chapters = plan.map((part) => part.title);
	assert.ok(setIn(partsOf([340.1, 170.1], { chapters }), plan, 510));
	assert.equal(setIn(partsOf([340.1, 170.1], { chapters: ['SAROS', 'Exodus'] }), plan, 510), null, 'other chapters');
	assert.equal(setIn(partsOf([340.1, 170.1]), plan, 510), null, 'cut by time');
	assert.equal(setIn(partsOf([340.1, 90], { chapters }), plan, 510), null, 'cut short');
	// One game kept with --chapter is numbered 1/1.
	assert.equal(setIn(partsOf([340.1], { chapters: ['SAROS'] }), plan, 510), null);
});

/** The two-second fixture, retitled as part n of m. */
function partFixture(path, n, m, seconds) {
	const bytes = readFileSync(fixture('faststart.mp4'));
	const title = Buffer.from('Zażółć fixture');
	const retitled = Buffer.from(`Stream (part ${n}/${m})`.padStart(title.length));
	assert.equal(retitled.length, title.length);
	retitled.copy(bytes, bytes.indexOf(title));
	writeFileSync(path, bytes);
	utimesSync(path, seconds, seconds);
}

test(
	'a --split batch skips a complete set of parts without its register, and nothing less',
	quietly(async () => {
		const dir = tempDir();
		try {
			const item = { ...vod, durationSec: 6 };
			const name = (n) => join(dir, `${SHARED_NAME} - part 0${n}.mp4`);
			for (const n of [1, 2, 3]) partFixture(name(n), n, 3, 1000 + n);
			const attempt = (split, media = item, extra = {}) =>
				downloadMedia(media, offline, { dir, yes: true, progress: 'none', split, ...extra }, {
					from: null,
					to: null,
					batch: { index: 1, shouldStop: () => false, idIndex: null, partIndex: createIdIndex({ providers: PROVIDERS }) },
				});

			// Decided from the listing entry: nothing is looked up.
			for (const split of ['2s', 'auto']) {
				const result = await attempt(split);
				assert.equal(result.status, 'skipped', split);
				assert.equal(result.skippedBy, 'id');
				assert.equal(result.file, join(dir, `${SHARED_NAME}.mp4`));
			}

			// Not settled yet, another cut, another item, a longer one: looked up.
			for (const split of ['3s', 'chapters', '1GB']) await assert.rejects(attempt(split), /looked up/, split);
			await assert.rejects(attempt('2s', { ...item, id: '999' }), /looked up/);
			await assert.rejects(attempt('2s', { ...item, durationSec: 60 }), /looked up/);

			// An unfinished register is resumed, not second-guessed.
			const register = join(dir, `${SHARED_NAME}.parts.json`);
			writeFileSync(register, JSON.stringify({ version: 1, item: 'twitch:vod:2345678901', parts: [] }));
			await assert.rejects(attempt('2s'), /looked up/);
			rmSync(register);

			// Without --split the parts are not the one file asked for.
			await assert.rejects(
				downloadMedia(item, offline, { dir, yes: true, progress: 'none', split: null }, {
					from: null,
					to: null,
					batch: { index: 1, shouldStop: () => false, idIndex: createIdIndex({ providers: PROVIDERS }), partIndex: null },
				}),
				/looked up/
			);

			rmSync(name(2));
			await assert.rejects(attempt('2s'), /looked up/);
			await assert.rejects(attempt('auto'), /looked up/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test(
	'a --split batch by size recognises parts once the item is looked up',
	quietly(async () => {
		const dir = tempDir();
		const playlist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000,RESOLUTION=284x160\nlow.m3u8\n';
		const realFetch = globalThis.fetch;
		globalThis.fetch = async () => new Response(playlist);
		try {
			const media = { ...vod, durationSec: 6, views: 0, masterUrl: 'https://example.com/master.m3u8' };
			const provider = { ...offline, resolvePlayable: async (chosen) => chosen };
			for (const n of [1, 2, 3]) partFixture(join(dir, `anything ${n}.mp4`), n, 3, 1000 + n);
			const batch = { index: 1, shouldStop: () => true, idIndex: null, partIndex: createIdIndex({ providers: PROVIDERS }) };
			const attempt = (split) =>
				downloadMedia(media, provider, { dir, yes: true, progress: 'none', split, quality: 'best' }, { from: null, to: null, batch });

			// 8000 bit/s is 1000 bytes a second: 0.002 MB is 2 s, 0.003 MB is 3 s.
			assert.equal((await attempt('0.002MB')).status, 'skipped');
			// shouldStop ends the run just before the download it would have made.
			assert.equal((await attempt('0.003MB')).status, 'stopped');
		} finally {
			globalThis.fetch = realFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test(
	'a --split batch does not take a cut under the default name for the whole VOD',
	quietly(async () => {
		const dir = tempDir();
		try {
			copyFileSync(fixture('faststart.mp4'), join(dir, `${SHARED_NAME}.mp4`));
			const options = { dir, yes: true, progress: 'none', split: '1h' };
			const batch = { index: 1, shouldStop: () => false, idIndex: null, partIndex: createIdIndex({ providers: PROVIDERS }) };
			const run = (media) => downloadMedia(media, offline, options, { from: null, to: null, batch });
			await assert.rejects(run({ ...vod, durationSec: 3600 }), /looked up/);
			assert.equal((await run(vod)).status, 'skipped', 'the whole of it, in one file, still counts');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})
);

test('a --live recording under the name counts for the VOD only when it is as long', () => {
	const key = 'twitch:vod:2345678901';
	const recording = { comment: 'https://www.twitch.tv/somechannel', title: 'T' };
	const look = (files, wanted = { itemSec: 14_400 }) =>
		copyByName('/v/a.mp4', key, wanted, { providers: PROVIDERS, readTags: (path) => files[path] ?? null, exists: (path) => path in files });

	assert.equal(look({ '/v/a.mp4': { ...recording, durationSec: 60 } }), null);
	assert.equal(look({ '/v/a.mp4': { ...recording, durationSec: 14_390 } }), '/v/a.mp4');
	assert.equal(look({ '/v/a.mp4': { ...recording, durationSec: 14_390 } }, { from: 10, to: 20, itemSec: 14_400 }), null);
	// The VOD fetched beside it is found on the next run.
	const vodFile = { comment: 'https://www.twitch.tv/videos/2345678901', durationSec: 14_400 };
	assert.equal(look({ '/v/a.mp4': { ...recording, durationSec: 60 }, '/v/a (2).mp4': vodFile }), '/v/a (2).mp4');
});
