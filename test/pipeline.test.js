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
const mediaPlaylist = (length) => [
	'#EXTM3U',
	'#EXT-X-VERSION:3',
	'#EXT-X-TARGETDURATION:10',
	'#EXT-X-MEDIA-SEQUENCE:0',
	...Array.from({ length }, (_, i) => `#EXTINF:10.000,\n${i}.ts`),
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
		if (request.url === '/media.m3u8') return response.end(mediaPlaylist(site.length));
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
		writeFileSync(`${partial}.state`, JSON.stringify({ version: 1, item: 'test:vod:v1' }));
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
