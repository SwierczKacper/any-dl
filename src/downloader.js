import { setMaxListeners } from 'node:events';
import { createWriteStream } from 'node:fs';
import { open, rm, stat, writeFile, readFile, truncate } from 'node:fs/promises';
import { bodyLimit, declaredLength, oversizeMessage, USER_AGENT } from './http.js';
import { renameOver } from './parts.js';
import { sameMap } from './segments.js';
import { timecode } from './stretch.js';
import { formatDuration } from './ui.js';
import { UserFacingError } from './util.js';

/**
 * Fetching a stream segment by segment, rather than handing ffmpeg the playlist
 * and hoping.
 *
 * Segments are fetched several at a time but written strictly in order, so the
 * partial file is always a valid prefix of the finished one. That ordering is
 * what makes the rest possible: a download can stop and be resumed from the
 * segment it reached, and a segment that fails can be retried on its own
 * instead of costing the whole stream.
 *
 * Concurrency is worth less than it looks — the measured gain is about 1.5x,
 * and it stops improving past eight, because by then a single connection is
 * already close to saturating a fast line. It matters most where round trips,
 * not bandwidth, are the limit.
 */

const DEFAULT_CONCURRENCY = 8;
const ATTEMPTS = 4;
const BACKOFF_MS = [500, 1500, 4000];
// How long a request may go without a single byte arriving — headers or body —
// before the attempt is abandoned and retried. Without it a connection that
// simply stops sending (a CDN edge that hangs, a network that drops without a
// reset) held a download, or an unattended --live recording, forever.
const STALL_MS = 30_000;
// The same for a piece of a live playlist, which is not there for much longer.
const LIVE_STALL_MS = 10_000;
// A Retry-After up to this long is waited out. One asking for longer is taken
// as "not now": the segment fails at once with the wait named, rather than the
// run sitting silent for an hour.
const MAX_RETRY_AFTER_MS = 60_000;
const STATE_VERSION = 2;
// A small file written repeatedly costs more than it saves; a crash loses at
// most this much work, which is recovered by truncating to the recorded size.
const STATE_INTERVAL_MS = 2000;

// What the partial file holds. MPEG-TS is the segments back to back; fragmented
// MP4 is the init segment followed by the fragments, so its file only makes
// sense from the first byte. A finished file fetched in ranges is itself.
const FORMAT_TS = 'ts';
const FORMAT_FMP4 = 'fmp4';
export const FORMAT_FILE = 'file';

/** Wait `ms`, or less if `signal` aborts first, so Ctrl+C is not held up by a back-off. */
export const sleep = (ms, signal) =>
	new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		}
		signal?.addEventListener('abort', done, { once: true });
	});

/**
 * The timings above, overridable through the environment so the fault tests
 * can run a stall or a back-off in milliseconds instead of minutes. Read on
 * every call: a test sets them around a single download.
 */
export function timings() {
	const number = (name, fallback) => {
		const value = Number(process.env[name]);
		return process.env[name] && Number.isFinite(value) && value >= 0 ? value : fallback;
	};
	const backoff = process.env.ANY_DL_RETRY_DELAYS_MS?.split(',').map(Number);
	return {
		stallMs: number('ANY_DL_STALL_TIMEOUT_MS', STALL_MS),
		maxRetryAfterMs: number('ANY_DL_MAX_RETRY_AFTER_MS', MAX_RETRY_AFTER_MS),
		backoffMs: backoff?.length && backoff.every((ms) => Number.isFinite(ms) && ms >= 0) ? backoff : BACKOFF_MS,
	};
}

/**
 * Retry-After as milliseconds: either a number of seconds or an HTTP date.
 * Null when absent or unreadable. Exported for tests.
 */
export function retryAfterMs(value, now = Date.now()) {
	if (value == null || value === '') return null;
	const text = String(value).trim();
	if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
	const at = Date.parse(text);
	return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * What went wrong with a request, in words. fetch reports most network failures
 * as a bare "fetch failed" or "terminated" with the real reason one level down,
 * and "Could not fetch part 3 of 900: fetch failed" tells nobody anything.
 */
export function describeFailure(error) {
	if (error?.status) return error.message;
	const cause = error?.cause;
	const code = cause?.code ?? error?.code;
	const known = {
		ECONNREFUSED: 'the connection was refused',
		ECONNRESET: 'the connection was reset',
		ENOTFOUND: 'the host could not be found',
		EAI_AGAIN: 'the host could not be looked up',
		ETIMEDOUT: 'the connection timed out',
		EHOSTUNREACH: 'the host is unreachable',
		ENETUNREACH: 'the network is unreachable',
		UND_ERR_SOCKET: 'the connection dropped part way through',
		UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
	};
	if (known[code]) return known[code];
	// Node 24 names the error but no longer gives it an HPE_* code.
	if (/^HPE_/.test(code ?? '') || cause?.name === 'HTTPParserError') return 'the server sent something that is not HTTP';
	if (cause?.message && error.message === 'fetch failed') return cause.message;
	return error?.message ?? String(error);
}

/** Whether `file` holds exactly `expected` at `offset`. */
export async function holdsAt(file, offset, expected) {
	const handle = await open(file, 'r');
	try {
		const buffer = Buffer.alloc(expected.length);
		const { bytesRead } = await handle.read(buffer, 0, expected.length, offset);
		return bytesRead === expected.length && buffer.equals(expected);
	} finally {
		await handle.close();
	}
}

/**
 * Identifies a partial download well enough to refuse an unrelated one.
 *
 * Deliberately not the playlist URL: on both sites it carries a signature that
 * changes between runs, so it would never match itself. The segment path is
 * stable, and together with the count and duration it does not plausibly
 * collide with a different video.
 */
function signatureOf(segments, totalSeconds) {
	const first = new URL(segments[0].url);
	return `${segments.length}:${Math.round(totalSeconds)}:${first.pathname}`;
}

/**
 * How many pieces the earlier playlist listed, when `recorded` is the signature of
 * this same download from when the video was shorter, or null when it is not.
 *
 * A stream still running, or one the site had not finished listing, gains pieces
 * at the end while the ones before stay as they are. A range then has the same
 * pieces out of a longer video, and a download to the end has more of them.
 */
function grownFrom(recorded, signature) {
	const read = (text) => /^(\d+):(\d+):(\/.*)$/s.exec(String(text ?? ''));
	const [had, has] = [read(recorded), read(signature)];
	if (!had || !has || had[3] !== has[3]) return null;
	return Number(had[1]) <= Number(has[1]) && Number(had[2]) < Number(has[2]) ? Number(had[1]) : null;
}

/**
 * Fetch one segment, reporting bytes as they arrive rather than at the end.
 *
 * Segments are ten seconds of video each, so on a slow line one takes several
 * seconds to arrive — long enough that a progress bar updated only on
 * completion would sit still and then jump. `onBytes` is called with each
 * chunk, and with a negative delta if an attempt is abandoned, so the total
 * never counts a discarded partial segment.
 *
 * `check(response)` looks at the headers of an answer before its body is read,
 * and throws to refuse it: an error with `final` set is not tried again, and its
 * `reason` is passed on. `finalStatuses` are HTTP statuses a retry cannot help.
 * `withinMs` is for a piece that others wait behind while they go out of reach: it
 * is not tried again when that could take longer, and one that is still trickling
 * in after `giveUpMs` is given up on.
 */
export async function fetchSegment(url, signal, onBytes, byteRange = null, { check = null, finalStatuses = [], withinMs = null, giveUpMs = withinMs && 2 * withinMs } = {}) {
	let lastError;
	const headers = { 'User-Agent': USER_AGENT };
	if (byteRange) headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;

	const { maxRetryAfterMs, backoffMs, ...usual } = timings();
	const stallMs = withinMs == null ? usual.stallMs : Math.min(usual.stallMs, LIVE_STALL_MS);
	const started = Date.now();

	// A segment is held in memory until every earlier one is written, so its size
	// is capped. Going over is not something a retry fixes: the server announced
	// or sent that much on purpose, or is broken in a way that will not pass.
	const limit = bodyLimit('segment');
	const tooBig = (declared = null) => Object.assign(new Error(`the server ${oversizeMessage('segment', limit, declared)}`), { final: true });
	if (byteRange && byteRange.length > limit) {
		throw new Error(`the playlist asks for a ${Math.round(byteRange.length / 1024 / 1024)} MB piece, over the ${Math.round(limit / 1024 / 1024)} MB limit for a video segment`);
	}

	for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
		if (signal?.aborted) throw new Error('aborted');

		// Each attempt has its own controller: the caller's signal (Ctrl+C) aborts
		// it, and so does a stall. Joined by hand rather than with AbortSignal.any,
		// which the oldest supported Node lacks, and unhooked after every attempt
		// so a download of thousands of segments does not pile up listeners.
		const controller = new AbortController();
		const forward = () => controller.abort();
		signal?.addEventListener('abort', forward, { once: true });
		let stalled = false;
		let stallTimer = null;
		let overdue = false;
		const overdueTimer =
			giveUpMs == null
				? null
				: setTimeout(() => {
						overdue = true;
						controller.abort();
					}, Math.max(started + giveUpMs - Date.now(), 0));
		const touch = () => {
			clearTimeout(stallTimer);
			stallTimer = setTimeout(() => {
				stalled = true;
				controller.abort();
			}, stallMs);
		};

		let received = 0;
		let wait = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 0;
		try {
			touch();
			const response = await fetch(url, { headers, signal: controller.signal });
			if (!response.ok) {
				// Drain nothing: the body of an error page is not worth the bytes.
				response.body?.cancel().catch(() => {});
				const error = new Error(`HTTP ${response.status}`);
				error.status = response.status;
				if (finalStatuses.includes(response.status)) error.final = true;
				const asked = retryAfterMs(response.headers.get('retry-after'));
				if (asked != null && [429, 503].includes(response.status)) {
					if (asked > maxRetryAfterMs) {
						error.message = `HTTP ${response.status}, asked to wait ${Math.ceil(asked / 1000)} s before trying again`;
						error.final = true;
					}
					wait = Math.max(wait, asked);
				}
				throw error;
			}

			try {
				check?.(response);
			} catch (error) {
				response.body?.cancel().catch(() => {});
				throw error;
			}

			// A server that ignores Range answers 200 with the whole file, which may be
			// the whole video. Only the asked-for window of it is kept, and reading
			// stops once that has arrived, so such a server costs the bytes up to the
			// end of the piece and never more memory than the piece itself.
			const window = byteRange && response.status !== 206 ? byteRange : null;
			const declared = declaredLength(response);
			if (!window && declared != null && declared > limit) {
				response.body?.cancel().catch(() => {});
				throw tooBig(declared);
			}

			const chunks = [];
			let kept = 0;
			let position = 0;
			for await (const chunk of response.body ?? []) {
				touch();
				received += chunk.length;
				onBytes?.(chunk.length);
				if (window) {
					const from = Math.max(window.offset - position, 0);
					const to = Math.min(window.offset + window.length - position, chunk.length);
					position += chunk.length;
					if (to > from) {
						chunks.push(chunk.subarray(from, to));
						kept += to - from;
					}
					if (kept >= window.length) break;
					continue;
				}
				kept += chunk.length;
				// Leaving the loop cancels the body, which closes the connection.
				if (kept > limit) throw tooBig();
				chunks.push(chunk);
			}

			const body = Buffer.concat(chunks, kept);
			// A segment is never legitimately empty: a 200 with no body is a CDN
			// hiccup, and written as it is it would be a hole in the video that
			// only the length check after the remux might notice.
			if (body.length === 0 && !(byteRange && byteRange.length === 0)) throw new Error('the server sent an empty segment');
			if (!byteRange) return body;
			// Anything shorter than asked for is a failed attempt.
			if (body.length !== byteRange.length) {
				throw new Error(`expected ${byteRange.length} bytes, got ${body.length}`);
			}
			return body;
		} catch (error) {
			onBytes?.(-received);
			if (signal?.aborted) throw error;
			if (overdue) error = new Error(`not all there after ${Math.round((Date.now() - started) / 1000)} s`);
			lastError = stalled ? new Error(`nothing arrived for ${stallMs >= 1000 ? `${Math.round(stallMs / 1000)} s` : `${stallMs} ms`}`) : error;
			if (lastError.final || (withinMs != null && Date.now() - started + wait + stallMs > withinMs)) break;
			if (attempt < ATTEMPTS - 1) await sleep(wait, signal);
		} finally {
			clearTimeout(stallTimer);
			clearTimeout(overdueTimer);
			signal?.removeEventListener('abort', forward);
		}
	}

	const failure = new Error(describeFailure(lastError));
	if (lastError?.status) failure.status = lastError.status;
	if (lastError?.reason) failure.reason = lastError.reason;
	throw failure;
}

/** Ordering gate: a segment waits here until every earlier one has been written. */
function writeQueue(startIndex) {
	let nextToWrite = startIndex;
	const waiting = new Map();

	return {
		wait(index) {
			if (index === nextToWrite) return Promise.resolve();
			return new Promise((resolve) => waiting.set(index, resolve));
		},
		advance() {
			nextToWrite += 1;
			const next = waiting.get(nextToWrite);
			if (next) {
				waiting.delete(nextToWrite);
				next();
			}
		},
	};
}

/**
 * Turn a failed write into something a user can act on. What was written before
 * it stays valid — the resume state only ever names data already on disk — so
 * every case ends with the same advice: fix the cause, run the command again.
 */
export function writeFailure(error) {
	if (error?.code === 'ENOSPC') {
		// A full disk is the common one, and the bare errno says nothing about the
		// two files this needs room for.
		return new UserFacingError(
			'The disk is full.',
			'What was fetched is kept, so freeing space and running the same command again continues from there. Note that assembling needs room for the pieces and the finished MP4 at once — about twice the final size.'
		);
	}
	if (error?.code === 'ENOMEM') {
		// Seen writing to a Windows drive from WSL (/mnt/c, /mnt/g …) while other
		// programs had the memory: the 9p file system refuses the write rather than
		// waiting. Nothing is wrong with the download itself.
		return new UserFacingError(
			'Writing the download failed: the system ran out of memory (ENOMEM).',
			'What was fetched is kept; run the same command again once memory is free. Under WSL, saving to the Linux file system instead of a /mnt/<drive> path avoids this.'
		);
	}
	return new UserFacingError(
		`Writing the download failed: ${error?.code ?? error?.message ?? error}.`,
		'What was fetched is kept, so running the same command again continues from there.'
	);
}

function write(stream, buffer) {
	return new Promise((resolve, reject) => {
		stream.write(buffer, (error) => (error ? reject(writeFailure(error)) : resolve()));
	});
}

function closeStream(stream) {
	// A stream that has failed is already closed, and end() on it may never call back.
	if (stream.destroyed) return Promise.resolve();
	return new Promise((resolve) => stream.end(() => resolve()));
}

/**
 * Work out where to carry on from, given whatever is already on disk.
 *
 * The record holds the byte offset each segment ended at, so any partial file
 * can be mapped back to a segment boundary: find the last offset the file
 * actually reaches, truncate to it, and carry on from there.
 *
 * Recording only a single total was not enough. It assumed the state could
 * never describe more than the file holds — true when the state is written
 * after the data, but not when the write itself fails, which is exactly what a
 * full disk does. That left the state ahead of the file and threw away hours of
 * work rather than stepping back a few seconds.
 */
async function resumePoint(target, stateFile, signature, segments, format, header, verify) {
	let state;
	try {
		state = JSON.parse(await readFile(stateFile, 'utf8'));
	} catch {
		return null;
	}

	if (state?.version !== STATE_VERSION) return null;
	const listed = state.signature === signature ? null : grownFrom(state.signature, signature);
	if (state.signature !== signature && listed == null) return null;
	// Records written before fragmented MP4 was supported carry no format, and
	// were all MPEG-TS — so a TS download started by an older version resumes.
	if ((state.format ?? FORMAT_TS) !== format) return null;
	if (!Array.isArray(state.offsets) || state.offsets.length === 0) return null;

	let size;
	try {
		({ size } = await stat(target));
	} catch {
		return null;
	}

	// Fragments appended to a file that does not begin with this stream's init
	// segment would make a file nothing can play, so the start of the partial is
	// compared byte for byte with the init segment just fetched. A mismatch —
	// a truncated file, or a re-encoded stream — means starting over.
	if (header) {
		if (size < header.length || (state.headerBytes ?? -1) !== header.length) return null;
		if (!(await holdsAt(target, 0, header))) return null;
	}

	// The last boundary the file genuinely reaches. Anything past it is a
	// half-written segment, whatever the record claims.
	let completed = 0;
	while (completed < state.offsets.length && state.offsets[completed] <= size) completed += 1;
	// The last piece of a list that has grown may have been cut where the video
	// ended at the time, so that one is fetched again.
	if (listed != null && completed >= listed) completed = listed - 1;
	if (completed <= 0) return null;

	const bytes = state.offsets[completed - 1];
	if (verify && !(await verify({ state, bytes }))) return null;
	if (size !== bytes) await truncate(target, bytes);

	const offsets = state.offsets.slice(0, completed);
	const seconds = segments.slice(0, completed).reduce((total, segment) => total + segment.seconds, 0);

	return { completed, bytes, seconds, offsets };
}

/**
 * The initialisation segment the pieces need, and the first piece, if any, that
 * needs another one. A new address alone means nothing: after a broadcaster has
 * reconnected, Twitch serves the same bytes under a new name.
 */
/**
 * Every piece being fetched, and every wait before another try, listens for the
 * stop. That is many at once, and no leak, which is what Node would warn of.
 */
export function expectManyListeners(signal) {
	if (signal) setMaxListeners(0, signal);
}

async function fetchHeader(segments, init, signal) {
	const mapOf = (segment) => segment.init ?? init;
	const fetchMap = (map) => fetchSegment(map.url, signal, null, map.byteRange);
	const known = [mapOf(segments[0])];
	const header = await fetchMap(known[0]);
	for (const segment of segments) {
		const map = mapOf(segment);
		if (known.some((other) => sameMap(other, map))) continue;
		if (!(await fetchMap(map)).equals(header)) return { header, changesAt: segment };
		known.push(map);
	}
	return { header, changesAt: null };
}

/**
 * Fetch `segments` into `target`, in order.
 *
 * `init` is the playlist's initialisation segment (`{ url, byteRange }`) for
 * fragmented MP4, or null for MPEG-TS. When given, it is written first, so the
 * file is init + fragments — a fragmented MP4 that ffmpeg reads like any other.
 * It is fetched on every run, resumed or not: it is a kilobyte, and comparing
 * it with the start of the partial is what proves the partial can be extended.
 *
 * Resolves `{ bytes, seconds, completed, interrupted }`. The partial file and
 * its state are left in place whatever the outcome — that is what a later run
 * resumes from, whether this one was stopped while fetching or afterwards,
 * while the caller was combining. `discardPartial` removes both once the
 * finished file is written.
 *
 * `file` is given when the segments are ranges of one finished file rather than
 * a playlist's (see single-file.js): `{ signature, etag, fetch, verify }`, what
 * identifies the file, how to fetch one of its ranges, and a last look at a
 * partial before it is extended. `onStart({ resumedFrom, target })` is called once
 * it is known where the fetching begins.
 *
 * `fallback` is a second path for when what is at `target` may be somebody else's
 * unfinished download: unless it can be carried on it is left alone, and this one
 * goes there. The result's `target` says which it was. `range` and `quality` go
 * into the record, for working.js to tell partials of one video apart.
 */
export async function downloadSegments({
	segments,
	target: preferred,
	fallback = null,
	init = null,
	concurrency = DEFAULT_CONCURRENCY,
	totalSeconds = null,
	resume = true,
	owner = null,
	range = null,
	quality = null,
	file = null,
	onStart,
	onProgress,
	signal,
}) {
	if (segments.length === 0) throw new UserFacingError('There are no segments to download.');

	let target = preferred;
	let stateFile = `${target}.state`;
	const signature = file?.signature ?? signatureOf(segments, totalSeconds ?? segments.reduce((total, s) => total + s.seconds, 0));
	const wantedSeconds = segments.reduce((total, segment) => total + segment.seconds, 0);
	const format = file ? FORMAT_FILE : init ? FORMAT_FMP4 : FORMAT_TS;
	expectManyListeners(signal);
	const fetchOne = file?.fetch ?? ((segment, onBytes) => fetchSegment(segment.url, signal, onBytes));

	let header = null;
	let changesAt = null;
	if (init) {
		try {
			({ header, changesAt } = await fetchHeader(segments, init, signal));
		} catch (error) {
			if (signal?.aborted) {
				// Stopped before anything was decided: whatever partial exists is left
				// exactly as it was (an empty one is made so the caller can report it).
				await writeFile(target, '', { flag: 'a' });
				return { bytes: 0, seconds: 0, completed: 0, interrupted: true, resumedFrom: 0, target };
			}
			throw new UserFacingError(
				`Could not fetch the stream's initialisation segment: ${error.message}`,
				'Nothing was written. Running the same command again tries once more.'
			);
		}
		if (header.length === 0) {
			throw new UserFacingError('The stream\'s initialisation segment came back empty.', 'Please report the link.');
		}
		if (changesAt) {
			// On its own side of the change each, by a millisecond if need be: a piece
			// that merely overlaps a range is fetched for it. The hundredth is for sums
			// like 10657.548999999999, which would come back as .549.
			const ms = changesAt.start * 1000;
			throw new UserFacingError(
				`The video changes its format at ${formatDuration(changesAt.start)}, and one file cannot hold both.`,
				`Save each side on its own: end one with --to ${timecode(Math.floor(ms - 0.01) / 1000)}, begin the other with --from ${timecode(Math.ceil(ms + 0.01) / 1000)}.`
			);
		}
	}

	const resumed = resume ? await resumePoint(target, stateFile, signature, segments, format, header, file?.verify) : null;
	if (!resumed && fallback) {
		target = fallback;
		stateFile = `${target}.state`;
	}
	if (!resumed) {
		// The record first: left beside pieces of another download, it would make a
		// later run take them for its own.
		await rm(stateFile, { force: true });
		await rm(target, { force: true });
	}

	const startIndex = resumed?.completed ?? 0;
	onStart?.({ resumedFrom: startIndex, target });
	let bytes = resumed?.bytes ?? 0;
	let seconds = resumed?.seconds ?? 0;
	let completed = startIndex;
	// Where each finished segment ended, so a partial file can always be mapped
	// back to a boundary — however it was cut short.
	const offsets = resumed?.offsets ?? [];

	if (startIndex >= segments.length) {
		return { bytes, seconds, completed, interrupted: false, resumedFrom: startIndex, target, offsets };
	}

	const writeState = async () => {
		const record = { version: STATE_VERSION, signature, format, offsets };
		if (header) record.headerBytes = header.length;
		if (file?.etag) record.etag = file.etag;
		// The item the partial belongs to, so a different item that happens to
		// have the same name goes elsewhere rather than discarding it.
		if (owner) record.item = owner;
		if (range) record.range = range;
		if (quality) record.quality = quality;
		// Renamed into place, so a crash or a full disk while it is written leaves
		// the previous record rather than an empty file, which would throw away
		// everything fetched. The name is no longer than the record's own, whose
		// length is what file names are cut to leave room for.
		await writeFile(`${target}.tmp`, JSON.stringify(record));
		await renameOver(`${target}.tmp`, stateFile);
	};
	// One at a time: on a slow disk a save can outlast the interval to the next,
	// and two sharing the temporary file would leave the second nothing to rename.
	let saving = Promise.resolve();
	const saveState = () => {
		saving = saving.catch(() => {}).then(writeState);
		return saving;
	};

	// A partial of a finished file is only ever touched when its record says whose
	// it is (other programs call theirs .part too), so the record is on disk before
	// the partial. It names no data yet.
	if (file && !resumed) {
		try {
			await saveState();
		} catch (error) {
			throw writeFailure(error);
		}
	}

	const stream = createWriteStream(target, { flags: resumed ? 'a' : 'w' });
	// A failed write is reported through the write callback below, but the stream
	// emits 'error' as well, and with no listener that event kills the process
	// with a stack trace — which is how a full disk used to end, before any of the
	// careful handling here could run.
	stream.on('error', () => {});

	// A fresh fragmented-MP4 file starts with the init segment. Every recorded
	// offset is measured past it, so no resume point can ever name a file that
	// lacks it.
	if (header && !resumed) {
		try {
			await write(stream, header);
		} catch (error) {
			await closeStream(stream);
			throw error;
		}
		bytes = header.length;
	}

	const queue = writeQueue(startIndex);
	const started = Date.now();
	const resumedSeconds = seconds;
	let next = startIndex;
	let lastStateAt = 0;
	let failure = null;
	// What has arrived over the network, which runs ahead of what has been
	// written: several segments are in flight at once. The progress display wants
	// this one — it is what the connection is actually doing.
	let received = bytes;

	const report = () => {
		const elapsed = Math.max((Date.now() - started) / 1000, 0.001);
		onProgress?.({
			seconds,
			bytes: received,
			// Multiple of realtime, matching what ffmpeg reported, so the display and
			// the --progress json contract stay exactly as they were.
			speed: (seconds - resumedSeconds) / elapsed,
			ratio: wantedSeconds ? Math.min(seconds / wantedSeconds, 1) : null,
		});
	};

	const worker = async () => {
		while (next < segments.length && !failure && !signal?.aborted) {
			const index = next;
			next += 1;
			const segment = segments[index];

			let buffer;
			try {
				buffer = await fetchOne(segment, (delta) => {
					received += delta;
					if (delta > 0) report();
				});
			} catch (error) {
				if (!signal?.aborted) {
					failure ??= new UserFacingError(
						`Could not fetch part ${index + 1} of ${segments.length}: ${error.message}`,
						'The download can be resumed — run the same command again.'
					);
				}
				// Let the ordering gate through, or every later segment waits forever.
				await queue.wait(index);
				queue.advance();
				return;
			}

			await queue.wait(index);
			if (failure || signal?.aborted) {
				queue.advance();
				return;
			}

			try {
				await write(stream, buffer);
			} catch (error) {
				failure ??= error;
				queue.advance();
				return;
			}
			bytes += buffer.length;
			seconds += segment.seconds;
			completed = index + 1;
			offsets.push(bytes);
			queue.advance();

			// Reported before the await below: the counters are shared, and reading
			// them after a suspension lets two segments describe the same position —
			// a progress bar that stalls and then jumps.
			report();

			const now = Date.now();
			if (now - lastStateAt > STATE_INTERVAL_MS) {
				lastStateAt = now;
				try {
					await saveState();
				} catch (error) {
					failure ??= writeFailure(error);
					return;
				}
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));
	await closeStream(stream);

	const interrupted = Boolean(signal?.aborted) || Boolean(failure);
	// Kept on success too. Fetching is not the end of the job: the remux that
	// follows can be stopped or come out short, and the record is what lets the
	// next run go straight back to combining instead of fetching it all again.
	// The caller drops it with discardPartial once the MP4 is written.
	try {
		await saveState();
	} catch (error) {
		// The record from before still stands, and names less than there is.
		failure ??= writeFailure(error);
	}

	if (failure) throw failure;

	return { bytes, seconds, completed, interrupted, resumedFrom: startIndex, target, offsets };
}

/** Remove a partial download and its state — used once the remux has succeeded. */
export async function discardPartial(target) {
	await Promise.all([target, `${target}.state`, `${target}.tmp`].map((path) => rm(path, { force: true })));
}
