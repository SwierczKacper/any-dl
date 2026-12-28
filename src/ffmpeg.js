import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFfmetadata } from './chapters.js';
import { hideFragmentIndex } from './join.js';
import { readMp4Tracks } from './mp4tags.js';
import { formatQuality, formatStretch } from './stretch.js';
import { formatDate } from './ui.js';
import { UserFacingError } from './util.js';

let cachedFfmpegPath;
let usingBundledFfmpeg = false;

/**
 * ffmpeg-static is an optional dependency, so this resolves to null whenever it
 * was skipped (`npm install --omit=optional`) or never installed at all.
 * Required synchronously because the whole detection path is synchronous.
 */
function bundledFfmpeg() {
	try {
		const path = createRequire(import.meta.url)('ffmpeg-static');
		return typeof path === 'string' && path ? path : null;
	} catch {
		return null;
	}
}

/**
 * Detection order: FFMPEG_PATH, then whatever is on PATH, then the bundled
 * build. A system ffmpeg is preferred deliberately — the static builds crash on
 * some systems (WSL2 in particular), so they are the last resort, not the first.
 */
export function findFfmpeg() {
	if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;

	const bundled = bundledFfmpeg();
	const candidates = [process.env.FFMPEG_PATH, 'ffmpeg', bundled].filter(Boolean);

	for (const candidate of candidates) {
		const probe = spawnSync(candidate, ['-version'], { stdio: 'ignore' });
		if (probe.status === 0) {
			cachedFfmpegPath = candidate;
			// Compared against the bundled path itself, not inferred from which
			// slot it came out of: FFMPEG_PATH may well point at the bundled
			// binary, and that is still the bundled binary.
			usingBundledFfmpeg = candidate === bundled;
			return cachedFfmpegPath;
		}
	}

	cachedFfmpegPath = null;
	return cachedFfmpegPath;
}

/** True when the binary in use is the bundled one rather than a system install. */
export function isUsingBundledFfmpeg() {
	findFfmpeg();
	return usingBundledFfmpeg;
}

export function requireFfmpeg() {
	const ffmpegPath = findFfmpeg();
	if (ffmpegPath) return ffmpegPath;

	throw new UserFacingError(
		'No usable ffmpeg was found.',
		[
			'Install it, e.g.  sudo apt install ffmpeg   (Debian/Ubuntu)',
			'                  brew install ffmpeg       (macOS)',
			'                  winget install ffmpeg     (Windows)',
			'or let npm supply one:  npm install ffmpeg-static',
			process.platform === 'win32'
				? 'or point the tool at a binary:  $env:FFMPEG_PATH = "C:\\path\\to\\ffmpeg.exe"   (PowerShell)'
				: 'or point the tool at a binary:  export FFMPEG_PATH=/path/to/ffmpeg',
		].join('\n  ')
	);
}

/** Parse the key=value blocks emitted by `ffmpeg -progress pipe:1`. */
function parseProgressChunk(text) {
	const stats = {};
	for (const line of text.split(/\r?\n/)) {
		const eq = line.indexOf('=');
		if (eq === -1) continue;
		stats[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
	}
	return stats;
}

/**
 * The details written into the MP4 itself, so a file moved out of its folder
 * still says what it is: title, channel, the day it was streamed and the page it
 * came from. ffmpeg maps these onto the MP4 tags players show (title, artist,
 * date, comment). A part of a split download says which part it is, and a part
 * cut at a chapter also says which game it holds.
 *
 * `stretch` is the part of the video the file holds (see stretch.js). It goes
 * into the description, which ffmpeg writes to MP4 without any muxer option and
 * players show, if at all, as a line about the video. A tag of our own would
 * need `-movflags use_metadata_tags`, which writes every tag in another form that
 * most players do not read. `quality`, the name of the quality, goes into the
 * keywords for the same reasons.
 */
export function fileMetadata({ title, channel, startTime, webUrl, part = null, parts = null, chapter = null, stretch = null, quality = null }) {
	// The same calendar day the file name carries: both are read in local time,
	// so a stream that started at 23:30 UTC is not dated a day apart from its name.
	const date = startTime ? formatDate(startTime).slice(0, 10) : null;
	const which = chapter ? `part ${part}/${parts}: ${chapter}` : `part ${part}/${parts}`;
	return {
		title: part && parts ? `${title ?? ''} (${which})`.trim() : title,
		artist: channel,
		date: /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? date : null,
		comment: webUrl,
		...(stretch && { description: formatStretch(stretch) }),
		...(quality && { keywords: formatQuality(quality) }),
	};
}

const HTTP_READ_TIMEOUT_US = 30_000_000;

// How long ffmpeg reading over HTTP may go without writing anything before it
// is stopped. The read timeout above turns a stall into a reconnect, but a
// server that accepts every reconnect and then sends nothing again would keep
// that going for ever; this ends it with an error instead. Local inputs — the
// assembled pieces — are not watched: they cannot stall.
const HTTP_STALL_MS = 120_000;
// After being asked to stop, how long ffmpeg gets before it is killed outright.
const STALL_KILL_GRACE_MS = 10_000;

function httpStallMs() {
	const value = Number(process.env.ANY_DL_FFMPEG_STALL_MS);
	return process.env.ANY_DL_FFMPEG_STALL_MS && Number.isFinite(value) && value > 0 ? value : HTTP_STALL_MS;
}

function statOrNull(path) {
	try {
		const { size, mtimeMs } = statSync(path);
		return { size, mtimeMs };
	} catch {
		return null;
	}
}

/** Exported so the argument construction — notably the --from/--to maths — is testable. */
export function buildArgs({ url, sound = null, soundFrom = null, output, from, to, faststart, metadata, chaptersFile = null }) {
	const args = ['-hide_banner', '-loglevel', 'error'];

	// Long VODs are streamed over HTTP for hours; survive transient drops. These
	// belong to the HTTP protocol handler — ffmpeg rejects them outright for any
	// other input, so only add them when the source really is a URL.
	if (/^https?:/i.test(url)) {
		args.push(
			'-reconnect', '1',
			'-reconnect_streamed', '1',
			'-reconnect_delay_max', '10',
			// Reconnecting only follows an error. A connection that simply stops
			// sending is not one, and ffmpeg waited on it forever; with a read
			// timeout the silence becomes an error, and the reconnect above picks
			// the file up where it stopped. In microseconds.
			'-rw_timeout', String(HTTP_READ_TIMEOUT_US)
		);
	}

	// Placed before -i so ffmpeg seeks instead of decoding through the skipped part.
	if (from != null && !sound) args.push('-ss', String(from));

	// Picture and sound in two files. ffmpeg would move each to begin at zero by
	// itself, and sound begins a little before zero, with the encoder's warm-up:
	// it would end up a tenth of a second late. -copyts keeps the times as they
	// are. The streams are named so that a missing one is an error, not a silent
	// video.
	//
	// A cut of the two is not a seek: the picture file begins with the keyframe
	// before the cut, and moving the times back by `from` puts what comes before it
	// below zero, which the MP4 then says to skip. Only the sound is sought in, to
	// that keyframe, so that a player that skips nothing still has the two
	// together. That position is one in the video, not counted from the first
	// fragment there is, which is what -seek_timestamp says.
	if (sound) args.push('-copyts');
	const shift = sound && from != null ? ['-itsoffset', String(-from)] : [];

	args.push(...shift, '-i', url);
	if (sound) args.push(...shift, ...(soundFrom != null ? ['-seek_timestamp', '1', '-ss', String(soundFrom)] : []), '-i', sound);

	// Chapters come in as a second input holding no streams, only an FFMETADATA
	// document. Having no streams, it leaves ffmpeg's own choice of video and
	// audio exactly as it was, and -map_chapters takes the chapters from it
	// instead of from the source. It must come straight after the other inputs:
	// options apply to the file that follows them, and anything later in the
	// list — -t in particular — would otherwise be read as belonging to it.
	if (chaptersFile) args.push('-f', 'ffmetadata', '-i', chaptersFile, '-map_chapters', sound ? '2' : '1');

	if (sound) args.push('-map', '0:v:0', '-map', '1:a:0');

	if (to != null) args.push('-t', String(to - (from ?? 0)));

	// Stream copy: no re-encoding, so this is limited by network, not CPU.
	args.push('-c', 'copy');
	if (faststart) args.push('-movflags', '+faststart');

	for (const [key, value] of Object.entries(metadata ?? {})) {
		if (value != null && value !== '') args.push('-metadata', `${key}=${value}`);
	}

	args.push('-progress', 'pipe:1', '-nostats', '-y', output);

	return args;
}

/**
 * Run ffmpeg and report progress. Resolves once the file is written.
 *
 * onProgress receives { seconds, bytes, speed, ratio } where ratio is null
 * when the total duration is unknown.
 *
 * `sound` is a second local file whose sound goes with the picture of `url`,
 * local as well. For a cut of the two, each holds only the fragments around it, and
 * `soundFrom` is where the picture's begin.
 */
export async function download({ url, sound = null, soundFrom = null, output, durationSec, from, to, faststart = false, metadata, chapters, onProgress }) {
	const ffmpegPath = requireFfmpeg();

	// The chapters file lives in its own temporary folder rather than beside the
	// output, so an interrupted run leaves nothing next to the user's videos.
	let chaptersDir = null;
	let chaptersFile = null;
	if (chapters?.length) {
		chaptersDir = mkdtempSync(join(tmpdir(), 'any-dl-'));
		chaptersFile = join(chaptersDir, 'chapters.txt');
		writeFileSync(chaptersFile, buildFfmetadata(chapters));
	}

	const hidden = [];
	try {
		if (sound) hidden.push(hideFragmentIndex(sound, { always: soundFrom != null }));
		if (soundFrom != null) hidden.push(hideFragmentIndex(url, { always: true }));
		const result = await runFfmpeg({ ffmpegPath, url, sound, soundFrom, output, durationSec, from, to, faststart, metadata, chaptersFile, onProgress });
		// With -copyts, ffmpeg counts the position it reports from the first one it
		// had to report, and a join over before that comes out as 0. The file knows.
		if (sound && !result.interrupted) result.seconds = Math.max(0, ...(readMp4Tracks(output) ?? []).map(({ seconds }) => seconds ?? 0));
		return result;
	} finally {
		for (const putBack of hidden) putBack?.();
		if (chaptersDir) rmSync(chaptersDir, { recursive: true, force: true });
	}
}

// How long a Windows ffmpeg gets to act on "q" before it is ended outright. It
// reads the key between packets, so a read stuck on the network can delay it.
const WINDOWS_STOP_GRACE_MS = 15_000;

/** What ffmpeg's stdin is: a pipe on Windows, where it carries the stop key. */
export function ffmpegStdin(platform = process.platform) {
	return platform === 'win32' ? 'pipe' : 'ignore';
}

/**
 * Ask a running ffmpeg to stop and finish the file it is writing, so a partial
 * MP4 still gets its index and plays.
 *
 * On Linux and macOS that is SIGINT. Windows has no signals: kill() there is
 * TerminateProcess whatever signal is named, which cuts ffmpeg off before it
 * writes the index — and when Ctrl+C was typed in a console, ffmpeg has already
 * received it itself and is busy finishing when the kill lands. ffmpeg also
 * reads its keyboard from stdin, and "q" there stops it the way Ctrl+C does, so
 * on Windows that is what it is sent instead. Returns a function that cancels
 * the fallback timer.
 */
export function stopFfmpeg(child, platform = process.platform, graceMs = WINDOWS_STOP_GRACE_MS) {
	if (platform !== 'win32') {
		child.kill('SIGINT');
		return () => {};
	}

	if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
		// It may already be gone — a console Ctrl+C reaches it directly.
		child.stdin.on('error', () => {});
		child.stdin.end('q');
	}
	const timer = setTimeout(() => child.kill(), graceMs);
	timer.unref?.();
	return () => clearTimeout(timer);
}

function runFfmpeg({ ffmpegPath, url, sound, soundFrom, output, durationSec, from, to, faststart, metadata, chaptersFile, onProgress }) {
	const args = buildArgs({ url, sound, soundFrom, output, from, to, faststart, metadata, chaptersFile });

	const expectedDuration =
		to != null ? to - (from ?? 0) : durationSec != null ? durationSec - (from ?? 0) : null;

	return new Promise((resolve, reject) => {
		const before = statOrNull(output);
		const child = spawn(ffmpegPath, args, { stdio: [ffmpegStdin(), 'pipe', 'pipe'] });

		let stderrTail = [];
		let interrupted = false;
		let cancelStop = () => {};
		// Last position ffmpeg reported, so the caller can tell an empty result
		// from a real one — ffmpeg exits 0 either way.
		let writtenSeconds = 0;

		// Ctrl+C: ask ffmpeg to finalise the container so the partial file stays playable.
		const onSigint = () => {
			interrupted = true;
			const previous = cancelStop;
			const cancel = stopFfmpeg(child);
			cancelStop = () => {
				previous();
				cancel();
			};
		};
		process.on('SIGINT', onSigint);

		// Watching an HTTP input for silence. "Moving" is the position or the size
		// growing: ffmpeg reports nothing at all while it is blocked on a read.
		let stalled = false;
		let lastMove = Date.now();
		let lastSize = -1;
		let killTimer = null;
		const stallMs = httpStallMs();
		const watchdog = /^https?:/i.test(url)
			? setInterval(() => {
					if (stalled || interrupted || Date.now() - lastMove < stallMs) return;
					stalled = true;
					const previous = cancelStop;
					const cancel = stopFfmpeg(child);
					cancelStop = () => {
						previous();
						cancel();
					};
					killTimer = setTimeout(() => child.kill('SIGKILL'), STALL_KILL_GRACE_MS);
					killTimer.unref?.();
				}, Math.min(1000, Math.max(stallMs / 4, 10)))
			: null;
		watchdog?.unref?.();
		const stopWatching = () => {
			clearInterval(watchdog);
			clearTimeout(killTimer);
		};

		child.stdout.on('data', (chunk) => {
			const stats = parseProgressChunk(chunk.toString());
			const size = Number(stats.total_size);
			if (Number.isFinite(size) && size > lastSize) {
				lastSize = size;
				lastMove = Date.now();
			}
			const microseconds = Number(stats.out_time_us ?? stats.out_time_ms);
			if (!Number.isFinite(microseconds)) return;
			if (microseconds / 1_000_000 > writtenSeconds) lastMove = Date.now();

			const seconds = microseconds / 1_000_000;
			writtenSeconds = Math.max(writtenSeconds, seconds);

			if (!onProgress) return;
			onProgress({
				seconds,
				bytes: Number(stats.total_size) || 0,
				speed: parseFloat(stats.speed) || 0,
				ratio: expectedDuration ? Math.min(seconds / expectedDuration, 1) : null,
			});
		});

		child.stderr.on('data', (chunk) => {
			stderrTail.push(chunk.toString());
			if (stderrTail.length > 20) stderrTail = stderrTail.slice(-20);
		});

		child.on('error', (err) => {
			process.off('SIGINT', onSigint);
			stopWatching();
			cancelStop();
			reject(new UserFacingError(`Could not run ffmpeg: ${err.message}`));
		});

		child.on('close', (code, signal) => {
			process.off('SIGINT', onSigint);
			stopWatching();
			cancelStop();

			// A failed run's output is not the video, whatever its length: left under
			// the final name, a later --batch would take it for a finished download.
			// Only what this run wrote is removed — never a file it did not touch.
			const discardOutput = () => {
				const after = statOrNull(output);
				if (after && (!before || after.size !== before.size || after.mtimeMs !== before.mtimeMs)) rmSync(output, { force: true });
			};

			if (stalled && !interrupted) {
				discardOutput();
				reject(
					new UserFacingError(
						`The download stopped: nothing arrived for ${Math.round(stallMs / 1000)} s, even after reconnecting.`,
						'The server stopped sending. Nothing was saved; run the same command again.'
					)
				);
				return;
			}

			if (interrupted) {
				resolve({ output, interrupted: true, seconds: writtenSeconds });
				return;
			}
			// Some versions exit 0 when the disk fills up while the index of the MP4 is
			// written, which comes last: all the video is there, and nothing plays it.
			const unfinished = code === 0 && /Error writing trailer|No space left on device/i.test(stderrTail.join(''));
			if (code === 0 && !unfinished) {
				resolve({ output, interrupted: false, seconds: writtenSeconds });
				return;
			}

			discardOutput();
			const detail = stderrTail.join('').trim().split('\n').slice(-5).join('\n  ');

			// The prebuilt static binaries segfault on some kernels — WSL2 most
			// notably — where a distribution build runs fine.
			if (signal === 'SIGSEGV' && isUsingBundledFfmpeg()) {
				reject(
					new UserFacingError(
						'The bundled ffmpeg crashed (segmentation fault).',
						'This build is known to fail on some systems, WSL2 among them. Install your system ffmpeg — it is preferred automatically:  sudo apt install ffmpeg'
					)
				);
				return;
			}

			reject(
				new UserFacingError(
					signal ? `ffmpeg was killed by ${signal}.` : unfinished ? 'ffmpeg could not finish the MP4.' : `ffmpeg failed (exit code ${code}).`,
					detail || undefined
				)
			);
		});
	});
}

/**
 * How much shorter than its input a remux may legitimately come out.
 *
 * ffmpeg reports the last timestamp it wrote, which trails the true end of the
 * output by a packet or two, and a trim lands on a keyframe rather than exactly
 * where it was asked to. A few seconds of slack covers both.
 */
const REMUX_TOLERANCE_SECONDS = 15;
const REMUX_TOLERANCE_RATIO = 0.01;

/**
 * Whether a remux wrote materially less video than it was given.
 *
 * `-c copy` is a byte shuffle: the output holds what the input held, so a
 * shorter result means the input was not all there when ffmpeg read it. Worth
 * checking because ffmpeg exits 0 on a short read — a concurrent run truncating
 * the pieces mid-remux produced a part missing half an hour of video and
 * reported success, with the length as the only trace.
 *
 * `exact` is for a cut out of the middle of a video read straight from its
 * address: there is more after it, so no listing can be to blame.
 */
export function remuxFellShort(writtenSeconds, expectedSeconds, { exact = false } = {}) {
	if (!(expectedSeconds > 0)) return false;
	const tolerance = exact ? Math.min(2, expectedSeconds / 2) : Math.max(REMUX_TOLERANCE_SECONDS, expectedSeconds * REMUX_TOLERANCE_RATIO);
	return (writtenSeconds ?? 0) + tolerance < expectedSeconds;
}
