import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * A whole download, end to end and offline: a local server plays the site's
 * CDN, and a stand-in ffmpeg (scripts/fake-ffmpeg.mjs) plays the remux. What is
 * under test is everything between the two — segment fetching, resuming, the
 * remux checks, the lock, --split and its register — which the unit tests only
 * see in pieces.
 *
 * The stand-in is reached through FFMPEG_PATH, which is read once per process
 * and wins over any ffmpeg on PATH. It needs a shell to run, hence no Windows.
 */
const SKIP = process.platform === 'win32' ? 'the stand-in ffmpeg is a shell script' : false;

const FAKE = fileURLToPath(new URL('../scripts/fake-ffmpeg.mjs', import.meta.url));
const binDir = mkdtempSync(join(tmpdir(), 'any-dl-fake-ffmpeg-'));
const wrapper = join(binDir, 'ffmpeg');
writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`);
chmodSync(wrapper, 0o755);
process.env.FFMPEG_PATH = wrapper;
process.on('exit', () => rmSync(binDir, { recursive: true, force: true }));

const { parseArgs } = await import('../src/args.js');
const { downloadMedia } = await import('../src/cli.js');
const { download } = await import('../src/ffmpeg.js');
const { freeSpaceBytes } = await import('../src/util.js');

const SEGMENTS = 6; // 10 s each: a one-minute VOD

/** Segment n is 64 bytes of the digit n, so the order in the output is readable. */
const bodyFor = (index) => Buffer.alloc(64, String(index % 10));
const wholeVideo = () => Buffer.concat(Array.from({ length: SEGMENTS }, (_, i) => bodyFor(i)));

const MASTER = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=51200,RESOLUTION=640x360,FRAME-RATE=30.000', 'media.m3u8', ''].join('\n');
// `packed`: every piece a range of one file, as Kick serves its clips.
const mediaPlaylist = (length, packed = false) => [
	'#EXTM3U',
	'#EXT-X-VERSION:3',
	'#EXT-X-TARGETDURATION:10',
	'#EXT-X-MEDIA-SEQUENCE:0',
	...Array.from({ length }, (_, i) => (packed ? `#EXT-X-BYTERANGE:64@${i * 64}\n#EXTINF:10.000,\n0.ts` : `#EXTINF:10.000,\n${i}.ts`)),
	'#EXT-X-ENDLIST',
	'',
].join('\n');

const provider = { key: 'test', label: 'Test', webUrl: () => 'https://example.invalid/videos/1' };

function vod(base) {
	return {
		kind: 'vod',
		id: 'v1',
		title: 'Pipeline',
		channel: 'tester',
		startTime: '2026-12-01T12:00:00Z',
		durationSec: SEGMENTS * 10,
		views: 0,
		category: null,
		masterUrl: `${base}/master.m3u8`,
	};
}

/**
 * The server, a temp dir and a quiet stderr for the length of one test.
 * `hold(index)` makes that segment wait until the test lets it go, so a run
 * can be caught at a known point.
 */
async function withSite(run) {
	const requests = [];
	const held = new Map();
	const holds = new Set();
	const arrived = new Map();

	const server = createServer((request, response) => {
		requests.push(request.url);
		if (request.url === '/master.m3u8') return response.end(MASTER);
		if (request.url === '/media.m3u8') return response.end(mediaPlaylist(site.length, site.packed));
		if (request.url === '/clip.mp4') return response.end('clip');
		const index = Number(/^\/(\d+)\.ts$/.exec(request.url)?.[1]);
		if (!Number.isInteger(index)) {
			response.statusCode = 404;
			return response.end();
		}
		if (holds.has(index)) {
			held.set(index, () => response.end(bodyFor(index)));
			arrived.get(index)?.();
			return undefined;
		}
		return response.end(bodyFor(index));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-pipeline-'));
	const log = join(dir, 'ffmpeg-args.log');
	process.env.FAKE_FFMPEG_LOG = log;

	const site = {
		base,
		dir,
		// How many segments the playlist lists; a test can let the VOD grow.
		length: SEGMENTS,
		requests,
		segmentRequests: () => requests.filter((url) => url.endsWith('.ts')).sort(),
		// Only finished lines: a test polls this while the stand-in may be writing one.
		ffmpegCalls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : []),
		files: () => readdirSync(dir).filter((name) => name !== 'ffmpeg-args.log').sort(),
		hold(index) {
			holds.add(index);
			return new Promise((resolve) => arrived.set(index, resolve));
		},
		release(index) {
			holds.delete(index);
			held.get(index)?.();
			held.delete(index);
		},
		options: (...extra) => parseArgs(['x', '--yes', '--progress', 'none', '--dir', dir, ...extra]),
	};

	const originalErr = process.stderr.write;
	process.stderr.write = () => true;
	try {
		return await run(site);
	} finally {
		process.stderr.write = originalErr;
		for (const name of ['FAKE_FFMPEG_LOG', 'FAKE_FFMPEG_MODE', 'FAKE_FFMPEG_SECONDS']) delete process.env[name];
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
}

const OUTPUT = 'tester - 2026-12-01 - Pipeline.mp4';

test('a stream is fetched, remuxed from the local pieces and cleaned up after', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const result = await downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });

		assert.equal(result.code, 0);
		assert.equal(result.status, 'saved');
		assert.deepEqual(site.files(), [OUTPUT], 'no .part, .state or .lock left behind');
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());

		const [args] = site.ffmpegCalls();
		assert.ok(args[args.indexOf('-i') + 1].endsWith('.mp4.part'), 'ffmpeg reads the assembled pieces');
		// The pieces are a local file: the HTTP-only flags would make ffmpeg refuse to start.
		assert.ok(!args.includes('-reconnect'));
		assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'copy']);
		assert.ok(args.includes('title=Pipeline'));
	});
});

test('combining a whole VOD reports a ratio, measured against what was fetched', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const lines = [];
		const originalOut = process.stdout.write;
		// Only the progress lines: the test runner reports over stdout as well.
		process.stdout.write = (chunk, ...rest) => {
			if (typeof chunk === 'string' && chunk.startsWith('{"event"')) {
				lines.push(chunk);
				return true;
			}
			return originalOut.call(process.stdout, chunk, ...rest);
		};
		let result;
		try {
			result = await downloadMedia(vod(site.base), provider, site.options('--progress', 'json'), { from: null, to: null });
		} finally {
			process.stdout.write = originalOut;
		}

		assert.equal(result.code, 0);
		const combining = lines
			.join('')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.filter((event) => event.event === 'combining');
		assert.ok(combining.length > 0, 'a combining line was written');
		// No --from or --to means no range for ffmpeg: the ratio used to stay null
		// here, leaving the bar empty and no ETA, although the length was known.
		assert.equal(combining.at(-1).totalSeconds, SEGMENTS * 10);
		assert.equal(combining.at(-1).ratio, 1);
	});
});

test('a range fetches only the segments it touches and trims the first one locally', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const result = await downloadMedia(vod(site.base), provider, site.options(), { from: 15, to: 35 });

		assert.equal(result.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/1.ts', '/2.ts', '/3.ts']);
		const [args] = site.ffmpegCalls();
		// 15 s is 5 s into segment 1; 20 s of video from there.
		assert.equal(args[args.indexOf('-ss') + 1], '5');
		assert.equal(args[args.indexOf('-t') + 1], '20');
		assert.ok(args.indexOf('-ss') < args.indexOf('-i'), '-ss before -i, so ffmpeg seeks');
	});
});

test('ffmpeg exiting 0 with no frames is a failure, and the empty file is removed', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_MODE = 'empty';
		await assert.rejects(
			downloadMedia(vod(site.base), provider, site.options(), { from: 15, to: 17 }),
			(error) => /produced an empty file/.test(error.message) && /keyframe/.test(error.hint)
		);
		assert.ok(!existsSync(join(site.dir, OUTPUT)), 'the 262-byte MP4 is not left as if it were the video');
	});
});

test('an empty clip says the stream may be gone, and its HTTP input keeps the reconnect flags', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_MODE = 'empty';
		const clip = { ...vod(site.base), kind: 'clip', id: 'c1', durationSec: 20, masterUrl: null, directUrl: `${site.base}/clip.mp4` };
		await assert.rejects(downloadMedia(clip, provider, site.options(), { from: null, to: null }), (error) =>
			/pruned by Test/.test(error.hint)
		);
		const [args] = site.ffmpegCalls();
		assert.equal(args[args.indexOf('-i') + 1], `${site.base}/clip.mp4`);
		assert.ok(args.includes('-reconnect'), 'a long HTTP read should survive a dropped connection');
	});
});

test('a clip address that is not http(s) never reaches ffmpeg', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const secret = join(site.dir, 'local.mp4');
		writeFileSync(secret, 'local');
		const addresses = [
			`file://${secret}`,
			`concat:${secret}|${secret}`,
			`subfile,,start,0,end,4,,:${secret}`,
			'tcp://127.0.0.1:1',
			secret,
		];
		for (const directUrl of addresses) {
			const clip = { ...vod(site.base), kind: 'clip', id: 'c1', durationSec: 20, masterUrl: null, directUrl };
			await assert.rejects(downloadMedia(clip, provider, site.options(), { from: null, to: null }), /not a web address/, directUrl);
			// A variant handed over by the provider is checked the same way.
			const withVariant = { ...clip, directUrl: null, variants: [{ name: '720p', height: 720, url: directUrl }] };
			await assert.rejects(downloadMedia(withVariant, provider, site.options(), { from: null, to: null }), /not a web address/, directUrl);
		}
		assert.deepEqual(site.ffmpegCalls(), []);
		assert.deepEqual(site.files(), ['local.mp4']);
	});
});

test('a remux that comes out short is refused and the pieces are kept', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// A second run truncating the pieces mid-remux: ffmpeg exits 0 with less video.
		process.env.FAKE_FFMPEG_SECONDS = '10';
		await assert.rejects(
			downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null }),
			/Combining produced 00:00:10 of video out of 00:01:00 of segments/
		);
		assert.ok(!existsSync(join(site.dir, OUTPUT)), 'the short MP4 is not kept as if it were finished');
		assert.ok(existsSync(join(site.dir, `${OUTPUT}.part`)), 'the pieces are kept');
		assert.ok(!site.files().some((name) => name.endsWith('.lock')));
	});
});

test('after a short remux, the next run finishes from the kept pieces without fetching them again', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_SECONDS = '10';
		await assert.rejects(downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null }));
		delete process.env.FAKE_FFMPEG_SECONDS;
		const before = site.segmentRequests().length;

		const result = await downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.equal(site.segmentRequests().length, before, 'every segment was already on disk');
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
		assert.deepEqual(site.files(), [OUTPUT], 'the pieces and their record go once the MP4 is written');
	});
});

test('pieces that come out short twice in a row are fetched again rather than combined for ever', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// Not a truncation this time: the pieces themselves hold less than the
		// playlist says. Combining them again can only give the same result.
		process.env.FAKE_FFMPEG_SECONDS = '10';
		await assert.rejects(downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null }), (error) =>
			/The pieces are kept/.test(error.hint)
		);
		const fetched = site.segmentRequests().length;
		await assert.rejects(
			downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null }),
			(error) => /Combining produced 00:00:10/.test(error.message) && /fetched again/.test(error.hint)
		);
		assert.equal(site.segmentRequests().length, fetched, 'the second run fetched nothing: it combined the kept pieces');
		assert.deepEqual(site.files(), [], 'the pieces that combined short twice are not kept for a third try');

		delete process.env.FAKE_FFMPEG_SECONDS;
		const result = await downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.equal(site.segmentRequests().length, fetched + SEGMENTS, 'the next run fetches the pieces afresh');
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
	});
});

test('Ctrl+C while combining keeps the record, and the next run goes straight to combining', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_MODE = 'hang';
		const listeners = process.listeners('SIGINT');
		const first = downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		// The stand-in logs its arguments as it starts; by then every segment is in.
		while (site.ffmpegCalls().length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		await new Promise((resolve) => setTimeout(resolve, 100));
		pressCtrlC(listeners);
		const stopped = await first;

		assert.equal(stopped.code, 130);
		assert.deepEqual(site.files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`], 'no half-written MP4, pieces and record kept');
		const state = JSON.parse(readFileSync(join(site.dir, `${OUTPUT}.part.state`), 'utf8'));
		assert.deepEqual(state.offsets, [64, 128, 192, 256, 320, 384], 'the record names exactly what the pieces hold');

		delete process.env.FAKE_FFMPEG_MODE;
		site.requests.length = 0;
		const resumed = await downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		assert.equal(resumed.code, 0);
		assert.deepEqual(site.segmentRequests(), [], 'nothing fetched again');
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
		assert.deepEqual(site.files(), [OUTPUT]);
	});
});

/** Call the SIGINT handlers a download added, as Ctrl+C would, without signalling the test process. */
function pressCtrlC(before) {
	for (const listener of process.listeners('SIGINT')) if (!before.includes(listener)) listener('SIGINT');
}

test('Ctrl+C mid-fetch keeps a resumable partial, and the next run fetches only the rest', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const reached = site.hold(3);
		const listeners = process.listeners('SIGINT');
		const first = downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		await reached;
		// Let the segments before the held one land before stopping.
		await new Promise((resolve) => setTimeout(resolve, 100));
		pressCtrlC(listeners);
		const stopped = await first;
		site.release(3);

		assert.equal(stopped.code, 130);
		assert.equal(stopped.status, 'stopped');
		assert.deepEqual(site.files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`], 'lock released, partial and state kept');
		const state = JSON.parse(readFileSync(join(site.dir, `${OUTPUT}.part.state`), 'utf8'));
		assert.deepEqual(state.offsets, [64, 128, 192]);
		assert.deepEqual(site.ffmpegCalls(), [], 'nothing was remuxed');

		site.requests.length = 0;
		const resumed = await downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		assert.equal(resumed.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
		assert.deepEqual(site.files(), [OUTPUT]);
	});
});

test('a second run on the same output is refused while the first is still writing', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const reached = site.hold(2);
		const first = downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null });
		await reached;

		await assert.rejects(
			downloadMedia(vod(site.base), provider, site.options(), { from: null, to: null }),
			/Another download is already writing to this file/
		);

		site.release(2);
		const result = await first;
		assert.equal(result.code, 0, 'the refused run did not disturb the first');
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
		assert.deepEqual(site.files(), [OUTPUT]);
	});
});

test('what an earlier run fetched needs no room again', { skip: SKIP || (freeSpaceBytes(tmpdir()) == null && 'free space cannot be read here') }, async () => {
	await withSite(async (site) => {
		// A VOD whose pieces and MP4 together take 1.2 times the free space.
		const free = freeSpaceBytes(site.dir);
		const media = { ...vod(site.base), durationSec: Math.round((free * 0.6) / 6400) };
		await assert.rejects(downloadMedia(media, provider, site.options(), { from: null, to: null }), /Not enough free disk space/);

		// Two fifths of it there already. The file is a hole, so it takes no room.
		const partial = join(site.dir, `${OUTPUT}.part`);
		writeFileSync(partial, '');
		truncateSync(partial, Math.round(free * 0.4));
		await assert.rejects(downloadMedia(media, provider, site.options(), { from: null, to: null }), /Not enough free disk space/, 'a file that is not ours counts for nothing');
		writeFileSync(`${partial}.state`, JSON.stringify({ version: 1, item: 'test:vod:v1', range: 'whole' }));
		assert.equal((await downloadMedia(media, provider, site.options(), { from: null, to: null })).code, 0);
	});
});

test('what is there of a --split part needs no room again either', { skip: SKIP || (freeSpaceBytes(tmpdir()) == null && 'free space cannot be read here') }, async () => {
	await withSite(async (site) => {
		// One part, whose pieces and MP4 together take 1.2 times the free space.
		const free = freeSpaceBytes(site.dir);
		const media = { ...vod(site.base), durationSec: Math.round((free * 0.6) / 6400) };
		const split = () => downloadMedia(media, provider, site.options('--split', '100000h'), { from: null, to: null });
		assert.equal((await split()).code, 75);

		// Two fifths of it there already. The file is a hole, so it takes no room.
		const partial = join(site.dir, 'tester - 2026-12-01 - Pipeline - part 01.mp4.part');
		writeFileSync(partial, '');
		truncateSync(partial, Math.round(free * 0.4));
		assert.equal((await split()).code, 75, 'a file that is not ours counts for nothing');
		writeFileSync(`${partial}.state`, JSON.stringify({ version: 1, item: 'test:vod:v1' }));
		assert.equal((await split()).code, 0);
	});
});

test('--split saves each part, records them, and a re-run fetches nothing', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const result = await downloadMedia(vod(site.base), provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.equal(result.status, 'saved');

		const register = JSON.parse(readFileSync(join(site.dir, 'tester - 2026-12-01 - Pipeline.parts.json'), 'utf8'));
		assert.equal(register.complete, true);
		assert.equal(register.splitSeconds, 20);
		assert.deepEqual(register.parts.map((part) => [part.from, part.to, part.done]), [
			[0, 20, true],
			[20, 40, true],
			[40, 60, true],
		]);
		for (const part of register.parts) {
			assert.ok(existsSync(join(site.dir, part.file)), part.file);
			assert.equal(part.bytes, 128, 'two segments per part');
		}
		// Each part asks ffmpeg for exactly its own stretch, labelled as a part.
		const calls = site.ffmpegCalls();
		assert.equal(calls.length, 3);
		assert.ok(calls[1].includes('title=Pipeline (part 2/3)'));
		assert.ok(!site.files().some((name) => /\.(part|state|lock)$/.test(name)));

		site.requests.length = 0;
		const again = await downloadMedia(vod(site.base), provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(again.code, 0);
		assert.deepEqual(site.segmentRequests(), [], 'a finished register means nothing to fetch');
	});
});

test('a resumed --split keeps the plan it started with, whatever --split says now', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const reached = site.hold(3);
		const listeners = process.listeners('SIGINT');
		const first = downloadMedia(vod(site.base), provider, site.options('--split', '20s'), { from: null, to: null });
		await reached;
		await new Promise((resolve) => setTimeout(resolve, 100));
		pressCtrlC(listeners);
		assert.equal((await first).code, 130);
		site.release(3);

		const result = await downloadMedia(vod(site.base), provider, site.options('--split', '30s'), { from: null, to: null });
		assert.equal(result.code, 0);
		const register = JSON.parse(readFileSync(join(site.dir, 'tester - 2026-12-01 - Pipeline.parts.json'), 'utf8'));
		assert.equal(register.splitSeconds, 20);
		assert.equal(register.parts.length, 3);
		assert.ok(register.complete);
	});
});

test('ffmpeg failing reports its exit code and the end of what it said', { skip: SKIP }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-pipeline-'));
	const saved = process.env.FAKE_FFMPEG_MODE;
	process.env.FAKE_FFMPEG_MODE = 'fail';
	try {
		writeFileSync(join(dir, 'in.ts'), 'x');
		await assert.rejects(
			download({ url: join(dir, 'in.ts'), output: join(dir, 'out.mp4') }),
			(error) => error.name === 'UserFacingError' && /exit code 1/.test(error.message) && /Invalid data/.test(error.hint)
		);
	} finally {
		if (saved === undefined) delete process.env.FAKE_FFMPEG_MODE;
		else process.env.FAKE_FFMPEG_MODE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test('ffmpeg killed by a signal says so rather than quoting an exit code', { skip: SKIP }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-pipeline-'));
	const saved = process.env.FAKE_FFMPEG_MODE;
	process.env.FAKE_FFMPEG_MODE = 'segv';
	try {
		await assert.rejects(
			download({ url: join(dir, 'in.ts'), output: join(dir, 'out.mp4') }),
			(error) => error.name === 'UserFacingError' && /killed by SIGSEGV/.test(error.message)
		);
	} finally {
		if (saved === undefined) delete process.env.FAKE_FFMPEG_MODE;
		else process.env.FAKE_FFMPEG_MODE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A video served as one finished MP4, as Facebook serves them: no playlist. */
function singleFile(base, durationSec = 600) {
	return { ...vod(base), masterUrl: null, durationSec, directUrl: `${base}/clip.mp4` };
}

test('a single-file download that comes out short is refused, not reported as saved', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// ffmpeg reading over HTTP exits 0 when the connection dies for good
		// ("Stream ends prematurely"), with whatever it had copied so far.
		process.env.FAKE_FFMPEG_SECONDS = '200';
		await assert.rejects(
			downloadMedia(singleFile(site.base), provider, site.options(), { from: null, to: null }),
			/00:03:20 of video out of 00:10:00/
		);
		assert.ok(!existsSync(join(site.dir, OUTPUT)), 'the short MP4 is not kept as if it were finished');
	});
});

test('a --split part of a single file that comes out short is not recorded as done', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_SECONDS = '100';
		await assert.rejects(
			downloadMedia(singleFile(site.base), provider, site.options('--split', '300s'), { from: null, to: null }),
			/00:01:40 of video out of 00:05:00/
		);
		const register = JSON.parse(readFileSync(join(site.dir, 'tester - 2026-12-01 - Pipeline.parts.json'), 'utf8'));
		assert.deepEqual(register.parts.map((part) => part.done), [false, false]);
		assert.ok(!register.complete);

		// A whole part on the next run is accepted, the last one measured to the end.
		delete process.env.FAKE_FFMPEG_SECONDS;
		const result = await downloadMedia(singleFile(site.base), provider, site.options('--split', '300s'), { from: null, to: null });
		assert.equal(result.code, 0);
		const done = JSON.parse(readFileSync(join(site.dir, 'tester - 2026-12-01 - Pipeline.parts.json'), 'utf8'));
		assert.ok(done.complete);
	});
});

test('Ctrl+C during a --split part of a single file leaves nothing the next run would keep beside it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_MODE = 'hang';
		const listeners = process.listeners('SIGINT');
		const running = downloadMedia(singleFile(site.base), provider, site.options('--split', '300s'), { from: null, to: null });
		const isPart = (name) => name.endsWith('.mp4');
		while (!site.files().some(isPart)) await new Promise((resolve) => setTimeout(resolve, 20));
		// Until ffmpeg has its own handler in place, so that it closes the file.
		await new Promise((resolve) => setTimeout(resolve, 200));
		pressCtrlC(listeners);
		assert.equal((await running).code, 130);
		assert.deepEqual(site.files().filter(isPart), []);

		delete process.env.FAKE_FFMPEG_MODE;
		assert.equal((await downloadMedia(singleFile(site.base), provider, site.options('--split', '300s'), { from: null, to: null })).code, 0);
		assert.deepEqual(site.files().filter(isPart), ['tester - 2026-12-01 - Pipeline - part 01.mp4', 'tester - 2026-12-01 - Pipeline - part 02.mp4']);
	});
});

// Two VODs of one channel on one day with the same title: the default name is
// the same for both. The second must never take over the first one's files.
const SAME_NAME = 'tester - 2026-12-01 - Pipeline';
const readJsonFile = (path) => JSON.parse(readFileSync(path, 'utf8'));

async function stopAtSegment(site, media, options, index) {
	const reached = site.hold(index);
	const listeners = process.listeners('SIGINT');
	const running = downloadMedia(media, provider, options, { from: null, to: null });
	await reached;
	await new Promise((resolve) => setTimeout(resolve, 100));
	pressCtrlC(listeners);
	const result = await running;
	site.release(index);
	return result;
}

test('--split: a second VOD with the same name gets its own parts and register', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const first = vod(site.base);
		const second = { ...vod(site.base), id: 'v2' };
		assert.equal((await downloadMedia(first, provider, site.options('--split', '20s'), { from: null, to: null })).code, 0);
		const firstRegister = readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8');

		const result = await downloadMedia(second, provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(result.code, 0);
		assert.equal(result.file, join(site.dir, `${SAME_NAME} [v2].mp4`));
		assert.equal(readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8'), firstRegister, 'the first register is untouched');
		const register = readJsonFile(join(site.dir, `${SAME_NAME} [v2].parts.json`));
		assert.equal(register.item, 'test:vod:v2');
		assert.ok(register.complete);
		assert.deepEqual(
			register.parts.map((part) => part.file),
			[1, 2, 3].map((n) => `${SAME_NAME} [v2] - part 0${n}.mp4`)
		);
		for (const n of [1, 2, 3]) assert.ok(existsSync(join(site.dir, `${SAME_NAME} - part 0${n}.mp4`)));

		// Re-runs of either find their own register and fetch nothing.
		site.requests.length = 0;
		for (const media of [first, second]) {
			const again = await downloadMedia(media, provider, site.options('--split', '20s'), { from: null, to: null });
			assert.equal(again.code, 0);
		}
		assert.deepEqual(site.segmentRequests(), []);
	});
});

test('--split: a second VOD with the same name resumes under its own name', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const first = vod(site.base);
		const second = { ...vod(site.base), id: 'v2' };
		assert.equal((await downloadMedia(first, provider, site.options('--split', '20s'), { from: null, to: null })).code, 0);
		const firstRegister = readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8');

		assert.equal((await stopAtSegment(site, second, site.options('--split', '20s'), 3)).code, 130);
		site.requests.length = 0;
		const resumed = await downloadMedia(second, provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(resumed.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts'], 'only what the stopped run had not fetched');
		assert.ok(readJsonFile(join(site.dir, `${SAME_NAME} [v2].parts.json`)).complete);
		assert.equal(readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8'), firstRegister);
	});
});

test('--split: the first VOD resumes under its name after a second one with the same name ran', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const first = vod(site.base);
		const second = { ...vod(site.base), id: 'v2' };
		assert.equal((await stopAtSegment(site, first, site.options('--split', '20s'), 3)).code, 130);
		const firstRegister = readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8');

		const other = await downloadMedia(second, provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(other.code, 0);
		assert.equal(readFileSync(join(site.dir, `${SAME_NAME}.parts.json`), 'utf8'), firstRegister);
		assert.ok(existsSync(join(site.dir, `${SAME_NAME} - part 02.mp4.part`)), 'the unfinished part is kept');

		site.requests.length = 0;
		const resumed = await downloadMedia(first, provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(resumed.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts'], 'only what the first run had not fetched');
		const register = readJsonFile(join(site.dir, `${SAME_NAME}.parts.json`));
		assert.ok(register.complete);
		assert.match(register.signature, /^test:v1:/);
	});
});

test('a second VOD with the same name leaves the first one\'s unfinished download alone', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const first = vod(site.base);
		const second = { ...vod(site.base), id: 'v2' };
		assert.equal((await stopAtSegment(site, first, site.options(), 3)).code, 130);
		assert.equal(readJsonFile(join(site.dir, `${OUTPUT}.part.state`)).item, 'test:vod:v1');

		const other = await downloadMedia(second, provider, site.options(), { from: null, to: null });
		assert.equal(other.code, 0);
		assert.equal(other.file, join(site.dir, `${SAME_NAME} [v2].mp4`));
		assert.deepEqual(readJsonFile(join(site.dir, `${OUTPUT}.part.state`)).offsets, [64, 128, 192]);

		site.requests.length = 0;
		const resumed = await downloadMedia(first, provider, site.options(), { from: null, to: null });
		assert.equal(resumed.code, 0);
		assert.equal(resumed.file, join(site.dir, OUTPUT));
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(site.files(), [`${SAME_NAME} [v2].mp4`, OUTPUT]);
	});
});

// --- --split never touches what another plan saved --------------------------------

const STEM = 'tester - 2026-12-01 - Pipeline';

/** Every file but the lock and the log, with its content. */
const snapshot = (site) => Object.fromEntries(site.files().map((name) => [name, readFileSync(join(site.dir, name), 'utf8')]));

function assertKept(site, before) {
	const now = snapshot(site);
	for (const [name, content] of Object.entries(before)) assert.equal(now[name], content, `${name} was changed`);
}

test('--split of another range, quality or a lost register goes to "(2)" and leaves the rest alone', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const split = (range, ...extra) => downloadMedia(vod(site.base), provider, site.options('--split', '20s', ...extra), range);
		const whole = { from: null, to: null };

		assert.equal((await split({ from: 0, to: 40 })).file, join(site.dir, `${STEM}.mp4`));
		const first = snapshot(site);

		const second = await split(whole);
		assert.equal(second.code, 0);
		assert.equal(second.file, join(site.dir, `${STEM} (2).mp4`));
		assertKept(site, first);
		const register = readJsonFile(join(site.dir, `${STEM} (2).parts.json`));
		assert.ok(register.complete);
		assert.deepEqual(register.parts.map((part) => part.file), [1, 2, 3].map((n) => `${STEM} (2) - part 0${n}.mp4`));

		const third = await split({ from: 20, to: 60 });
		assert.equal(third.file, join(site.dir, `${STEM} (3).mp4`));

		// Each of them, repeated, is found finished where it is.
		const all = snapshot(site);
		site.requests.length = 0;
		assert.equal((await split({ from: 0, to: 40 })).file, join(site.dir, `${STEM}.mp4`));
		assert.equal((await split(whole)).file, second.file);
		assert.equal((await split({ from: 20, to: 60 })).file, third.file);
		assert.deepEqual(site.segmentRequests(), []);
		assert.deepEqual(snapshot(site), all);

		// The register of the first one is lost: its parts stay as they are.
		rmSync(join(site.dir, `${STEM}.parts.json`));
		const before = snapshot(site);
		assert.equal((await split({ from: 0, to: 40 })).file, join(site.dir, `${STEM} (4).mp4`));
		assertKept(site, before);
	});
});

test('an interrupted --split under "(2)" resumes there', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s');
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: 0, to: 40 })).code, 0);
		const first = snapshot(site);

		const stopped = await stopAtSegment(site, vod(site.base), options, 3);
		assert.equal(stopped.code, 130);
		assert.equal(stopped.file, join(site.dir, `${STEM} (2).mp4`));
		assert.ok(existsSync(join(site.dir, `${STEM} (2) - part 02.mp4.part`)));

		site.requests.length = 0;
		// A re-cut of the rest follows the same register.
		const resumed = await downloadMedia(vod(site.base), provider, site.options('--split', '10s', '--replan'), { from: null, to: null });
		assert.equal(resumed.file, stopped.file);
		assert.ok(!site.segmentRequests().includes('/0.ts'), 'part 1 is not fetched again');
		const register = readJsonFile(join(site.dir, `${STEM} (2).parts.json`));
		assert.ok(register.complete);
		assert.equal(register.replans.length, 1);
		assertKept(site, first);
		assert.ok(!site.files().some((name) => name.endsWith('.lock')));
	});
});

test('a "(2)" that another run is writing to under --output is left to it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s', '-o', 'x');
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: 0, to: 40 })).code, 0);
		const before = snapshot(site);
		const { acquireLock } = await import('../src/lock.js');
		const lock = await acquireLock(join(site.dir, 'x (2).mp4'));
		try {
			await assert.rejects(downloadMedia(vod(site.base), provider, options, { from: null, to: null }), /Another download is already writing/);
			assertKept(site, before);
			assert.ok(!existsSync(join(site.dir, 'x (2).parts.json')));
			assert.ok(!existsSync(join(site.dir, 'x.mp4.lock')), 'its own lock is given back');
		} finally {
			await lock.release();
		}
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: null, to: null })).file, join(site.dir, 'x (2).mp4'));
	});
});

test('"(2)" works inside template folders and beside a video whose own title ends in "- part 02"', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s', '--channel-dir', '--output-template', '{date}/{title}');
		const folder = join(site.dir, 'tester', '2026-12-01');
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: 0, to: 20 })).file, join(folder, 'Pipeline.mp4'));
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: null, to: null })).file, join(folder, 'Pipeline (2).mp4'));
		assert.ok(existsSync(join(folder, 'Pipeline (2) - part 03.mp4')));

		// Another video, saved whole, has exactly the name of a part of this one.
		const other = { ...vod(site.base), id: 'v9', title: 'Series - part 02' };
		const single = await downloadMedia(other, provider, site.options(), { from: null, to: null });
		const content = readFileSync(single.file, 'utf8');
		const series = await downloadMedia({ ...vod(site.base), title: 'Series' }, provider, site.options('--split', '20s'), { from: null, to: null });
		assert.equal(series.file, join(site.dir, 'tester - 2026-12-01 - Series (2).mp4'));
		assert.equal(readFileSync(single.file, 'utf8'), content);
	});
});

test('a finished file under the name of a part still to come is moved aside, not written over', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s');
		assert.equal((await stopAtSegment(site, vod(site.base), options, 3)).code, 130);
		// What 4.13.0 left when it replaced another plan's register: that plan's parts.
		const playable = readFileSync(fileURLToPath(new URL('../scripts/fixtures/mp4/faststart.mp4', import.meta.url)));
		writeFileSync(join(site.dir, `${STEM} - part 03.mp4`), playable);

		const resumed = await downloadMedia(vod(site.base), provider, options, { from: null, to: null });
		assert.equal(resumed.file, join(site.dir, `${STEM}.mp4`), 'an unfinished download keeps its name');
		assert.deepEqual(readFileSync(join(site.dir, `${STEM} - part 03 (2).mp4`)), playable);
		assert.equal(readFileSync(join(site.dir, `${STEM} - part 03.mp4`)).length, 128);
	});
});

test('a --split batch skips a finished register only when it covers what is asked for', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s');
		const batch = { index: 1, shouldStop: () => false, idIndex: null, partIndex: null };
		const run = (range, media = vod(site.base)) => downloadMedia(media, provider, options, { ...range, batch });
		const whole = { from: null, to: null };

		assert.equal((await run({ from: 0, to: 40 })).status, 'saved');
		assert.equal((await run({ from: 0, to: 40 })).status, 'skipped');
		assert.equal((await run({ from: 10, to: 30 })).status, 'skipped', 'inside what is saved');

		const second = await run(whole);
		assert.equal(second.status, 'saved', 'the range is not the whole');
		site.requests.length = 0;
		for (const durationSec of [60, 61, 62, 58]) {
			const again = await run(whole, { ...vod(site.base), durationSec });
			assert.equal(again.status, 'skipped', `listed as ${durationSec} s`);
			assert.equal(again.skippedBy, 'name');
			assert.equal(again.file, join(site.dir, `${STEM} (2).mp4`));
		}
		assert.deepEqual(site.requests, []);

		// A register from before the item was recorded, its parts moved away.
		const file = join(site.dir, `${STEM} (2).parts.json`);
		const { item, ...old } = readJsonFile(file);
		assert.equal(item, 'test:vod:v1');
		writeFileSync(file, JSON.stringify(old));
		for (const n of [1, 2, 3]) rmSync(join(site.dir, `${STEM} (2) - part 0${n}.mp4`));
		assert.equal((await run(whole)).status, 'skipped');
	});
});

test('a --split plan that nothing was saved from gives its name to the next one', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const options = site.options('--split', '20s');
		const run = (range) => downloadMedia(vod(site.base), provider, options, range);
		const register = join(site.dir, `${STEM}.parts.json`);

		// What a run stopped by a full disk leaves: the plan, and no part.
		assert.equal((await run({ from: null, to: null })).code, 0);
		const { complete, ...plan } = readJsonFile(register);
		assert.equal(complete, true);
		for (const name of site.files()) rmSync(join(site.dir, name));
		const signature = plan.signature.replace(':360p30:', ':1080p60:');
		assert.notEqual(signature, plan.signature);
		writeFileSync(register, JSON.stringify({ ...plan, signature, parts: plan.parts.map(({ index, from, to }) => ({ index, from, to, done: false })) }));

		const result = await run({ from: null, to: null });
		assert.equal(result.file, join(site.dir, `${STEM}.mp4`));
		assert.equal(readJsonFile(register).signature, plan.signature);
		assert.deepEqual(site.files(), [1, 2, 3].map((n) => `${STEM} - part 0${n}.mp4`).concat(`${STEM}.parts.json`));

		// Its parts moved away, it is a finished download and keeps the name.
		for (const n of [1, 2, 3]) rmSync(join(site.dir, `${STEM} - part 0${n}.mp4`));
		assert.equal((await run({ from: 0, to: 40 })).file, join(site.dir, `${STEM} (2).mp4`));
	});
});

test('a VOD split while its stream was running carries on once it has grown', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const register = join(site.dir, `${STEM}.parts.json`);
		const run = (durationSec, { from = null, to = null, listed = durationSec, extra = [] } = {}) => {
			site.length = durationSec / 10;
			return downloadMedia({ ...vod(site.base), durationSec: listed }, provider, site.options('--split', '20s', ...extra), { from, to });
		};

		// Listed at 37 s while the playlist reaches 30, as a running stream is.
		assert.equal((await run(30, { listed: 37 })).code, 0);
		const first = readJsonFile(register);
		assert.equal(first.openEnd, true);
		assert.deepEqual(first.parts.map((part) => [part.from, part.to, part.savedTo]), [[0, 20, undefined], [20, 37, 30]]);
		const finished = snapshot(site);
		delete finished[`${STEM}.parts.json`];

		site.requests.length = 0;
		const second = await run(60);
		assert.equal(second.file, join(site.dir, `${STEM}.mp4`));
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts'], 'nothing twice, nothing missing');
		assertKept(site, finished);
		const grown = readJsonFile(register);
		assert.ok(grown.complete);
		assert.deepEqual(grown.parts.map((part) => [part.from, part.to]), [[0, 20], [20, 37], [30, 50], [50, 60]]);
		assert.ok(!site.files().some((name) => name.includes('(2)')));

		site.requests.length = 0;
		assert.equal((await run(60)).code, 0);
		assert.deepEqual(site.segmentRequests(), []);
	});
});

test('a grown VOD whose last part was interrupted keeps the parts before it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 5;
		const shorter = { ...vod(site.base), durationSec: 50 };
		assert.equal((await stopAtSegment(site, shorter, site.options('--split', '30s'), 4)).code, 130);
		assert.ok(existsSync(join(site.dir, `${STEM} - part 02.mp4.part`)));

		site.length = 6;
		site.requests.length = 0;
		assert.equal((await downloadMedia(vod(site.base), provider, site.options('--split', '30s'), { from: null, to: null })).code, 0);
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(site.files(), [`${STEM} - part 01.mp4`, `${STEM} - part 02.mp4`, `${STEM}.parts.json`]);
		assert.equal(readFileSync(join(site.dir, `${STEM} - part 02.mp4`)).length, 192);
	});
});

test('a range asked for with --to stays finished when the video grows', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 4;
		const options = site.options('--split', '20s');
		assert.equal((await downloadMedia({ ...vod(site.base), durationSec: 40 }, provider, options, { from: null, to: 40 })).code, 0);
		const before = snapshot(site);
		site.length = 6;
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: null, to: null })).file, join(site.dir, `${STEM} (2).mp4`));
		assertKept(site, before);
		site.requests.length = 0;
		assert.equal((await downloadMedia(vod(site.base), provider, options, { from: null, to: 40 })).file, join(site.dir, `${STEM}.mp4`));
		assert.deepEqual(site.segmentRequests(), []);
	});
});

// --- a cut beside an unfinished whole, and the other way round ----------------

const WHOLE = { from: null, to: null };
const SECOND = OUTPUT.replace('.mp4', ' (2).mp4');

/** Ctrl+C a run for `asked` once it waits for segment `index`, everything before it being in. */
async function stopRange(site, index, asked, options = site.options(), { media = vod(site.base), from = provider } = {}) {
	const reached = site.hold(index);
	const listeners = process.listeners('SIGINT');
	const pending = downloadMedia(media, from, options, asked);
	await reached;
	await new Promise((resolve) => setTimeout(resolve, 100));
	pressCtrlC(listeners);
	const result = await pending;
	site.release(index);
	site.requests.length = 0;
	assert.equal(result.code, 130);
}

/** The partial files by name, each with the numbers of the segments it holds. */
const partials = (site) =>
	Object.fromEntries(
		site
			.files()
			.filter((name) => name.endsWith('.part'))
			.map((name) => [name, readFileSync(join(site.dir, name), 'utf8').replace(/(.)\1{63}/g, '$1')])
	);

test('a cut leaves the interrupted whole alone, and the whole resumes afterwards', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012' });

		const cut = await downloadMedia(vod(site.base), provider, site.options(), { from: 20, to: 40 });
		assert.equal(cut.file, join(site.dir, OUTPUT), 'the MP4 is named as ever');
		assert.deepEqual(site.files(), [OUTPUT, `${OUTPUT}.part`, `${OUTPUT}.part.state`]);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012' });

		site.requests.length = 0;
		const whole = await downloadMedia(vod(site.base), provider, site.options(), WHOLE);
		assert.equal(whole.file, join(site.dir, SECOND));
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(readFileSync(whole.file), wholeVideo());
		assert.deepEqual(site.files(), [SECOND, OUTPUT], 'no working file is left');
	});
});

/** What a run says, and its result. */
async function listening(run) {
	const quiet = process.stderr.write;
	let said = '';
	process.stderr.write = (text) => {
		said += text;
		return true;
	};
	try {
		return { result: await run(), said };
	} finally {
		process.stderr.write = quiet;
	}
}

/** Make a partial's record what version 4.22.0 and earlier wrote. */
function ageRecord(site, name) {
	const path = join(site.dir, `${name}.state`);
	const { range, quality, ...old } = readJsonFile(path);
	assert.ok(range && quality);
	writeFileSync(path, JSON.stringify(old));
}

test('a whole leaves an interrupted cut alone, and so does another cut; each resumes, with what is kept named', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const start = (asked) => listening(() => downloadMedia(vod(site.base), provider, site.options(), asked));
		await stopRange(site, 2, { from: 10, to: 40 });
		await stopRange(site, 4, { from: 30, to: null });
		await stopRange(site, 1, WHOLE);
		const all = { [`${OUTPUT}.part`]: '1', [`${OUTPUT}.2.part`]: '3', [`${OUTPUT}.3.part`]: '0' };
		assert.deepEqual(partials(site), all);

		const other = await start({ from: 0, to: 20 });
		assert.equal(other.result.code, 0);
		assert.deepEqual(partials(site), all, 'a cut that finishes takes nothing with it');
		assert.match(other.said, /Kept: an unfinished download of 00:00:10 → 00:00:40 \(64 B\) in tester - 2026-12-01 - Pipeline\.mp4\.part\. Run it again to finish it, or delete the file\./);
		assert.match(other.said, /of 00:00:30 → the end \(64 B\) in .*\.mp4\.2\.part\./);
		assert.match(other.said, /of the whole video \(64 B\) in .*\.mp4\.3\.part\./);
		rmSync(other.result.file);

		for (const [asked, wanted, left] of [
			[{ from: 30, to: null }, ['/4.ts', '/5.ts'], 2],
			[WHOLE, ['/1.ts', '/2.ts', '/3.ts', '/4.ts', '/5.ts'], 1],
			[{ from: 10, to: 40 }, ['/2.ts', '/3.ts'], 0],
		]) {
			site.requests.length = 0;
			const { result, said } = await start(asked);
			assert.equal(result.code, 0);
			assert.deepEqual(site.segmentRequests(), wanted);
			assert.equal(said.match(/Kept:/g)?.length ?? 0, left);
		}
		assert.deepEqual(site.files().filter((name) => !name.endsWith('.mp4')), []);
	});
});

test('partials of earlier versions resume under the name they have, whole and cut alike', { skip: SKIP }, async () => {
	for (const [asked, stopAt, rest] of [
		[WHOLE, 3, ['/3.ts', '/4.ts', '/5.ts']],
		[{ from: 10, to: 40 }, 2, ['/2.ts', '/3.ts']],
	]) {
		await withSite(async (site) => {
			await stopRange(site, stopAt, asked);
			ageRecord(site, `${OUTPUT}.part`);
			const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), asked));
			assert.equal(result.code, 0);
			assert.deepEqual(site.segmentRequests(), rest);
			assert.doesNotMatch(said, /Kept:/);
			assert.deepEqual(site.files(), [OUTPUT]);
		});
	}
});

test('a partial of an earlier version is not started over by another range either', { skip: SKIP }, async () => {
	const cut = { from: 10, to: 40 };
	for (const [first, stopAt, second, rest] of [
		[WHOLE, 3, cut, ['/3.ts', '/4.ts', '/5.ts']],
		[cut, 2, WHOLE, ['/2.ts', '/3.ts']],
		[cut, 2, { from: 20, to: 50 }, ['/2.ts', '/3.ts']],
	]) {
		await withSite(async (site) => {
			await stopRange(site, stopAt, first);
			ageRecord(site, `${OUTPUT}.part`);
			const before = partials(site);

			// Its record does not say what it is of, so the one that is stopped here
			// is told apart by its pieces, and the next run by its own record.
			await stopRange(site, 3, second);
			assert.deepEqual(partials(site)[`${OUTPUT}.part`], before[`${OUTPUT}.part`]);
			const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), second));
			assert.equal(result.code, 0);
			assert.ok(!site.segmentRequests().includes('/2.ts'), 'the second one resumed');
			assert.match(said, /Kept: an unfinished download of another range or quality of it/);
			assert.deepEqual(partials(site), before);

			site.requests.length = 0;
			assert.equal((await downloadMedia(vod(site.base), provider, site.options(), first)).code, 0);
			assert.deepEqual(site.segmentRequests(), rest);
			assert.deepEqual(site.files(), [SECOND, OUTPUT]);
		});
	}
});

test('the first run that finds an earlier version\'s partial is of something else says that it is kept', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		ageRecord(site, `${OUTPUT}.part`);
		const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), { from: 20, to: 40 }));
		assert.equal(result.code, 0);
		assert.equal(said.match(/Kept: an unfinished download/g)?.length, 1);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012' });
	});
});

test('an interrupted whole carries on when the video has grown, but for the last piece it then had', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 5;
		await stopRange(site, 2, WHOLE);
		site.length = 6;
		const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), WHOLE));
		assert.equal(result.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/2.ts', '/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(readFileSync(join(site.dir, OUTPUT)), wholeVideo());
		assert.doesNotMatch(said, /Kept:/);
		assert.deepEqual(site.files(), [OUTPUT]);
	});
});

test('--from 0 of a stream is the whole of it and carries on its partial', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		assert.equal((await downloadMedia(vod(site.base), provider, site.options(), { from: 0, to: null })).code, 0);
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(site.files(), [OUTPUT]);
	});
});

test('a --live recording that was not finished is kept beside a download of the same name', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		writeFileSync(join(site.dir, `${OUTPUT}.part`), 'recorded');
		writeFileSync(join(site.dir, `${OUTPUT}.part.live`), '{"version":1}');
		await stopRange(site, 3, WHOLE);
		const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), WHOLE));
		assert.equal(result.file, join(site.dir, OUTPUT));
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.match(said, /Kept: an unfinished --live recording \(8 B\) in /);
		assert.deepEqual(site.files(), [OUTPUT, `${OUTPUT}.part`, `${OUTPUT}.part.live`]);
		assert.equal(readFileSync(join(site.dir, `${OUTPUT}.part`), 'utf8'), 'recorded');
	});
});

test('a batch fetching whole videos resumes one although a cut was saved under its name since', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// A real link, which is what a batch knows the item of a saved file by.
		const media = { ...vod(site.base), id: '2345678901' };
		const twitch = { key: 'twitch', label: 'Twitch', webUrl: () => 'https://www.twitch.tv/videos/2345678901' };
		await stopRange(site, 3, WHOLE, site.options(), { media, from: twitch });
		process.env.FAKE_FFMPEG_MODE = 'mp4';
		process.env.FAKE_FFMPEG_SECONDS = '20';
		assert.equal((await downloadMedia(media, twitch, site.options(), { from: 20, to: 40 })).code, 0);
		delete process.env.FAKE_FFMPEG_MODE;
		delete process.env.FAKE_FFMPEG_SECONDS;
		site.requests.length = 0;
		const batch = { index: 1, shouldStop: () => false, idIndex: { find: () => null } };
		const result = await downloadMedia(media, twitch, site.options(), { ...WHOLE, batch });
		assert.equal(result.status, 'saved');
		assert.equal(result.file, join(site.dir, SECOND));
		assert.deepEqual(site.segmentRequests(), ['/3.ts', '/4.ts', '/5.ts']);
	});
});

test('another video with the same name keeps away from a cut stopped beside a whole', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		await stopRange(site, 3, { from: 20, to: 40 });
		const whole = await downloadMedia(vod(site.base), provider, site.options(), WHOLE);
		// Moved away once finished: only the cut's record says whose name this is.
		rmSync(whole.file);
		assert.deepEqual(site.files(), [`${OUTPUT}.2.part`, `${OUTPUT}.2.part.state`]);
		const other = await downloadMedia({ ...vod(site.base), id: 'v2' }, provider, site.options(), WHOLE);
		assert.equal(other.file, join(site.dir, `${SAME_NAME} [v2].mp4`));
		assert.deepEqual(partials(site), { [`${OUTPUT}.2.part`]: '2' });
	});
});

test('of two qualities of the whole stopped under different names, each is carried on by its own', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		// As if that had been 720p, with a cut saved since.
		const record = join(site.dir, `${OUTPUT}.part.state`);
		writeFileSync(record, JSON.stringify({ ...readJsonFile(record), quality: '720p' }));
		writeFileSync(join(site.dir, OUTPUT), 'a cut');
		await stopRange(site, 2, WHOLE);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012', [`${SECOND}.part`]: '01' });
		const { result, said } = await listening(() => downloadMedia(vod(site.base), provider, site.options(), WHOLE));
		assert.equal(result.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/2.ts', '/3.ts', '/4.ts', '/5.ts']);
		assert.match(said, /Kept: an unfinished download of the whole video/);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012' });
	});
});

test('stepping aside never lands on a .part that is not ours', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		ageRecord(site, `${OUTPUT}.part`);
		writeFileSync(join(site.dir, OUTPUT), 'a cut');
		writeFileSync(join(site.dir, `${SECOND}.part`), 'left by another program');
		assert.equal((await downloadMedia(vod(site.base), provider, site.options(), { from: 20, to: 40 })).code, 0);
		assert.deepEqual(partials(site), { [`${OUTPUT}.part`]: '012', [`${SECOND}.part`]: 'left by another program' });
	});
});

test('--split neither uses nor touches what was stopped of the same video', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE);
		await stopRange(site, 3, { from: 20, to: 40 });
		const before = partials(site);
		assert.equal((await downloadMedia(vod(site.base), provider, site.options('--split', '20s'), WHOLE)).code, 0);
		assert.deepEqual(partials(site), before);
	});
});

test('a partial under a " (2)" another run is writing to is not picked up', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		await stopRange(site, 3, WHOLE, site.options('-o', SECOND));
		// The parent of this process is alive and not this process.
		writeFileSync(join(site.dir, `${SECOND}.lock`), JSON.stringify({ pid: process.ppid }));
		assert.equal((await downloadMedia(vod(site.base), provider, site.options(), WHOLE)).code, 0);
		assert.equal(site.segmentRequests().length, SEGMENTS);
		assert.deepEqual(partials(site), { [`${SECOND}.part`]: '012' });
	});
});

test('an interrupted range carries on when the video has grown', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 5;
		await stopRange(site, 2, { from: 0, to: 40 });
		site.length = 6;
		const result = await downloadMedia(vod(site.base), provider, site.options(), { from: 0, to: 40 });
		assert.equal(result.code, 0);
		assert.deepEqual(site.segmentRequests(), ['/2.ts', '/3.ts']);
	});
});

test('a whole clip is held to its own length, not to the slack a cut is given', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const clip = { ...singleFile(site.base, 30), kind: 'clip' };
		process.env.FAKE_FFMPEG_SECONDS = '18';
		await assert.rejects(downloadMedia(clip, provider, site.options(), WHOLE), /00:00:18 of video out of 00:00:30/);
		assert.deepEqual(site.files(), []);
		process.env.FAKE_FFMPEG_SECONDS = '29.2';
		assert.equal((await downloadMedia(clip, provider, site.options(), WHOLE)).code, 0);
	});
});

test('a clip stopped in a batch leaves nothing a later batch would take for it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		process.env.FAKE_FFMPEG_MODE = 'hang';
		const clip = { ...singleFile(site.base, 30), kind: 'clip' };
		const batch = { index: 1, shouldStop: () => false, signal: null, idIndex: null, partIndex: null };
		const run = downloadMedia(clip, provider, site.options(), { ...WHOLE, batch });
		while (!site.files().includes(OUTPUT)) await new Promise((resolve) => setTimeout(resolve, 10));
		process.emit('SIGINT');
		assert.equal((await run).status, 'stopped');
		assert.deepEqual(site.files(), []);
	});
});

test('a file saved by another run after the name was settled is not written over', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// The name is shown before the questions are asked; that is when the other
		// run finishes here.
		const quiet = process.stderr.write;
		process.stderr.write = (text) => {
			if (/File: /.test(text) && !existsSync(join(site.dir, OUTPUT))) writeFileSync(join(site.dir, OUTPUT), 'theirs');
			return true;
		};
		let result;
		try {
			result = await downloadMedia(vod(site.base), provider, site.options(), WHOLE);
		} finally {
			process.stderr.write = quiet;
		}
		assert.equal(readFileSync(join(site.dir, OUTPUT), 'utf8'), 'theirs');
		assert.equal(result.file, join(site.dir, OUTPUT.replace('.mp4', ' (2).mp4')));
		assert.deepEqual(readFileSync(result.file), wholeVideo());
	});
});

test('--split with a --to past the end stops at the end, and carries on if the video gets there', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const register = join(site.dir, `${STEM}.parts.json`);
		const until = { from: null, to: 60 };
		site.length = 4;
		const shorter = { ...vod(site.base), durationSec: 40 };
		assert.equal((await downloadMedia(shorter, provider, site.options('--split', '20s'), until)).code, 0);
		assert.deepEqual(readJsonFile(register).parts.map((part) => [part.from, part.to, part.done]), [[0, 20, true], [20, 40, true]]);
		assert.ok(readJsonFile(register).complete);

		site.length = 8;
		site.requests.length = 0;
		assert.equal((await downloadMedia({ ...vod(site.base), durationSec: 80 }, provider, site.options('--split', '20s'), until)).code, 0);
		assert.deepEqual(site.segmentRequests(), ['/4.ts', '/5.ts']);
		assert.equal(readJsonFile(register).parts.at(-1).to, 60);
	});
});

test('a register whose run was killed before it said complete is completed by the next', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const register = join(site.dir, `${STEM}.parts.json`);
		const go = () => downloadMedia(vod(site.base), provider, site.options('--split', '30s'), WHOLE);
		await go();
		const { complete, ...rest } = readJsonFile(register);
		assert.equal(complete, true);
		writeFileSync(register, JSON.stringify(rest));
		site.requests.length = 0;
		assert.equal((await go()).code, 0);
		assert.deepEqual(site.segmentRequests(), []);
		assert.equal(readJsonFile(register).complete, true);
	});
});

test('--wait outlasts a stream that cannot be opened just as the channel goes live', { skip: SKIP }, async () => {
	const { waitForLive } = await import('../src/cli.js');
	await withSite(async (site) => {
		const waits = [];
		const wait = async (ms) => void waits.push(ms / 1000);
		const live = (path) => ({ kind: 'live', id: '9', channel: 'chan', masterUrl: `${site.base}${path}` });
		const from = (...answers) => ({ ...provider, getLive: async () => (answers.length > 1 ? answers.shift() : answers[0]) });

		const found = await waitForLive(from(null, live('/gone.m3u8'), live('/gone.m3u8'), live('/master.m3u8')), 'chan', { wait: true }, { wait });
		assert.equal(found.variants.length, 1);
		assert.equal(found.archive, null);
		assert.deepEqual(waits, [60, 5, 5]);

		// Already live when the command starts is no different; without --wait it is.
		waits.length = 0;
		assert.ok(await waitForLive(from(live('/gone.m3u8'), live('/master.m3u8')), 'chan', { wait: true }, { wait }));
		assert.deepEqual(waits, [5]);
		await assert.rejects(waitForLive(from(live('/gone.m3u8')), 'chan', { wait: false }, { wait }), /HTTP 404/);
	});
});

test('a clip listed as longer than the site serves it is saved, and a hole in it is not', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 4;
		site.packed = true;
		const clip = { ...vod(site.base), kind: 'clip', masterUrl: null, durationSec: 180, directUrl: `${site.base}/master.m3u8` };
		process.env.FAKE_FFMPEG_SECONDS = '20';
		await assert.rejects(downloadMedia(clip, provider, site.options(), WHOLE), /00:00:20 of video out of 00:03:00/);
		assert.deepEqual(site.files(), []);

		process.env.FAKE_FFMPEG_SECONDS = '39.9';
		const { result, said } = await listening(() => downloadMedia(clip, provider, site.options(), WHOLE));
		assert.equal(result.code, 0);
		assert.match(said, /lists this as 00:03:00 but serves only 00:00:40/);

		// The address may be the list of the pieces itself.
		const direct = { ...clip, title: 'Direct', directUrl: `${site.base}/media.m3u8` };
		assert.equal((await downloadMedia(direct, provider, site.options(), WHOLE)).code, 0);
	});
});

test('a partial that proves to be another download is not counted as room saved', { skip: SKIP || (freeSpaceBytes(tmpdir()) == null && 'free space cannot be read here') }, async () => {
	await withSite(async (site) => {
		const free = freeSpaceBytes(site.dir);
		const media = { ...vod(site.base), durationSec: Math.round((free * 0.6) / 6400) };
		// Of an earlier version, so whose it is shows only once the pieces are compared.
		const partial = join(site.dir, `${OUTPUT}.part`);
		writeFileSync(partial, '');
		truncateSync(partial, Math.round(free * 0.4));
		writeFileSync(`${partial}.state`, JSON.stringify({ version: 2, signature: '6:60:/other/0.ts', offsets: [64], item: 'test:vod:v1' }));
		await assert.rejects(downloadMedia(media, provider, site.options(), WHOLE), /Not enough free disk space/);
		assert.ok(existsSync(partial));
		assert.deepEqual(site.segmentRequests(), []);
	});
});

test('a --split past the end from before 4.23.0 is taken over with the parts it has', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const register = join(site.dir, `${STEM}.parts.json`);
		const go = () => downloadMedia(vod(site.base), provider, site.options('--split', '20s'), { from: null, to: 100 });
		await go();
		const saved = readJsonFile(register);
		const planned = [...saved.parts, { index: 4, from: 60, to: 80, done: false }, { index: 5, from: 80, to: 100, done: false }];
		const { complete, ...rest } = saved;
		writeFileSync(register, JSON.stringify({ ...rest, openEnd: false, signature: saved.signature.replace(/:60$/, ':100'), parts: planned }));
		site.requests.length = 0;
		assert.equal((await go()).file, join(site.dir, OUTPUT));
		// The stand-in's parts do not say what they hold, so the last one saved,
		// which the end may have cut short, is fetched once more. Only that one.
		assert.deepEqual(site.segmentRequests(), ['/4.ts', '/5.ts']);
		assert.equal(readJsonFile(register).parts.length, 3);
		assert.equal(readJsonFile(register).signature, saved.signature);
		assert.equal(readJsonFile(register).complete, true);
	});
});

test('Ctrl+C ends --wait also while the start of the broadcast is being looked for', { skip: SKIP }, async () => {
	const { waitForLive } = await import('../src/cli.js');
	await withSite(async (site) => {
		const live = { kind: 'live', id: '9', channel: 'chan', startTime: new Date().toISOString(), masterUrl: `${site.base}/master.m3u8` };
		let asked = 0;
		const site2 = { ...provider, getLive: async () => (asked++ ? live : null), getLiveArchive: async () => null };
		const waits = [];
		const wait = async (ms) => {
			waits.push(ms / 1000);
			if (waits.length === 3) process.emit('SIGINT');
		};
		assert.equal(await waitForLive(site2, 'chan', { wait: true, fromStart: true }, { wait }), null);
		assert.deepEqual(waits, [60, 10, 10]);
	});
});

test('a " (2)" that another run is writing under that very name is not shared', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		writeFileSync(join(site.dir, OUTPUT), 'taken');
		const second = join(site.dir, OUTPUT.replace('.mp4', ' (2).mp4'));
		writeFileSync(`${second}.lock`, JSON.stringify({ pid: process.ppid }));
		await assert.rejects(downloadMedia(vod(site.base), provider, site.options(), WHOLE), /already writing to this file/);
		assert.deepEqual(site.files().filter((name) => name.endsWith('.lock')), [`${OUTPUT.replace('.mp4', ' (2).mp4')}.lock`]);
		rmSync(`${second}.lock`);
		assert.equal((await downloadMedia(vod(site.base), provider, site.options(), WHOLE)).file, second);
		assert.ok(!site.files().some((name) => name.endsWith('.lock')));
	});
});

test('without ffmpeg nothing is fetched, asked or recorded before saying so', async () => {
	const { execFile } = await import('node:child_process');
	const cli = new URL('../src/cli.js', import.meta.url).href;
	const args = new URL('../src/args.js', import.meta.url).href;
	await withSite(async (site) => {
		const script = `
			const { downloadMedia } = await import(${JSON.stringify(cli)});
			const { parseArgs } = await import(${JSON.stringify(args)});
			const provider = { key: 'test', label: 'Test', webUrl: () => 'https://example.com/1' };
			const media = ${JSON.stringify(vod(site.base))};
			for (const extra of [[], ['--split', '20s']]) {
				const options = parseArgs(['x', '--yes', '--progress', 'none', '--dir', ${JSON.stringify(site.dir)}, ...extra]);
				await downloadMedia(media, provider, options, { from: null, to: null }).then(
					(result) => console.log('code ' + result.code),
					(error) => console.log(error.message)
				);
			}`;
		const env = { ...process.env, PATH: site.dir, Path: site.dir, FFMPEG_PATH: '', FFMPEG_BIN: join(site.dir, 'none'), ANY_DL_NO_HISTORY: '1' };
		const said = await new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', script], { env }, (error, stdout) => resolve(stdout)));
		assert.deepEqual(said.trim().split(/\r?\n/), ['No usable ffmpeg was found.', 'No usable ffmpeg was found.']);
		assert.deepEqual(site.segmentRequests(), []);
	});
});
