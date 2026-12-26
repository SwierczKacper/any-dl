import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startFaultServer } from '../scripts/fault-server.mjs';
import { box, taggedMp4 } from '../scripts/tagged-mp4.mjs';

/**
 * A picture and a sound served as two files and joined into one MP4 (Facebook's
 * VP9 and AV1 sizes). What the tests are after: never a video without its sound,
 * never such a size without having been asked for, and nothing fetched twice.
 */
process.env.ANY_DL_STALL_TIMEOUT_MS = '2000';
process.env.ANY_DL_RETRY_DELAYS_MS = '5,5,5';

const NO_SHELL = process.platform !== 'win32' ? false : 'the stand-in ffmpeg is a shell script';
if (!NO_SHELL) {
	const fake = fileURLToPath(new URL('../scripts/fake-ffmpeg.mjs', import.meta.url));
	const binDir = mkdtempSync(join(tmpdir(), 'any-dl-join-ffmpeg-'));
	const wrapper = join(binDir, 'ffmpeg');
	writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`);
	chmodSync(wrapper, 0o755);
	process.env.FFMPEG_PATH = wrapper;
	process.on('exit', () => rmSync(binDir, { recursive: true, force: true }));
}

const { fragmentedHeader, fragmentIndex, fragmentsBetween, hideFragmentIndex, lengthsMatch } = await import('../src/join.js');
const { buildArgs } = await import('../src/ffmpeg.js');
const { readMp4Tracks } = await import('../src/mp4tags.js');
const { PIECE_BYTES } = await import('../src/single-file.js');
const { parseArgs } = await import('../src/args.js');
const { downloadMedia, qualityChoices } = await import('../src/cli.js');

const u32 = (...values) => {
	const buffer = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => buffer.writeUInt32BE(value, i * 4));
	return buffer;
};

/** The start of a fragmented MP4 as Facebook lays it out, `length` bytes in all. */
function fragmented({ seconds = 100, fragments = 10, skip = 0, length = 5000 }) {
	const count = Buffer.alloc(4);
	count.writeUInt16BE(fragments, 2);
	const references = Array.from({ length: fragments }, () => u32(1000, (seconds * 1000) / fragments, 0));
	const head = Buffer.concat([
		box('ftyp', Buffer.from('dash')),
		box('moov', box('mvhd', Buffer.alloc(100)), box('trak', box('edts', box('elst', u32(0, 1, 0, skip, 0x10000))))),
		box('sidx', u32(0, 1, 1000, 0, 0), count, ...references),
	]);
	return Buffer.concat([head, Buffer.alloc(length - head.length, seconds)]);
}

/**
 * A whole fragmented file, every fragment `size` bytes of its own number. `skip` is
 * in thousandths of a second here, and left out at the start as AAC's warm-up is.
 */
function inFragments({ seconds = 100, fragments = 20, skip = 0, size = 3000 }) {
	const count = Buffer.alloc(4);
	count.writeUInt16BE(fragments, 2);
	const references = Array.from({ length: fragments }, () => u32(size, (seconds * 1000) / fragments, 0x10000000));
	const mdhd = u32(0, 0, 0, 1000, 0, 0);
	return Buffer.concat([
		box('ftyp', Buffer.from('dash')),
		box('moov', box('mvhd', Buffer.alloc(100)), box('trak', box('edts', box('elst', u32(0, 1, 0, skip, 0x10000))), box('mdia', box('mdhd', mdhd)))),
		box('sidx', u32(0, 1, 1000, 0, 0), count, ...references),
		...Array.from({ length: fragments }, (_, i) => Buffer.alloc(size, i)),
	]);
}

test('the index of a fragmented file gives its length', () => {
	const plain = fragmentedHeader(fragmented({ seconds: 120 }));
	assert.equal(plain.seconds, 120);
	assert.equal(plain.delayed, false);
	assert.equal(fragmentedHeader(fragmented({ skip: 5058 })).delayed, true);
	assert.deepEqual(fragmentedHeader(Buffer.from('not an mp4 at all')), { seconds: null, delayed: false, indexAt: null });
	assert.equal(fragmentedHeader(fragmented({}).subarray(0, 250)).seconds, null, 'cut short in the middle of the index');
});

test('the index is hidden only where an edit list makes ffmpeg misread it, and put back', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-index-'));
	try {
		const path = join(dir, 'a.mp4');
		const body = fragmented({ skip: 5058 });
		writeFileSync(path, body);
		const restore = hideFragmentIndex(path);
		const hidden = readFileSync(path);
		assert.equal(hidden.includes('sidx'), false);
		assert.equal(hidden.length, body.length);
		restore();
		assert.deepEqual(readFileSync(path), body);

		writeFileSync(path, fragmented({}));
		assert.equal(hideFragmentIndex(path), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('where each fragment is, and which ones a cut needs', () => {
	const file = inFragments({ skip: 100 });
	const index = fragmentIndex(file);
	assert.equal(index.headerBytes, file.length - 20 * 3000);
	assert.equal(index.fragments.length, 20);
	assert.deepEqual(index.fragments[3], { offset: index.headerBytes + 9000, length: 3000, start: 14.9, end: 19.9 });
	assert.equal(file[index.fragments[3].offset], 3);

	const between = (from, to) => {
		const { offset, length, start, end } = fragmentsBetween(fragmentIndex(inFragments({})), { from, to });
		return [(offset - fragmentIndex(inFragments({})).headerBytes) / 3000, length / 3000, start, end];
	};
	assert.deepEqual(between(12, 21), [2, 3, 10, 25]);
	assert.deepEqual(between(10, 20), [2, 2, 10, 20], 'edges that fall on a fragment');
	assert.deepEqual(between(9.9999, 20.0001), [2, 2, 10, 20], 'and a rounding away from it');
	assert.deepEqual(between(null, 1), [0, 1, 0, 5]);
	assert.deepEqual(between(97, null), [19, 1, 95, 100]);
	assert.deepEqual(between(97, 400), [19, 1, 95, 100]);
	assert.deepEqual(between(null, null), [0, 20, 0, 100]);
});

test('an index that is cut short, of indexes or missing is not used', () => {
	const file = inFragments({});
	assert.equal(fragmentIndex(file.subarray(0, fragmentIndex(file).headerBytes - 1)), null);
	assert.equal(fragmentIndex(Buffer.from('not an mp4 at all')), null);
	assert.equal(fragmentIndex(box('ftyp', Buffer.from('isom'))), null);
	const nested = Buffer.from(file);
	const reference = nested.indexOf('sidx') + 28;
	assert.equal(nested.readUInt32BE(reference), 3000);
	nested.writeUInt32BE(0x80000000 + 3000, reference);
	assert.equal(fragmentIndex(nested), null);
});

test('lengths that belong together, and ones that do not', () => {
	assert.ok(lengthsMatch(143.06, 143.04));
	assert.ok(lengthsMatch(7200, 7205));
	assert.ok(!lengthsMatch(100, 50));
	assert.ok(!lengthsMatch(100, 0));
	assert.ok(!lengthsMatch(7200, 7100));
});

test('ffmpeg is told to keep the times and to take one picture and one sound', () => {
	const args = buildArgs({ url: 'v.part', sound: 'a.part', output: 'o.mp4', chaptersFile: 'c.txt' });
	const text = args.join(' ');
	assert.match(text, /-copyts -i v\.part -i a\.part -f ffmetadata -i c\.txt -map_chapters 2 -map 0:v:0 -map 1:a:0 -c copy/);
	const cut = buildArgs({ url: 'v.part', sound: 'a.part', from: 12, to: 20, soundFrom: 10, output: 'o.mp4' }).join(' ');
	assert.match(cut, /-copyts -itsoffset -12 -i v\.part -itsoffset -12 -seek_timestamp 1 -ss 10 -i a\.part -map 0:v:0 -map 1:a:0 -t 8 -c copy/);
	assert.doesNotMatch(buildArgs({ url: 'v.part', output: 'o.mp4' }).join(' '), /-map|-copyts/, 'nothing changes without a second file');
});

test('the tracks of a finished file', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-tracks-'));
	try {
		const path = join(dir, 'o.mp4');
		writeFileSync(path, taggedMp4({ durationSec: 9, tracks: { vide: 9, soun: 8.5 } }));
		assert.deepEqual(readMp4Tracks(path), [
			{ type: 'vide', seconds: 9 },
			{ type: 'soun', seconds: 8.5 },
		]);
		// What a cut keeps before its beginning is not played, so it does not count.
		writeFileSync(path, taggedMp4({ durationSec: 9, tracks: { vide: [13, 9] } }));
		assert.deepEqual(readMp4Tracks(path), [{ type: 'vide', seconds: 9 }]);
		writeFileSync(path, 'nothing');
		assert.equal(readMp4Tracks(path), null);
		assert.equal(readMp4Tracks(join(dir, 'missing.mp4')), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- a whole download --------------------------------------------------------

const T = { timeout: 30_000, skip: NO_SHELL };
const OUTPUT = 'tester - 2026-12-01 - Two files.mp4';
const PICTURE = fragmented({ length: PIECE_BYTES * 3 + 777 });
const SOUND = fragmented({ skip: 5058, length: 90_000 });
const WHOLE = Buffer.concat([box('ftyp', Buffer.from('isom')), Buffer.alloc(300_000, 7)]);
const DURATION = 100;

async function withDownload(run, { pictureSec = DURATION, soundSec = DURATION, picture = PICTURE, sound = SOUND, height = 720 } = {}) {
	const site = await startFaultServer({ '/v.mp4': picture, '/a.mp4': sound, '/hd.mp4': WHOLE });
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-join-'));
	const log = `${dir}.log`;
	process.env.FAKE_FFMPEG_LOG = log;
	process.env.FAKE_FFMPEG_SECONDS = String(DURATION);
	let lookups = 0;
	const media = {
		kind: 'vod',
		id: 'v1',
		title: 'Two files',
		channel: 'tester',
		startTime: '2026-12-01T12:00:00Z',
		durationSec: DURATION,
		views: 0,
		category: null,
		masterUrl: null,
		directUrl: site.url('/hd.mp4'),
		variants: [{ name: `${height}p`, width: Math.round((height * 16) / 9), height, codec: 'h264', bandwidth: 24_000, url: site.url('/hd.mp4') }],
	};
	const provider = {
		key: 'test',
		label: 'Test',
		webUrl: () => 'https://example.invalid/videos/1',
		resolvePlayable: async (item) => ({ ...media, ...item, variants: media.variants }),
		moreQualities: async () => {
			lookups += 1;
			return [
				{
					name: '1080p-vp9',
					width: 1920,
					height: 1080,
					codec: 'vp9',
					bandwidth: 500_000,
					url: site.url('/v.mp4'),
					optIn: true,
					seconds: pictureSec,
					sound: { url: site.url('/a.mp4'), seconds: soundSec },
				},
			];
		},
	};
	const messages = [];
	const printed = [];
	const context = {
		site,
		dir,
		provider,
		output: join(dir, OUTPUT),
		lookups: () => lookups,
		files: () => readdirSync(dir).sort(),
		inputs: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : []),
		said: () => messages.join(''),
		printed: () => printed.join(''),
		start: (options = ['-q', '1080p-vp9'], range = {}) =>
			downloadMedia(media, provider, parseArgs(['x', '--yes', '--progress', 'none', '--dir', dir, ...options]), { from: null, to: null, ...range }),
	};
	const stderr = process.stderr.write;
	process.stderr.write = (text) => messages.push(String(text)) > 0;
	try {
		return await run(context);
	} finally {
		process.stderr.write = stderr;
		for (const name of ['FAKE_FFMPEG_LOG', 'FAKE_FFMPEG_SECONDS', 'FAKE_FFMPEG_TRACKS', 'FAKE_FFMPEG_INPUTS']) delete process.env[name];
		await site.close();
		rmSync(log, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
}

test('asked for by name, both files are fetched, joined and cleaned up', T, async () => {
	await withDownload(async ({ start, output, files, inputs, said }) => {
		const result = await start();
		assert.equal(result.status, 'saved');
		assert.deepEqual(files(), [OUTPUT]);
		const [args] = inputs();
		assert.equal(args[args.indexOf('-i') + 1], `${output}.part`);
		assert.equal(args[args.lastIndexOf('-i') + 1], `${output}.sound.part`);
		assert.match(said(), /Quality: .*1080p-vp9/);
	});
});

test('the default and "best" take the ordinary file without asking for more', T, async () => {
	for (const options of [[], ['-q', 'best'], ['-q', '720'], ['-q', 'worst']]) {
		await withDownload(async ({ start, site, lookups }) => {
			assert.equal((await start(options)).status, 'saved');
			assert.equal(lookups(), 0);
			assert.equal(site.hits('/v.mp4'), 0);
		});
	}
});

test('a height only VP9 has takes the ordinary file and says how to get the other', T, async () => {
	await withDownload(async ({ start, site, said }) => {
		assert.equal((await start(['-q', '1080'])).status, 'saved');
		assert.equal(site.hits('/v.mp4'), 0);
		assert.match(said(), /Taking 720p\. There is 1080p-vp9 as well, .*--quality 1080p-vp9/);
	});
});

test('larger sizes that cannot be looked up: an error when named, a warning for a height', T, async () => {
	await withDownload(async ({ start, provider, said, files }) => {
		provider.moreQualities = async () => {
			throw Object.assign(new Error('HTTP 400.'), { name: 'UserFacingError' });
		};
		await assert.rejects(start(), /did not say which larger sizes there are: HTTP 400/);
		assert.deepEqual(files(), []);
		assert.equal((await start(['-q', '1080'])).status, 'saved');
		assert.match(said(), /did not say which larger sizes/);
	});
});

test('a size named in full that the video does not have is never replaced without a word', T, async () => {
	await withDownload(async ({ start, provider, said }) => {
		assert.equal((await start(['-q', '1080p-av1'])).status, 'saved');
		assert.match(said(), /This video has no 1080p-av1\. Taking 720p; there is 1080p-vp9 as well/);
		provider.moreQualities = async () => [];
		assert.equal((await start(['-q', '1080p-vp9', '-o', 'other.mp4'])).status, 'saved');
		assert.match(said(), /This video has no 1080p-vp9\. Taking 720p\./);
	});
});

test('a stopped download resumes each file from where it was', T, async () => {
	await withDownload(async ({ start, site, output, files }) => {
		// Two looks at the start, one whole piece, then one that stops half way.
		site.fault('/v.mp4', {}, {}, {}, { stallAfter: 1000 });
		const listeners = process.listeners('SIGINT');
		const pending = start(['-q', '1080p-vp9', '--connections', '1']);
		while (site.hits('/v.mp4') < 4) await new Promise((resolve) => setTimeout(resolve, 5));
		for (const listener of process.listeners('SIGINT')) if (!listeners.includes(listener)) listener();
		assert.equal((await pending).status, 'stopped');
		assert.deepEqual(files(), ['.part', '.part.state', '.sound.part', '.sound.part.state'].map((end) => OUTPUT + end));
		assert.deepEqual(readFileSync(`${output}.sound.part`), SOUND);

		site.clear('/v.mp4');
		const before = site.log.length;
		assert.equal((await start()).status, 'saved');
		const whole = site.log.slice(before).map(({ path, range }) => `${path} ${range}`);
		assert.ok(!whole.includes(`/v.mp4 bytes=0-${PIECE_BYTES - 1}`), 'the first piece is not fetched again');
		assert.ok(!whole.includes(`/a.mp4 bytes=0-${SOUND.length - 1}`), 'nor is the sound');
		assert.ok(whole.includes(`/v.mp4 bytes=${PIECE_BYTES}-${PIECE_BYTES * 2 - 1}`));
		assert.deepEqual(files(), [OUTPUT]);
	});
});

test('a sound that cannot be had fails before the picture is fetched', T, async () => {
	await withDownload(async ({ start, site, files }) => {
		site.fault('/a.mp4', { status: 404 });
		await assert.rejects(start(), /Could not fetch the video/);
		assert.equal(site.hits('/v.mp4'), 0);
		assert.deepEqual(files(), []);
	});
});

test('an address of the sound that has expired is looked up again', T, async () => {
	await withDownload(async ({ start, site, lookups }) => {
		site.fault('/a.mp4', {}, {}, { status: 403 }, {});
		assert.equal((await start()).status, 'saved');
		assert.equal(lookups(), 2);
	});
});

test('a server that does not serve ranges is refused rather than read without the sound', T, async () => {
	await withDownload(async ({ start, site, files }) => {
		site.fault('/v.mp4', { ignoreRange: true });
		await assert.rejects(start(), /does not serve 1080p-vp9 in a way it can be joined from/);
		assert.equal(files().includes(OUTPUT), false);
	});
});

test('lengths that do not belong together are refused before anything is fetched', T, async () => {
	await withDownload(
		async ({ start, site }) => {
			await assert.rejects(start(), /picture of 1080p-vp9 is 00:01:40 long and its sound 00:00:50/);
			assert.equal(site.log.length, 0);
		},
		{ soundSec: 50 }
	);
});

for (const [what, tracks, message] of [
	['no sound', '100', /came out without its sound|its sound 00:00:00/],
	['a sound too short', '100,40', /its sound 00:00:40/],
]) {
	test(`an MP4 that comes out with ${what} is not kept`, T, async () => {
		await withDownload(async ({ start, files }) => {
			process.env.FAKE_FFMPEG_TRACKS = tracks;
			await assert.rejects(start(), message);
			assert.deepEqual(files(), []);
		});
	});
}

// Newer versions of ffmpeg report 0 when a join is over before the first report.
test('a join ffmpeg gives no position for is judged by the file it wrote', T, async () => {
	await withDownload(async ({ start, files }) => {
		process.env.FAKE_FFMPEG_SECONDS = '0';
		process.env.FAKE_FFMPEG_TRACKS = '100,100';
		assert.equal((await start()).status, 'saved');
		assert.deepEqual(files(), [OUTPUT]);
	});
	await withDownload(async ({ start, files }) => {
		process.env.FAKE_FFMPEG_TRACKS = '40,40';
		await assert.rejects(start(), /Combining produced 00:00:40 of video out of 00:01:40/);
		assert.equal(files().includes(OUTPUT), false);
	});
});

// --- a cut -------------------------------------------------------------------

const CUTTABLE = { picture: inFragments({ size: 40_000 }), sound: inFragments({ fragments: 50, skip: 100 }) };
const PICTURE_HEAD = fragmentIndex(CUTTABLE.picture).headerBytes;
const SOUND_HEAD = fragmentIndex(CUTTABLE.sound).headerBytes;

test('a cut fetches only the fragments around it, and the sound from the keyframe on', T, async () => {
	await withDownload(async ({ start, site, dir, files, inputs }) => {
		delete process.env.FAKE_FFMPEG_SECONDS;
		const kept = `${dir}.inputs`;
		mkdirSync(kept);
		process.env.FAKE_FFMPEG_INPUTS = kept;
		try {
			assert.equal((await start(undefined, { from: 12, to: 21 })).status, 'saved');
			assert.deepEqual(files(), [OUTPUT]);

			// 10 to 25 s of the picture; the sound's fragments are two seconds long
			// and begin a tenth of a second early, so 9.9 to 21.9 s.
			const hidden = (file, head) => Buffer.from(file.subarray(0, head).toString('latin1').replace('sidx', 'free'), 'latin1');
			const picture = CUTTABLE.picture.subarray(PICTURE_HEAD + 2 * 40_000, PICTURE_HEAD + 5 * 40_000);
			const sound = CUTTABLE.sound.subarray(SOUND_HEAD + 5 * 3000, SOUND_HEAD + 11 * 3000);
			assert.deepEqual(readFileSync(join(kept, '1')), Buffer.concat([hidden(CUTTABLE.picture, PICTURE_HEAD), picture]));
			assert.deepEqual(readFileSync(join(kept, '2')), Buffer.concat([hidden(CUTTABLE.sound, SOUND_HEAD), sound]));
			assert.ok(site.log.some(({ path, range }) => path === '/v.mp4' && range === `bytes=${PICTURE_HEAD + 80_000}-${PICTURE_HEAD + 199_999}`));

			const [args] = inputs();
			assert.match(args.join(' '), /-itsoffset -12 .*-itsoffset -12 -seek_timestamp 1 -ss 10 .* -t 9 /);
			assert.ok(args.includes('description=Video from 00:00:12 to 00:00:21 (of 00:01:40)'));
			assert.ok(args.includes('keywords=Quality: 1080p-vp9'));
		} finally {
			rmSync(kept, { recursive: true, force: true });
		}
	}, CUTTABLE);
});

test('a cut open at one end', T, async () => {
	for (const [range, seek, length, seconds] of [
		[{ to: 8 }, '0', '8', '8'],
		[{ from: 93 }, '90', null, '7'],
	]) {
		await withDownload(async ({ start, inputs }) => {
			process.env.FAKE_FFMPEG_TRACKS = `${seconds},${seconds}`;
			assert.equal((await start(undefined, range)).status, 'saved');
			const [args] = inputs();
			assert.equal(args[args.indexOf('-ss') + 1], seek);
			assert.equal(args.includes('-t') ? args[args.indexOf('-t') + 1] : null, length);
		}, CUTTABLE);
	}
});

test('a stopped cut resumes, and another range leaves it alone', T, async () => {
	// Fragments larger than a piece, so that there is something to resume from.
	const picture = inFragments({ size: PIECE_BYTES + 5000 });
	const head = fragmentIndex(picture).headerBytes;
	await withDownload(async ({ start, site, output, files, said }) => {
		delete process.env.FAKE_FFMPEG_SECONDS;
		const stopAfter = async (range, hits) => {
			const listeners = process.listeners('SIGINT');
			const pending = start(['-q', '1080p-vp9', '--connections', '1'], range);
			while (site.hits('/v.mp4') < hits) await new Promise((resolve) => setTimeout(resolve, 5));
			for (const listener of process.listeners('SIGINT')) if (!listeners.includes(listener)) listener();
			assert.equal((await pending).status, 'stopped');
		};
		// Two looks for the cut, two for the download, the header and one piece.
		site.fault('/v.mp4', {}, {}, {}, {}, {}, {}, { stallAfter: 1000 });
		await stopAfter({ from: 11, to: 19 }, 7);
		assert.deepEqual(files(), ['.part', '.part.state', '.sound.part', '.sound.part.state'].map((end) => OUTPUT + end));
		const first = head + 2 * (PIECE_BYTES + 5000);
		assert.ok(readFileSync(`${output}.part`).subarray(0, head + PIECE_BYTES).equals(Buffer.concat([picture.subarray(0, head), picture.subarray(first, first + PIECE_BYTES)])));

		site.clear('/v.mp4');
		let before = site.log.length;
		const asked = () => site.log.slice(before).map(({ path, range }) => `${path} ${range}`);
		assert.equal((await start(['-q', '1080p-vp9', '-o', OUTPUT], { from: 11, to: 19 })).status, 'saved');
		assert.ok(!asked().includes(`/v.mp4 bytes=${first}-${first + PIECE_BYTES - 1}`), 'the first piece is not fetched again');
		assert.ok(asked().includes(`/v.mp4 bytes=${first + PIECE_BYTES}-${first + 2 * PIECE_BYTES - 1}`));
		assert.deepEqual(files(), [OUTPUT]);
		rmSync(output);

		site.fault('/v.mp4', {}, {}, {}, {}, {}, {}, { stallAfter: 1000 });
		const hits = site.hits('/v.mp4');
		await stopAfter({ from: 11, to: 19 }, hits + 7);
		site.clear('/v.mp4');
		before = site.log.length;
		assert.equal((await start(undefined, { from: 31, to: 39 })).status, 'saved');
		assert.match(said(), /Kept: an unfinished download of 00:00:11 → 00:00:19/);
		assert.ok(asked().includes(`/v.mp4 bytes=0-${head - 1}`));
		assert.deepEqual(files(), ['', ...WORKING].map((end) => OUTPUT + end));

		// As a version that did not note the range left it: one more range finds
		// out from the pieces that it is not its own.
		for (const end of ['.part.state', '.sound.part.state']) {
			const { range, quality, ...old } = JSON.parse(readFileSync(output + end, 'utf8'));
			assert.deepEqual([range, quality], ['11-19', '1080p-vp9']);
			writeFileSync(output + end, JSON.stringify(old));
		}
		assert.equal((await start(undefined, { from: 51, to: 59 })).status, 'saved');
		assert.equal(said().match(/Kept: an unfinished download of another range or quality/g).length, 1);
		assert.doesNotMatch(said(), /starting over/);

		before = site.log.length;
		assert.equal((await start(undefined, { from: 11, to: 19 })).status, 'saved');
		assert.ok(!asked().includes(`/v.mp4 bytes=${first}-${first + PIECE_BYTES - 1}`));
		assert.deepEqual(files(), ['', ' (2)', ' (3)'].map((n) => `${STEM}${n}.mp4`).sort());
	}, { picture, sound: CUTTABLE.sound });
});

// --- several files -----------------------------------------------------------

const STEM = OUTPUT.replace(/\.mp4$/, '');
const partName = (n) => `${STEM} - part 0${n}.mp4`;
const WORKING = ['.part', '.part.state', '.sound.part', '.sound.part.state'];

test('a cut keeps an unfinished whole of a size with its sound apart, which then resumes', T, async () => {
	await withDownload(async ({ start, site, output, files }) => {
		const size = ['-q', '1080p-vp9', '--connections', '1'];
		site.fault('/v.mp4', {}, {}, {}, { stallAfter: 1000 });
		await stopAt(site, '/v.mp4', 4, () => start(size));
		site.clear('/v.mp4');
		const before = ['.part', '.sound.part'].map((end) => readFileSync(output + end));

		process.env.FAKE_FFMPEG_TRACKS = '8,8';
		assert.equal((await start(size, { from: 11, to: 19 })).status, 'saved');
		assert.deepEqual(['.part', '.sound.part'].map((end) => readFileSync(output + end)), before);

		delete process.env.FAKE_FFMPEG_TRACKS;
		const asked = site.log.length;
		assert.equal((await start(size)).status, 'saved');
		const ranges = site.log.slice(asked).map(({ path, range }) => `${path} ${range}`);
		assert.ok(!ranges.includes(`/v.mp4 bytes=0-${PIECE_BYTES - 1}`), 'the first piece is not fetched again');
		assert.deepEqual(files(), [`${STEM} (2).mp4`, OUTPUT]);
	}, LARGE);
});

test('--split cuts both files for each part, and a re-run fetches nothing', T, async () => {
	await withDownload(async ({ start, site, dir, files, inputs }) => {
		delete process.env.FAKE_FFMPEG_SECONDS;
		// The part's own length, which its two tracks are checked against.
		process.env.FAKE_FFMPEG_TRACKS = '30,30';
		const split = () => start(['-q', '1080p-vp9', '--split', '30s'], { to: 90 });
		assert.equal((await split()).status, 'saved');
		assert.deepEqual(files(), [partName(1), partName(2), partName(3), `${STEM}.parts.json`]);
		const register = JSON.parse(readFileSync(join(dir, `${STEM}.parts.json`), 'utf8'));
		assert.equal(register.complete, true);
		assert.equal(register.quality, '1080p-vp9');
		assert.deepEqual(register.parts.map(({ from, to, done }) => [from, to, done]), [[0, 30, true], [30, 60, true], [60, 90, true]]);

		const middle = inputs()[1];
		assert.match(middle.join(' '), /-itsoffset -30 .*-itsoffset -30 -seek_timestamp 1 -ss 30 .* -t 30 /);
		assert.ok(middle.includes('keywords=Quality: 1080p-vp9'));
		assert.ok(middle.some((arg) => arg.includes('00:00:30 to 00:01:00')));
		// Six fragments of five seconds a part, and none of them twice.
		const pictures = site.log.filter(({ path, range }) => path === '/v.mp4' && Number(/=(\d+)/.exec(range)[1]) >= PICTURE_HEAD).map(({ range }) => range);
		assert.deepEqual(pictures, [0, 6, 12].map((n) => `bytes=${PICTURE_HEAD + n * 40_000}-${PICTURE_HEAD + (n + 6) * 40_000 - 1}`));

		const before = site.log.length;
		assert.equal((await split()).status, 'saved');
		assert.equal(site.log.length, before);
	}, CUTTABLE);
});

/** Run `begin` and press Ctrl+C once `path` was asked for `hits` times. */
async function stopAt(site, path, hits, begin) {
	const listeners = process.listeners('SIGINT');
	const pending = begin();
	while (site.hits(path) < hits) await new Promise((resolve) => setTimeout(resolve, 5));
	for (const listener of process.listeners('SIGINT')) if (!listeners.includes(listener)) listener();
	assert.equal((await pending).status, 'stopped');
}

// Fragments larger than a piece, so that there is something to resume from.
const LARGE = { picture: inFragments({ size: PIECE_BYTES + 5000 }), sound: CUTTABLE.sound };
const LARGE_HEAD = fragmentIndex(LARGE.picture).headerBytes;

/** Stop a two-part run in the picture of its second part, one piece in. */
async function stopInSecondPart({ start, site, files }) {
	delete process.env.FAKE_FFMPEG_SECONDS;
	process.env.FAKE_FFMPEG_TRACKS = '10,10';
	// A part asks twice for the cut and twice for the download, then for the header
	// and three pieces (two fragments); the second part stalls after the header and one.
	site.fault('/v.mp4', ...Array.from({ length: 14 }, () => ({})), { stallAfter: 1000 });
	await stopAt(site, '/v.mp4', 15, () => start(['-q', '1080p-vp9', '--split', '10s', '--connections', '1'], { to: 20 }));
	site.clear('/v.mp4');
	assert.deepEqual(files(), [partName(1), ...WORKING.map((end) => partName(2) + end), `${STEM}.parts.json`]);
}

test('a stopped part resumes, with the finished one moved away', T, async () => {
	await withDownload(async (context) => {
		await stopInSecondPart(context);
		const { start, site, dir, files } = context;
		const kept = readFileSync(join(dir, `${partName(2)}.part`));
		assert.ok(kept.length > LARGE_HEAD, 'the second part had begun');
		rmSync(join(dir, partName(1)));

		const before = site.log.length;
		assert.equal((await start(['-q', '1080p-vp9', '--split', '10s'], { to: 20 })).status, 'saved');
		const asked = site.log.slice(before).map(({ path, range }) => `${path} ${range}`);
		const second = LARGE_HEAD + 2 * (PIECE_BYTES + 5000);
		assert.ok(!asked.includes(`/v.mp4 bytes=${second}-${second + PIECE_BYTES - 1}`), 'its first piece is not fetched again');
		assert.ok(asked.includes(`/v.mp4 bytes=${second + PIECE_BYTES}-${second + 2 * PIECE_BYTES - 1}`), asked.join(', '));
		assert.deepEqual(files(), [partName(2), `${STEM}.parts.json`]);
	}, LARGE);
});

test('--replan clears both working files of a part that is cut anew', T, async () => {
	await withDownload(async (context) => {
		await stopInSecondPart(context);
		process.env.FAKE_FFMPEG_TRACKS = '5,5';
		assert.equal((await context.start(['-q', '1080p-vp9', '--split', '5s', '--replan'], { to: 20 })).status, 'saved');
		assert.deepEqual(context.files(), [partName(1), partName(2), partName(3), `${STEM}.parts.json`]);
	}, LARGE);
});

test('an address that expires between two parts is looked up again', T, async () => {
	await withDownload(async ({ start, site, files }) => {
		delete process.env.FAKE_FFMPEG_SECONDS;
		process.env.FAKE_FFMPEG_TRACKS = '50,50';
		// Six requests for the first part; the seventh opens the second one.
		site.fault('/v.mp4', {}, {}, {}, {}, {}, {}, { status: 403 }, {});
		assert.equal((await start(['-q', '1080p-vp9', '--split', '50s'])).status, 'saved');
		assert.deepEqual(files(), [partName(1), partName(2), `${STEM}.parts.json`]);
	}, CUTTABLE);
});

test('an index too long for the first look is read to its end', T, async () => {
	const picture = inFragments({ fragments: 10_000, size: 100 });
	assert.ok(fragmentIndex(picture).headerBytes > 100_000);
	await withDownload(async ({ start, inputs }) => {
		process.env.FAKE_FFMPEG_TRACKS = '10,10';
		assert.equal((await start(undefined, { from: 50.005, to: 60 })).status, 'saved');
		const [args] = inputs();
		assert.equal(args[args.indexOf('-ss') + 1], '50');
	}, { picture, sound: CUTTABLE.sound });
});

for (const [what, files] of [
	['a picture without an index', { picture: WHOLE, sound: CUTTABLE.sound }],
	['a sound without an index', { picture: CUTTABLE.picture, sound: WHOLE }],
	['an index of half the video', { picture: inFragments({ seconds: 50 }), sound: CUTTABLE.sound }],
	['an index of more than there is', { picture: CUTTABLE.picture.subarray(0, 500_000), sound: CUTTABLE.sound }],
]) {
	test(`${what} is not cut`, T, async () => {
		await withDownload(async ({ start, files: left }) => {
			await assert.rejects(start(undefined, { from: 12, to: 21 }), /does not serve 1080p-vp9 in a way it can be cut from/);
			assert.deepEqual(left(), []);
		}, files);
	});
}

test('a cut killed while it was being joined does not fetch anything again', T, async () => {
	await withDownload(async ({ start, site, output, files, said }) => {
		delete process.env.FAKE_FFMPEG_SECONDS;
		const cut = () => start(undefined, { from: 12, to: 21 });
		// A join that fails leaves both files as well; a killed one leaves their
		// indexes hidden on top of that.
		process.env.FAKE_FFMPEG_MODE = 'fail';
		try {
			await assert.rejects(cut());
		} finally {
			delete process.env.FAKE_FFMPEG_MODE;
		}
		for (const end of ['.part', '.sound.part']) assert.ok(hideFragmentIndex(output + end, { always: true }));

		const before = site.log.length;
		assert.equal((await cut()).status, 'saved');
		assert.doesNotMatch(said(), /starting over/);
		const asked = site.log.slice(before).map(({ path, range }) => `${path} ${range}`);
		assert.ok(!asked.includes(`/v.mp4 bytes=${PICTURE_HEAD + 80_000}-${PICTURE_HEAD + 199_999}`), asked.join(', '));
		assert.ok(!asked.includes(`/v.mp4 bytes=0-${PICTURE_HEAD - 1}`), asked.join(', '));
		assert.ok(!asked.includes(`/a.mp4 bytes=0-${SOUND_HEAD - 1}`), asked.join(', '));
		assert.deepEqual(files(), [OUTPUT]);
	}, CUTTABLE);
});

test('a cut that comes out short in either track is not kept', T, async () => {
	for (const tracks of ['30,20', '20,30', '20,20']) {
		await withDownload(async ({ start, files }) => {
			process.env.FAKE_FFMPEG_TRACKS = tracks;
			await assert.rejects(start(undefined, { from: 12, to: 42 }));
			assert.deepEqual(files(), []);
		}, CUTTABLE);
	}
});

test('a cut that does not fit on the disk is refused before anything is fetched', T, async () => {
	await withDownload(async ({ start, provider, site, said }) => {
		const { moreQualities } = provider;
		provider.moreQualities = async () => (await moreQualities()).map((variant) => ({ ...variant, bandwidth: 1e16 }));
		await assert.rejects(start(undefined, { from: 12, to: 21 }), /Not enough free disk space/);
		assert.match(said(), /This needs about/);
		assert.equal(site.log.length, 0);
	}, CUTTABLE);
});

// --- a tiny ordinary file -----------------------------------------------------

test('a tiny best size is taken as before, with a word about the larger one', T, async () => {
	for (const options of [[], ['-q', 'best']]) {
		await withDownload(async ({ start, site, said, lookups }) => {
			assert.equal((await start(options)).status, 'saved');
			assert.equal(lookups(), 1);
			assert.equal(site.hits('/v.mp4'), 0);
			assert.match(said(), /Saved [^]*This is 224p\. There is 1080p-vp9 as well, .*--quality 1080p-vp9/);
		}, { height: 224 });
	}
});

test('no question is asked where the answer would not matter', T, async () => {
	for (const [height, options] of [[480, []], [224, ['-q', 'worst']], [224, ['-q', '224p']]]) {
		await withDownload(async ({ start, lookups, said }) => {
			assert.equal((await start(options)).status, 'saved');
			assert.equal(lookups(), 0);
			assert.doesNotMatch(said(), /as well/);
		}, { height });
	}
	await withDownload(async ({ start, lookups, site }) => {
		site.fault('/hd.mp4', { status: 404 });
		await assert.rejects(start([]));
		assert.equal(lookups(), 1);
		assert.equal((await start(['--split', '50s'])).status, 'saved');
		assert.equal(lookups(), 2);
		assert.equal((await start(['--split', '50s'])).status, 'saved');
		assert.equal(lookups(), 2, 'all parts were there already');
	}, { height: 224 });
});

test('a question that fails, or is never answered, costs the download nothing', T, async () => {
	await withDownload(async ({ start, provider, said }) => {
		provider.moreQualities = async () => {
			throw Object.assign(new Error('HTTP 400.'), { name: 'UserFacingError' });
		};
		assert.equal((await start([])).status, 'saved');
		assert.doesNotMatch(said(), /as well|HTTP 400/);

		let given = null;
		provider.moreQualities = (_, { signal }) => {
			given = signal;
			return new Promise(() => {});
		};
		const before = Date.now();
		assert.equal((await start(['-o', 'other.mp4'])).status, 'saved');
		assert.ok(Date.now() - before < 10_000);
		assert.equal(given.aborted, true, 'and the request is given up');
	}, { height: 224 });
});

test('a .sound.part that is not ours is never touched', T, async () => {
	await withDownload(async ({ start, output, site }) => {
		writeFileSync(`${output}.sound.part`, 'mine');
		await assert.rejects(start(), /was not left by this download/);
		assert.equal(readFileSync(`${output}.sound.part`, 'utf8'), 'mine');
		assert.equal(site.hits('/v.mp4'), 0);
	});
});

test('switching to the ordinary file clears the sound left behind', T, async () => {
	await withDownload(async ({ start, site, files }) => {
		site.fault('/v.mp4', { status: 404 });
		await assert.rejects(start());
		assert.ok(files().includes(`${OUTPUT}.sound.part`));
		assert.equal((await start([])).status, 'saved');
		assert.deepEqual(files(), [OUTPUT]);
	});
});

test('--json names the sound beside the picture, and null where it is inside', async () => {
	await withDownload(async ({ start, site }) => {
		const write = process.stdout.write;
		const read = async (options) => {
			let text = '';
			// The test runner reports over stdout as well, and may do so in between.
			process.stdout.write = function capture(chunk, ...rest) {
				if (typeof chunk === 'string' && chunk.startsWith('{')) return (text += chunk).length > 0;
				return write.call(this, chunk, ...rest);
			};
			try {
				await start(['--json', ...options]);
			} finally {
				process.stdout.write = write;
			}
			return JSON.parse(text);
		};
		const plain = await read([]);
		assert.equal(plain.selectedQuality, '720p');
		assert.equal(plain.soundUrl, null);
		assert.deepEqual(plain.availableQualities, ['720p', '1080p-vp9']);
		const named = await read(['-q', '1080p-vp9']);
		assert.equal(named.sourceUrl, site.url('/v.mp4'));
		assert.equal(named.soundUrl, site.url('/a.mp4'));
	});
});

test('the list marks them, and counts the room for both files and the MP4', () => {
	const variants = [
		{ name: '720p', width: 1280, height: 720, bandwidth: 8_000_000 },
		{ name: '1080p-vp9', width: 1920, height: 1080, codec: 'vp9', bandwidth: 8_000_000, optIn: true, sound: { url: 'x' } },
	];
	const roomy = qualityChoices(variants, 100, 1e12).map(({ name }) => name);
	assert.match(roomy[0], /\(recommended\)$/);
	assert.match(roomy[1], /VP9, not every player shows it$/);
	const tight = qualityChoices(variants, 100, 150_000_000).map(({ name }) => name);
	assert.match(tight[0], /\(recommended\)$/);
	assert.match(tight[1], /not enough space$/);
});
