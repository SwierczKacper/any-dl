import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const { fragmentedHeader, hideFragmentIndex, lengthsMatch } = await import('../src/join.js');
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

async function withDownload(run, { pictureSec = DURATION, soundSec = DURATION } = {}) {
	const site = await startFaultServer({ '/v.mp4': PICTURE, '/a.mp4': SOUND, '/hd.mp4': WHOLE });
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
		variants: [{ name: '720p', width: 1280, height: 720, codec: 'h264', bandwidth: 24_000, url: site.url('/hd.mp4') }],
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
		for (const name of ['FAKE_FFMPEG_LOG', 'FAKE_FFMPEG_SECONDS', 'FAKE_FFMPEG_TRACKS']) delete process.env[name];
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

test('a range and --split are refused with a way forward', T, async () => {
	await withDownload(async ({ start, site }) => {
		await assert.rejects(start(undefined, { from: 10, to: 20 }), (error) => /only downloaded whole/.test(error.message) && /--from\/--to, or take 720p/.test(error.hint));
		await assert.rejects(start(['-q', '1080p-vp9', '--split', '30s']), (error) => /Leave out --split/.test(error.hint));
		assert.equal(site.log.length, 0);
	});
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
