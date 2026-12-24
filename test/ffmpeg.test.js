import assert from 'node:assert/strict';
import test from 'node:test';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import {
	buildArgs,
	download,
	ffmpegStdin,
	fileMetadata,
	findFfmpeg,
	isUsingBundledFfmpeg,
	remuxFellShort,
	stopFfmpeg,
} from '../src/ffmpeg.js';

const BASE = { url: 'https://cdn.example.com/playlist.m3u8', output: 'out.mp4' };

/** Read the value that follows a flag, so tests don't depend on argument order. */
function valueAfter(args, flag) {
	const index = args.indexOf(flag);
	return index === -1 ? undefined : args[index + 1];
}

test('buildArgs stream-copies instead of re-encoding', () => {
	const args = buildArgs(BASE);
	assert.equal(valueAfter(args, '-c'), 'copy');
});

test('buildArgs writes the output path last', () => {
	const args = buildArgs(BASE);
	assert.equal(args.at(-1), 'out.mp4');
});

test('buildArgs asks ffmpeg for machine-readable progress', () => {
	const args = buildArgs(BASE);
	assert.equal(valueAfter(args, '-progress'), 'pipe:1');
	assert.ok(args.includes('-nostats'));
});

test('buildArgs enables reconnects for long downloads', () => {
	const args = buildArgs(BASE);
	assert.equal(valueAfter(args, '-reconnect'), '1');
	assert.equal(valueAfter(args, '-reconnect_delay_max'), '10');
});

test('buildArgs puts -ss before -i so seeking is fast', () => {
	const args = buildArgs({ ...BASE, from: 3600 });
	assert.ok(args.indexOf('-ss') < args.indexOf('-i'), '-ss must precede -i');
	assert.equal(valueAfter(args, '-ss'), '3600');
});

test('buildArgs converts an end position into a duration', () => {
	// --from 01:00:00 --to 01:15:00 is a 900 second slice.
	const args = buildArgs({ ...BASE, from: 3600, to: 4500 });
	assert.equal(valueAfter(args, '-t'), '900');
});

test('buildArgs treats --to without --from as a duration from the start', () => {
	const args = buildArgs({ ...BASE, to: 20 });
	assert.equal(valueAfter(args, '-t'), '20');
	assert.ok(!args.includes('-ss'));
});

test('buildArgs omits trimming flags when no range is given', () => {
	const args = buildArgs(BASE);
	assert.ok(!args.includes('-ss'));
	assert.ok(!args.includes('-t'));
});

test('buildArgs only adds faststart when asked', () => {
	assert.ok(!buildArgs(BASE).includes('-movflags'));
	assert.equal(valueAfter(buildArgs({ ...BASE, faststart: true }), '-movflags'), '+faststart');
});

// The empty-output bug lived here: ffmpeg exits 0 having written only a
// container header, so the caller needs the reported position to tell the
// difference. These run against a locally generated file — no network.
const FFMPEG = findFfmpeg();
const SKIP_INTEGRATION = FFMPEG ? false : 'requires ffmpeg on PATH';

/** A temporary folder removed when the test ends, however it ends: early returns included. */
function scratchDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-ffmpeg-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeSampleVideo(dir) {
	const path = join(dir, 'sample.mp4');
	const result = spawnSync(
		FFMPEG,
		['-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=10', '-c:v', 'mpeg4', path],
		{ stdio: 'ignore' }
	);
	return result.status === 0 ? path : null;
}

test('download reports how much it actually wrote', { skip: SKIP_INTEGRATION, timeout: 60_000 }, async (t) => {
	const dir = scratchDir(t);
	const source = makeSampleVideo(dir);
	if (!source) return; // this ffmpeg build cannot produce the fixture

	const result = await download({ url: source, output: join(dir, 'out.mp4') });

	assert.equal(result.interrupted, false);
	assert.ok(result.seconds > 2.5, `expected roughly 3 seconds, got ${result.seconds}`);
});

/** The chapters ffmpeg reads back from a file, as "start-end title" in seconds. */
function readChapters(path) {
	const probe = spawnSync(FFMPEG, ['-hide_banner', '-i', path], { encoding: 'utf8' });
	const lines = probe.stderr.split('\n');
	const chapters = [];
	lines.forEach((line, i) => {
		const match = line.match(/Chapter #\d+:\d+: start ([\d.]+), end ([\d.]+)/);
		if (!match) return;
		const title = (lines.slice(i + 1, i + 4).find((next) => /^\s+title\s+:/.test(next)) ?? '').split(':').slice(1).join(':').trim();
		chapters.push(`${Number(match[1])}-${Number(match[2])} ${title}`);
	});
	return chapters;
}

test('download writes the chapters it is given into the file', { skip: SKIP_INTEGRATION, timeout: 60_000 }, async (t) => {
	const dir = scratchDir(t);
	const source = makeSampleVideo(dir);
	if (!source) return;

	const output = join(dir, 'chapters.mp4');
	const result = await download({
		url: source,
		output,
		metadata: { title: 'A stream' },
		chapters: [
			{ title: 'Warm-up; #1', startSec: 0, durationSec: 1 },
			{ title: 'Main = game', startSec: 1, durationSec: 2 },
		],
	});

	assert.ok(result.seconds > 2.5);
	assert.deepEqual(readChapters(output), ['0-1 Warm-up; #1', '1-3 Main = game']);
});

test('download leaves the chapters out when there are none', { skip: SKIP_INTEGRATION, timeout: 60_000 }, async (t) => {
	const dir = scratchDir(t);
	const source = makeSampleVideo(dir);
	if (!source) return;

	const output = join(dir, 'plain.mp4');
	await download({ url: source, output, chapters: [] });

	assert.deepEqual(readChapters(output), []);
});

test('buildArgs reads chapters from a second input placed before the output options', () => {
	const args = buildArgs({ ...BASE, from: 10, to: 70, chaptersFile: '/tmp/x/chapters.txt' });

	const second = args.lastIndexOf('-i');
	assert.equal(args[second + 1], '/tmp/x/chapters.txt');
	assert.equal(args[second - 1], 'ffmetadata');
	assert.equal(valueAfter(args, '-map_chapters'), '1');
	// -t after the chapters input, or ffmpeg would read it as that input's option.
	assert.ok(args.indexOf('-t') > second);
	// -ss stays attached to the video, not the chapters.
	assert.ok(args.indexOf('-ss') < args.indexOf('-i'));
});

test('buildArgs adds no chapters input without a chapters file', () => {
	const args = buildArgs(BASE);
	assert.equal(args.filter((arg) => arg === '-i').length, 1);
	assert.ok(!args.includes('-map_chapters'));
});

test('download reports ~0 seconds when the range yields no frames', { skip: SKIP_INTEGRATION, timeout: 60_000 }, async (t) => {
	const dir = scratchDir(t);
	const source = makeSampleVideo(dir);
	if (!source) return;

	// Starts past the end of the clip, so nothing can be copied.
	const result = await download({ url: source, output: join(dir, 'empty.mp4'), from: 30, to: 33 });

	assert.ok(result.seconds < 0.1, `expected an empty result, got ${result.seconds}`);
});

/** A stand-in child process that records how it was asked to stop. */
function fakeChild() {
	const calls = [];
	const stdin = {
		destroyed: false,
		writableEnded: false,
		on() {},
		end(data) {
			calls.push(['stdin', data]);
			this.writableEnded = true;
		},
	};
	return { calls, stdin, kill: (signal) => calls.push(['kill', signal]) };
}

test('ffmpeg is stopped with SIGINT outside Windows and gets no stdin', () => {
	const child = fakeChild();
	stopFfmpeg(child, 'linux')();
	assert.deepEqual(child.calls, [['kill', 'SIGINT']]);
	assert.equal(ffmpegStdin('linux'), 'ignore');
	assert.equal(ffmpegStdin('darwin'), 'ignore');
});

test('on Windows ffmpeg is sent "q" instead of being killed, which would lose the index', () => {
	const child = fakeChild();
	const cancel = stopFfmpeg(child, 'win32', 10_000);
	cancel();
	assert.deepEqual(child.calls, [['stdin', 'q']]);
	assert.equal(ffmpegStdin('win32'), 'pipe');

	// A second Ctrl+C does not write to a stdin that is already closed.
	stopFfmpeg(child, 'win32', 10_000)();
	assert.deepEqual(child.calls, [['stdin', 'q']]);
});

test('on Windows an ffmpeg that ignores "q" is ended after the grace period', async () => {
	const child = fakeChild();
	stopFfmpeg(child, 'win32', 5);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(child.calls, [['stdin', 'q'], ['kill', undefined]]);
});

/** The length ffmpeg reads back from a file, or null when it cannot open it. */
function readDuration(path) {
	const probe = spawnSync(FFMPEG, ['-hide_banner', '-i', path], { encoding: 'utf8' });
	const match = probe.stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
	return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

test('Ctrl+C during a download leaves a playable file', { skip: SKIP_INTEGRATION, timeout: 60_000 }, async (t) => {
	const dir = scratchDir(t);
	const source = join(dir, 'source.ts');
	const made = spawnSync(
		FFMPEG,
		['-y', '-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=10', '-c:v', 'mpeg4', '-f', 'mpegts', source],
		{ stdio: 'ignore' }
	);
	if (made.status !== 0) return; // this ffmpeg build cannot produce the fixture

	// Served in small slices so the copy is still running when Ctrl+C arrives.
	const data = readFileSync(source);
	const server = createServer((request, response) => {
		response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': data.length });
		let offset = 0;
		const timer = setInterval(() => {
			if (offset >= data.length || response.destroyed) {
				clearInterval(timer);
				response.end();
				return;
			}
			response.write(data.subarray(offset, offset + 8192));
			offset += 8192;
		}, 40);
		response.on('close', () => clearInterval(timer));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

	try {
		const output = join(dir, 'out.mp4');
		let sent = false;
		const result = await download({
			url: `http://127.0.0.1:${server.address().port}/source.ts`,
			output,
			onProgress: ({ seconds }) => {
				if (sent || seconds < 1) return;
				sent = true;
				// What a Ctrl+C in the terminal delivers to this process.
				process.emit('SIGINT', 'SIGINT');
			},
		});

		assert.equal(result.interrupted, true);
		const duration = readDuration(output);
		assert.ok(duration > 0 && duration < 20, `expected a playable partial file, got ${duration}`);
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	}
});

test('buildArgs omits reconnect flags for non-HTTP inputs', () => {
	// ffmpeg rejects these outright for the file protocol: "Option reconnect not found."
	const args = buildArgs({ url: '/tmp/local.mp4', output: 'out.mp4' });
	assert.ok(!args.includes('-reconnect'));
	assert.ok(!args.includes('-reconnect_delay_max'));
});

test('findFfmpeg prefers a system ffmpeg over the bundled build', { skip: SKIP_INTEGRATION }, () => {
	// The bundled static builds crash on some systems, so they must never win
	// when a distribution build is available.
	assert.equal(findFfmpeg(), 'ffmpeg');
	assert.equal(isUsingBundledFfmpeg(), false);
});

/**
 * Detection caches its answer in module scope, so a second question in this
 * process gets the first answer. A child process is the honest way to ask again
 * under a different environment.
 */
function detectWith(env) {
	// An absolute URL, so the child does not depend on the working directory
	// the runner happened to start in.
	const moduleUrl = new URL('../src/ffmpeg.js', import.meta.url).href;
	const probe = spawnSync(
		process.execPath,
		['-e', `import('${moduleUrl}').then((m) => console.log(m.findFfmpeg(), m.isUsingBundledFfmpeg()))`],
		{ env: { ...process.env, ...env }, encoding: 'utf8' }
	);
	const [path, bundled] = probe.stdout.trim().split(' ');
	return { path, bundled: bundled === 'true' };
}

const BUNDLED_PATH = (() => {
	try {
		return createRequire(import.meta.url)('ffmpeg-static');
	} catch {
		return null;
	}
})();

// Skipped where the bundled build was not installed, and where it was but does
// not run — which is the whole reason it is the last resort.
const SKIP_BUNDLED =
	BUNDLED_PATH && spawnSync(BUNDLED_PATH, ['-version'], { stdio: 'ignore' }).status === 0
		? false
		: 'requires a runnable bundled ffmpeg';

test('the bundled build is recognised even when FFMPEG_PATH points at it', { skip: SKIP_BUNDLED }, () => {
	// It is the same binary with the same crash, so the segfault hint has to
	// appear for it. Inferring "not bundled" from the slot it was found in got
	// this wrong and left the user with a bare "killed by SIGSEGV".
	const { path, bundled } = detectWith({ FFMPEG_PATH: BUNDLED_PATH });
	assert.equal(path, BUNDLED_PATH);
	assert.equal(bundled, true);
});

test('a system ffmpeg is not mistaken for the bundled one', { skip: SKIP_INTEGRATION }, () => {
	const { bundled } = detectWith({ FFMPEG_PATH: '' });
	assert.equal(bundled, false);
});

test('findFfmpeg returns something runnable', { skip: SKIP_INTEGRATION }, () => {
	const probe = spawnSync(findFfmpeg(), ['-version'], { stdio: 'ignore' });
	assert.equal(probe.status, 0);
});

test('remuxFellShort accepts the slack a stream copy really has', () => {
	// ffmpeg reports the last timestamp it wrote, a packet or two behind the end.
	assert.equal(remuxFellShort(4891, 4891), false);
	assert.equal(remuxFellShort(4889.4, 4891), false);
	// Longer than asked for is normal: segment boundaries do not land on the range.
	assert.equal(remuxFellShort(4900, 4891), false);
	// Nothing to compare against is nothing to object to.
	assert.equal(remuxFellShort(10, 0), false);
	assert.equal(remuxFellShort(10, null), false);
});

test('remuxFellShort catches a part truncated mid-remux', () => {
	// The real case: a register said 01:21:31 and the file held 00:48:58, because
	// a second run deleted the pieces while ffmpeg was still reading them.
	assert.equal(remuxFellShort(2938, 4891), true);
	assert.equal(remuxFellShort(0, 4891), true);
	// The tolerance scales, but never below a floor that short ranges need.
	assert.equal(remuxFellShort(100, 120), true);
	assert.equal(remuxFellShort(110, 120), false);
});

test('buildArgs writes the metadata it is given and skips empty values', () => {
	const args = buildArgs({ ...BASE, metadata: { title: 'Day 4', artist: 'xmerghani', date: null, comment: '' } });
	const pairs = args.flatMap((arg, i) => (arg === '-metadata' ? [args[i + 1]] : []));
	assert.deepEqual(pairs, ['title=Day 4', 'artist=xmerghani']);
	// Before the output, or ffmpeg would treat them as options for nothing.
	assert.ok(args.indexOf('-metadata') < args.indexOf('out.mp4'));
});

test('fileMetadata dates a file by the same local day its name carries', () => {
	// The time zone is fixed per process, so a child with its own TZ is the only
	// way to see this on a CI runner that lives in UTC.
	const script = `
		const { fileMetadata } = await import(${JSON.stringify(new URL('../src/ffmpeg.js', import.meta.url).href)});
		const { buildFilename } = await import(${JSON.stringify(new URL('../src/naming.js', import.meta.url).href)});
		const media = { title: 'late', channel: 'x', startTime: '2026-08-07T23:30:00Z' };
		process.stdout.write(JSON.stringify([fileMetadata(media).date, buildFilename(media)]));
	`;
	const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		env: { ...process.env, TZ: 'Europe/Warsaw' },
		encoding: 'utf8',
	});
	const [date, name] = JSON.parse(out);
	assert.equal(name, 'x - 2026-08-08 - late.mp4');
	assert.equal(date, '2026-08-08');
});

test('fileMetadata names the title, channel, stream day and source page', () => {
	assert.deepEqual(
		fileMetadata({ title: 'GTA VI', channel: 'xmerghani', startTime: '2026-11-21T12:00:00Z', webUrl: 'https://kick.com/x/videos/1' }),
		{ title: 'GTA VI', artist: 'xmerghani', date: '2026-11-21', comment: 'https://kick.com/x/videos/1' }
	);
	assert.equal(fileMetadata({ title: 'GTA VI', part: 3, parts: 21 }).title, 'GTA VI (part 3/21)');
	assert.equal(fileMetadata({ title: 'GTA VI', part: 3, parts: 21, chapter: null }).title, 'GTA VI (part 3/21)');
	// A part cut at a chapter names the game it holds.
	assert.equal(fileMetadata({ title: 'forknife', part: 2, parts: 2, chapter: 'Exodus' }).title, 'forknife (part 2/2: Exodus)');
	assert.equal(fileMetadata({ title: 'x', startTime: null }).date, null);
});
