// A stand-in for ffmpeg, for the tests that drive a whole download offline.
//
// It understands just enough of the command line the tool builds to behave
// like a stream copy: it reads -i, -ss and -t, copies the input file to the
// output and reports a position on -progress pipe:1. It also refuses
// -reconnect for anything but an http(s) input, exactly as the real binary
// does, so a regression there fails the test instead of passing silently.
//
// Behaviour is chosen through the environment, which the child inherits:
//   FAKE_FFMPEG_MODE     copy (default) | empty | fail | segv | hang (waits
//                        for SIGINT after writing a header) | mp4 (writes
//                        a file with the length and tags, and no video)
//   FAKE_FFMPEG_SECONDS  the position to report, overriding the computed one
//   FAKE_FFMPEG_BPS      bytes per second of the input (default 6.4, so a
//                        64-byte test segment stands for 10 seconds)
//   FAKE_FFMPEG_TRACKS  the lengths of picture and sound when they come from two
//                        files, e.g. "100,40"; "100" for no sound at all
//   FAKE_FFMPEG_INPUTS   a folder the inputs are copied to, as 1, 2, ...: what
//                        ffmpeg would have read, since the tool removes them
//   FAKE_FFMPEG_LOG      a file each invocation's arguments are appended to
import { appendFileSync, copyFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { taggedMp4 } from './tagged-mp4.mjs';

const args = process.argv.slice(2);

if (args[0] === '-version') {
	process.stdout.write('ffmpeg version fake\n');
	process.exit(0);
}

if (process.env.FAKE_FFMPEG_LOG) appendFileSync(process.env.FAKE_FFMPEG_LOG, `${JSON.stringify(args)}\n`);

const valueOf = (flag) => {
	const at = args.indexOf(flag);
	return at === -1 ? null : args[at + 1];
};

const input = valueOf('-i');
const output = args.at(-1);
const mode = process.env.FAKE_FFMPEG_MODE || 'copy';

if (args.includes('-reconnect') && !/^https?:/i.test(input ?? '')) {
	process.stderr.write('Option reconnect not found.\n');
	process.exit(1);
}

if (mode === 'fail') {
	process.stderr.write(`${input}: Invalid data found when processing input\n`);
	process.exit(1);
}

if (mode === 'segv') process.kill(process.pid, 'SIGSEGV');

const progress = (seconds, size) => {
	process.stdout.write(`out_time_us=${Math.round(seconds * 1_000_000)}\ntotal_size=${size}\nspeed=10x\nprogress=end\n`);
};

if (mode === 'hang') {
	// Combining that is still under way when Ctrl+C arrives: a header written,
	// one position reported, then nothing until SIGINT, which ffmpeg answers by
	// closing the file and exiting 255.
	writeFileSync(output, Buffer.alloc(48));
	progress(1, 48);
	process.on('SIGINT', () => process.exit(255));
	setInterval(() => {}, 1_000);
	await new Promise(() => {});
}

if (mode === 'empty') {
	// What a range shorter than the gap to the next keyframe produces: a
	// container header and no frames, with exit code 0.
	writeFileSync(output, Buffer.alloc(262));
	progress(0, 262);
	process.exit(0);
}

if (process.env.FAKE_FFMPEG_INPUTS) {
	args.filter((arg, i) => args[i - 1] === '-i').forEach((path, i) => copyFileSync(path, join(process.env.FAKE_FFMPEG_INPUTS, String(i + 1))));
}

const local = input && existsSync(input);
if (local) copyFileSync(input, output);
else writeFileSync(output, 'x');

const size = statSync(output).size;
const bytesPerSecond = Number(process.env.FAKE_FFMPEG_BPS) || 6.4;
const duration = valueOf('-t');
const seek = Number(valueOf('-ss') ?? 0);
const seconds = process.env.FAKE_FFMPEG_SECONDS
	? Number(process.env.FAKE_FFMPEG_SECONDS)
	: duration != null
		? Number(duration)
		: Math.max(0, (local ? size : 0) / bytesPerSecond - seek);

if (mode === 'mp4') {
	const tags = args.flatMap((arg, i) => (args[i - 1] === '-metadata' ? [[arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]] : []));
	writeFileSync(output, taggedMp4({ ...Object.fromEntries(tags), durationSec: seconds }));
}

// Picture and sound from two files: an MP4 with both tracks in it.
if (args.includes('1:a:0')) {
	const [vide, soun] = (process.env.FAKE_FFMPEG_TRACKS ?? `${seconds},${seconds}`).split(',').map(Number);
	writeFileSync(output, taggedMp4({ durationSec: seconds, tracks: { vide, ...(soun != null && { soun }) } }));
}

progress(seconds, size);
