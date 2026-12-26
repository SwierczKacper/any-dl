import { readFile, stat } from 'node:fs/promises';
import { downloadSegments, fetchSegment, FORMAT_FILE, holdsAt } from './downloader.js';
import { fragmentIndex, fragmentsBetween, MAX_HEADER, restoreFragmentIndex } from './join.js';
import { isWebUrl, UserFacingError } from './util.js';

/**
 * Fetching a video served as one finished MP4 in ranges, so that a download cut
 * off part way carries on instead of starting again.
 *
 * ffmpeg can read such a file straight from its address, and did, but what it
 * leaves when stopped cannot be extended. Here the file is cut into ranges on
 * paper and handed to the segment downloader, which already knows how to fetch
 * several at once, write them in order, retry one that fails and carry on from a
 * record. The partial is then simply the beginning of the file as the site
 * serves it.
 *
 * What a playlist download need not worry about, and this must, is whether the
 * partial and the address are still the same file. The address cannot say: its
 * signature changes on every run. An ETag is not always sent, and a server may
 * ignore If-Range (Facebook's does both). So a partial is extended only when the
 * total size is the same, the ETags agree where there are two, and the file on
 * the site still holds the partial's first and last bytes. An MP4 laid out for
 * streaming begins with an index of every frame in it, which no two encodings
 * share, so the first bytes alone settle it in practice.
 */

// Small enough that a stop costs little and the progress moves, large enough
// that the wait for each answer does not dominate.
export const PIECE_BYTES = 2 * 1024 * 1024;

// How much of the partial's two ends is compared with the site's file.
const COMPARE_BYTES = 64 * 1024;

// What an address whose signature has run out is answered with, depending on the
// server. Asking the same one again cannot help; a fresh one can.
const EXPIRED = [401, 403, 404, 410];

// Addresses last for days, so needing even two in one run is unusual. The limit
// keeps a server that refuses every address from having them looked up for ever.
const MAX_RENEWALS = 5;

// The size is the server's word. This many pieces is 200 GB, far past any real
// video, and stops a made-up one from filling the memory with a list of them.
const MAX_PIECES = 100_000;

const refusal = (message, reason) => Object.assign(new Error(message), { final: true, reason });

function untilAborted(promise, signal) {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(new Error('aborted'));
		if (signal.aborted) onAbort();
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

/** The strong part of an ETag, or null: some caches mark the same one weak. */
function etagOf(response) {
	return response.headers.get('etag')?.replace(/^W\//, '') || null;
}

/**
 * A file on a server, read by ranges. `renew()` resolves to a fresh address for
 * the same file, for when the one given stops being accepted; null when there is
 * no way to get one.
 *
 * Throws an error with `reason: 'no-ranges'` when the server does not serve
 * ranges or does not say how long the file is, and `reason: 'changed'` when the
 * file stops being the one it was at the start.
 */
async function openRemote({ url, renew, signal }) {
	let address = { url };
	let size = null;
	let etag = null;
	let head = null;
	let renewals = 0;
	let renewing = null;

	const read = (from, offset, length, onBytes, finalStatuses = []) =>
		fetchSegment(from.url, signal, onBytes, { offset, length }, {
			finalStatuses,
			check: (response) => {
				const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
				const encoded = !['', 'identity'].includes(response.headers.get('content-encoding') ?? '');
				const asked = response.status === 206 && range && !encoded && Number(range[1]) === offset && Number(range[2]) === offset + length - 1;
				if (size == null) {
					if (!asked) throw refusal('the server does not serve parts of the file', 'no-ranges');
					size = Number(range[3]);
					etag = etagOf(response);
					return;
				}
				const found = etagOf(response);
				if ((range && Number(range[3]) !== size) || (etag && found && etag !== found)) {
					throw refusal('the file on the site is no longer the same one', 'changed');
				}
				// One edge of a CDN having a bad moment: worth another try.
				if (!asked) throw new Error('the server did not send the part it was asked for');
			},
		});

	const renewAddress = async () => {
		if (renewals >= MAX_RENEWALS) throw new Error('every new address is refused as well');
		renewals += 1;
		const fresh = { url: await renew() };
		if (!isWebUrl(fresh.url)) throw new Error('the site no longer offers this file');
		// The new address must lead to the same file before a byte of it is used.
		if (head && !(await read(fresh, 0, head.length)).equals(head)) {
			throw refusal('the file on the site is no longer the same one', 'changed');
		}
		address = fresh;
	};

	const fetch = async (offset, length, onBytes) => {
		for (let attempt = 0; ; attempt += 1) {
			const used = address;
			const canRenew = Boolean(renew) && attempt < 2;
			try {
				return await read(used, offset, length, onBytes, canRenew ? EXPIRED : []);
			} catch (error) {
				if (signal?.aborted || !canRenew || !EXPIRED.includes(error.status)) throw error;
				// Several ranges fail at once when an address runs out. The first asks
				// for a new one and the rest wait for it.
				if (used !== address) continue;
				renewing ??= renewAddress().finally(() => {
					renewing = null;
				});
				try {
					await untilAborted(renewing, signal);
				} catch (failed) {
					if (failed.reason) throw failed;
					throw new Error(`${error.message}, and a new address could not be had: ${failed.message.replace(/\.$/, '')}`);
				}
			}
		}
	};

	await fetch(0, 1);
	head = await fetch(0, Math.min(COMPARE_BYTES, size));
	return { size, etag, head, fetch };
}

/** Whether a file begins the way an MP4 does, with an `ftyp` box. */
function looksLikeMp4(head) {
	return head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp';
}

/** The index of a fragmented MP4, or null when it has none that can be used. */
async function readIndex({ size, head, fetch }) {
	let start = head;
	for (;;) {
		const index = fragmentIndex(start);
		if (index) {
			const last = index.fragments.at(-1);
			return last.offset + last.length <= size ? index : null;
		}
		const next = Math.min(start.length * 4, MAX_HEADER, size);
		if (next <= start.length) return null;
		start = Buffer.concat([start, await fetch(start.length, next - start.length)]);
	}
}

/**
 * Where the fragments that hold `from` to `to` of the MP4 at `url` begin, and
 * where the whole file ends: `{ start, total }` in seconds, or null when its
 * fragments cannot be had one by one.
 */
export async function findCut({ url, renew = null, from, to, signal }) {
	try {
		const index = await readIndex(await openRemote({ url, renew, signal }));
		return index && { start: fragmentsBetween(index, { from, to }).start, total: index.fragments.at(-1).end };
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error.reason === 'no-ranges') return null;
		throw new UserFacingError(`Could not fetch the video: ${error.message}.`, 'Run the same command again.');
	}
}

/**
 * How many bytes of `target` an earlier run of this same download left: 0 when
 * there is nothing, null when there is a file but no record that says it is ours.
 * Other programs name their unfinished files `.part` as well. `anyFormat` counts
 * one made from a playlist's segments too.
 */
export async function ownPartialBytes(target, owner, { anyFormat = false } = {}) {
	let size;
	try {
		({ size } = await stat(target));
	} catch {
		return 0;
	}
	if (size === 0) return 0;
	try {
		const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
		if (owner && (anyFormat || state?.format === FORMAT_FILE) && state?.item === owner) return size;
	} catch {
		// No record, or not one of ours.
	}
	return null;
}

/**
 * Fetch the whole file at `url` into `target`, or with `cut` (`{ from, to }`) only
 * the header of a fragmented MP4 and the fragments that hold that stretch, one after
 * the other: a file ffmpeg reads once its index is hidden (see join.js).
 *
 * Resolves what downloadSegments does, or `{ unsuitable }` with nothing touched
 * when this is not the way to get it: 'ranges' (the server serves only the whole
 * file, does not say how long it is, or it is not an MP4 or not one that can be
 * taken apart for a cut) or 'taken' (`target` is
 * a file of someone else's). `onRestart` is called when an earlier partial turns
 * out to be of another file and is given up; with a `fallback` it is kept instead,
 * and this download goes there (see downloadSegments).
 */
export async function downloadFile({ url, renew = null, target, fallback = null, cut = null, durationSec, owner, range = null, quality = null, concurrency, pieceBytes = PIECE_BYTES, onProgress, onStart, onRestart, signal }) {
	const earlier = await ownPartialBytes(target, owner);
	if (earlier == null) return { unsuitable: 'taken' };

	const stopped = { bytes: 0, seconds: 0, completed: 0, interrupted: true, resumedFrom: 0 };
	let remote;
	let index = null;
	try {
		remote = await openRemote({ url, renew, signal });
		if (cut) index = await readIndex(remote);
	} catch (error) {
		if (signal?.aborted) return stopped;
		if (error.reason === 'no-ranges') return { unsuitable: 'ranges' };
		throw new UserFacingError(
			`Could not fetch the video: ${error.message}.`,
			earlier > 0 ? 'What was fetched before is kept; run the same command again to carry on.' : 'Run the same command again.'
		);
	}
	const { size, etag, head } = remote;
	if (!looksLikeMp4(head) || size / pieceBytes > MAX_PIECES || (cut && !index)) return { unsuitable: 'ranges' };

	// What of the file is wanted, in the order it is written.
	const spans = cut ? [{ offset: 0, length: index.headerBytes }, fragmentsBetween(index, cut)] : [{ offset: 0, length: size }];
	const wanted = spans.reduce((sum, { length }) => sum + length, 0);
	const segments = [];
	for (const span of spans) {
		for (let done = 0; done < span.length; done += pieceBytes) {
			const length = Math.min(pieceBytes, span.length - done);
			// The share of the running time, for the progress: the ranges fall where
			// they fall, and nothing depends on it being exact.
			segments.push({ index: segments.length, offset: span.offset + done, length, seconds: (durationSec * length) / wanted });
		}
	}

	const verify = async ({ state, bytes }) => {
		if (etag && state.etag && etag !== state.etag) return false;
		restoreFragmentIndex(target, head);
		if (!(await holdsAt(target, 0, head.subarray(0, Math.min(bytes, spans[0].length))))) return false;
		// In a cut, the end of the partial lies further into the site's file.
		const past = bytes - spans[0].length;
		const [offset, reached] = past > 0 ? [spans[1].offset, past] : [0, bytes];
		const length = Math.min(COMPARE_BYTES, reached);
		let tail;
		try {
			tail = await remote.fetch(offset + reached - length, length);
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new UserFacingError(
				`Could not check the unfinished download against the site: ${error.message}.`,
				'It is kept as it was; run the same command again to carry on.'
			);
		}
		return holdsAt(target, bytes - length, tail);
	};

	try {
		return await downloadSegments({
			segments,
			target,
			fallback,
			concurrency,
			totalSeconds: durationSec,
			owner,
			range,
			quality,
			file: {
				// The piece size too, because the record counts in pieces.
				signature: `file:${size}:${pieceBytes}${cut ? `:${spans[1].offset}+${spans[1].length}` : ''}`,
				etag,
				fetch: (segment, onBytes) => remote.fetch(segment.offset, segment.length, onBytes),
				verify,
			},
			onStart: (start) => {
				if (earlier > 0 && start.resumedFrom === 0 && !fallback) onRestart?.();
				onStart?.(start);
			},
			onProgress,
			signal,
		});
	} catch (error) {
		if (signal?.aborted && error?.name !== 'UserFacingError') return stopped;
		throw error;
	}
}
