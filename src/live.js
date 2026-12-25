import { open, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { fetchSegment as defaultFetchSegment, retryAfterMs, writeFailure } from './downloader.js';
import { parseAttributes } from './hls.js';
import { getText as defaultGetText } from './http.js';
import { parseMap, sameMap } from './segments.js';
import { UserFacingError } from './util.js';

/**
 * Recording a broadcast while it is still running.
 *
 * A live media playlist is a sliding window: on both sites a dozen or so
 * two-second segments, the oldest dropping off the top as new ones arrive at
 * the bottom. Recording one means polling it, working out which segments are
 * new since the last look, and appending them to the partial file in order —
 * the same `.part` the VOD path builds, so ffmpeg remuxes it the same way.
 *
 * What is new is decided by the media sequence: segment n of a playlist whose
 * `#EXT-X-MEDIA-SEQUENCE` is s is number s + n, and a number already written is
 * never written again. That number belongs to one playlist session, though, and
 * a session can be replaced (an expired token, a reconnect), starting its count
 * somewhere else. Both sites also number segments against the whole broadcast —
 * `#EXT-X-TWITCH-LIVE-SEQUENCE` on Twitch, `#EXT-X-NET-LIVE-VIDEO-LIVE-SEQUENCE`
 * on Kick (AWS IVS, which grew out of Twitch) — so across a change of session
 * that is what keeps the file free of repeats, with the program date time as
 * the last resort.
 *
 * Twitch splices adverts into the very same playlist, as segments of their own
 * between `#EXT-X-DISCONTINUITY` tags. They are recognisable three ways, all of
 * them seen on real streams: the segment title (`#EXTINF:2.000,live` for the
 * broadcast, `Amazon|<id>` for an advert), a `#EXT-X-DATERANGE` of class
 * `twitch-stitched-ad` covering their time, and a `twitch-stream-source`
 * date range whose value is not `live`. Any one of them is enough to leave a
 * segment out. Kick's IVS playlist carries the same `live` titles and a
 * `live-video-net-stream-source` range, and no adverts have been seen in it.
 */

const LIVE_SEQUENCE_TAGS = ['#EXT-X-TWITCH-LIVE-SEQUENCE:', '#EXT-X-NET-LIVE-VIDEO-LIVE-SEQUENCE:'];
const STREAM_SOURCE_ATTRIBUTES = ['X-TV-TWITCH-STREAM-SOURCE', 'X-NET-LIVE-VIDEO-STREAM-SOURCE'];

/** `#EXTINF:2.000,live` → { seconds: 2, title: 'live' }. */
function parseExtinf(line) {
	const body = line.slice('#EXTINF:'.length);
	const comma = body.indexOf(',');
	const seconds = Number.parseFloat(comma === -1 ? body : body.slice(0, comma));
	return {
		seconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
		title: comma === -1 ? '' : body.slice(comma + 1).trim(),
	};
}

function timeOf(value) {
	const ms = Date.parse(value ?? '');
	return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether a segment is an advert rather than the broadcast. Exported for tests.
 *
 * `ranges` are the stitched-ad date ranges as `{ start, end }` and `sources`
 * the stream-source changes as `{ start, live }`, both in epoch milliseconds.
 */
export function isAdvert(segment, { ranges = [], sources = [] } = {}) {
	if (segment.title && segment.title.toLowerCase() !== 'live') return true;
	if (segment.pdt == null) return false;

	// A little slack: the range and the segment are stamped by different clocks
	// in the same server, and they disagree by a millisecond now and then.
	const at = segment.pdt + 1;
	if (ranges.some((range) => at >= range.start && at < range.end)) return true;

	let source = null;
	for (const change of sources) if (change.start <= at && (!source || change.start >= source.start)) source = change;
	return source ? !source.live : false;
}

/**
 * Read a live media playlist into
 * `{ targetDuration, mediaSequence, ended, segments }`, each segment carrying
 * `{ seq, liveSeq, url, seconds, title, pdt, advert, discontinuity, init }`.
 *
 * `seq` is the media sequence number, `liveSeq` the broadcast's own number when
 * the site gives one (null for adverts), `pdt` the program date time in epoch
 * milliseconds, and `init` the `#EXT-X-MAP` in force, if any. An empty playlist
 * is not an error here: a stream that has only just started can serve one.
 */
export function parseLivePlaylist(text, playlistUrl) {
	const segments = [];
	const ranges = [];
	const sources = [];
	let targetDuration = null;
	let mediaSequence = 0;
	let ended = false;

	let pending = null;
	let pdt = null;
	let discontinuity = false;
	let liveSeqTag = null;
	let init = null;

	for (const raw of String(text).split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;

		if (!line.startsWith('#')) {
			if (!pending) continue;
			const previous = segments.at(-1);
			segments.push({
				seq: mediaSequence + segments.length,
				liveSeqTag,
				liveSeq: null,
				url: new URL(line, playlistUrl).href,
				seconds: pending.seconds,
				title: pending.title,
				pdt: pdt ?? (previous?.pdt != null ? previous.pdt + previous.seconds * 1000 : null),
				discontinuity,
				init,
				advert: false,
			});
			pending = null;
			pdt = null;
			discontinuity = false;
			liveSeqTag = null;
			continue;
		}

		if (line.startsWith('#EXTINF:')) {
			const extinf = parseExtinf(line);
			pending = extinf.seconds == null ? null : extinf;
		} else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
			targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || null;
		} else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
			mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
		} else if (line === '#EXT-X-ENDLIST') {
			ended = true;
		} else if (line === '#EXT-X-DISCONTINUITY') {
			discontinuity = true;
		} else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
			pdt = timeOf(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length));
		} else if (LIVE_SEQUENCE_TAGS.some((tag) => line.startsWith(tag))) {
			const value = Number(line.slice(line.indexOf(':') + 1));
			liveSeqTag = Number.isInteger(value) ? value : null;
		} else if (line.startsWith('#EXT-X-DATERANGE:')) {
			const attributes = parseAttributes(line.slice('#EXT-X-DATERANGE:'.length));
			const start = timeOf(attributes['START-DATE']);
			if (start == null) continue;
			const cls = attributes.CLASS ?? '';
			if (cls === 'twitch-stitched-ad' || /^stitched-ad/i.test(attributes.ID ?? '')) {
				const seconds = Number(attributes.DURATION ?? attributes['PLANNED-DURATION']);
				if (Number.isFinite(seconds) && seconds > 0) ranges.push({ start, end: start + seconds * 1000 });
			} else if (/stream-source$/.test(cls)) {
				const value = STREAM_SOURCE_ATTRIBUTES.map((name) => attributes[name]).find((v) => v != null);
				if (value != null) sources.push({ start, live: value.toLowerCase() === 'live' });
			}
		} else if (line.startsWith('#EXT-X-KEY:')) {
			const method = parseAttributes(line.slice('#EXT-X-KEY:'.length)).METHOD;
			if (method && method !== 'NONE') {
				throw new UserFacingError(
					`This live stream is encrypted (${method}), which is not supported.`,
					'Please report the channel — no supported site has served an encrypted playlist before.'
				);
			}
		} else if (line.startsWith('#EXT-X-BYTERANGE:')) {
			throw new UserFacingError(
				'This live stream packs several segments into one file, which is not supported.',
				'Please report the channel — no supported site has served a playlist like this before.'
			);
		} else if (line.startsWith('#EXT-X-MAP:')) {
			init = parseMap(line, playlistUrl);
		}
	}

	// Adverts first, then the broadcast numbering: an advert consumes no number,
	// and a number given after one starts counting afresh.
	let counter = null;
	for (const segment of segments) {
		segment.advert = isAdvert(segment, { ranges, sources });
		if (segment.liveSeqTag != null) counter = segment.liveSeqTag;
		else if (segment.discontinuity) counter = null;

		if (segment.advert) {
			counter = null;
		} else if (counter != null) {
			segment.liveSeq = counter;
			counter += 1;
		}
		delete segment.liveSeqTag;
	}

	return { targetDuration, mediaSequence, ended, segments };
}

/**
 * Which segments of successive playlists are new. Pure bookkeeping — it fetches
 * nothing — so the rules can be tested against recorded playlists.
 *
 * `take(playlist)` answers `{ fresh, adverts, missedSeconds, changed }`:
 * `fresh` the new broadcast segments in order, `adverts` the new advert
 * segments (left out of the file), `missedSeconds` how much of the broadcast
 * fell out of the window before it could be fetched, and `changed` whether
 * anything at all was new — adverts included, since an advert running is not a
 * stalled stream.
 */
export function createLiveTracker({ lastLiveSeq = null, lastPdt = null } = {}) {
	let lastSeq = null;
	let liveSeq = lastLiveSeq;
	let pdtEnd = lastPdt;
	// Segment URLs seen from this playlist session. They tell a media sequence
	// that steps back because a load-balanced CDN answered from an edge a few
	// seconds behind the last one (nothing new) from a genuinely new session, and
	// are the last resort against repeats when a playlist has neither broadcast
	// numbering nor dates. Cleared by newSession(): a playlist asked for afresh
	// may reuse names.
	let seen = new Set();
	const SEEN_LIMIT = 512;

	function isNew(segment) {
		if (lastSeq != null) {
			if (segment.seq <= lastSeq) return false;
			// Paranoia across a sequence that did not restart cleanly.
			return !(segment.liveSeq != null && liveSeq != null && segment.liveSeq <= liveSeq);
		}
		if (liveSeq != null && segment.liveSeq != null) return segment.liveSeq > liveSeq;
		// Half a segment of slack: the dates are rounded to the millisecond and the
		// durations to the frame, so the end of one and the start of the next do
		// not quite meet.
		if (pdtEnd != null && segment.pdt != null) return segment.pdt + segment.seconds * 500 > pdtEnd;
		return !seen.has(segment.url);
	}

	return {
		/** A new playlist session: its media sequence says nothing about the last one's. */
		newSession() {
			lastSeq = null;
			seen = new Set();
		},

		take(playlist) {
			const { segments } = playlist;
			if (segments.length === 0) return { fresh: [], adverts: [], missedSeconds: 0, changed: false };

			if (lastSeq != null && segments.at(-1).seq < lastSeq) {
				// Every segment already seen: a lagging edge serving an older copy of
				// this same playlist. Nothing in it is new, and the sequence it has
				// reached is not this one's — counting from it would write the
				// segments between the two again once the playlist moves on.
				if (segments.every((segment) => seen.has(segment.url))) {
					return { fresh: [], adverts: [], missedSeconds: 0, changed: false };
				}
				// Otherwise a sequence that went backwards is a new session, whatever
				// the caller thinks.
				lastSeq = null;
			}

			const sameSession = lastSeq != null;
			const firstSeq = segments[0].seq;
			const added = segments.filter(isNew);
			const fresh = added.filter((segment) => !segment.advert);
			const adverts = added.filter((segment) => segment.advert);
			for (const segment of segments) {
				seen.delete(segment.url);
				seen.add(segment.url);
			}
			for (const url of seen) {
				if (seen.size <= SEEN_LIMIT) break;
				seen.delete(url);
			}

			// What slipped past unseen. Within a session the media sequence says it
			// exactly; across sessions only the broadcast's own numbering can.
			let missedSegments = 0;
			if (sameSession) {
				missedSegments = Math.max(0, firstSeq - lastSeq - 1);
			} else if (liveSeq != null && fresh[0]?.liveSeq != null) {
				missedSegments = Math.max(0, fresh[0].liveSeq - liveSeq - 1);
			}
			const average = segments.reduce((total, s) => total + s.seconds, 0) / segments.length;

			lastSeq = segments.at(-1).seq;
			const last = fresh.at(-1);
			if (last) {
				const tagged = fresh.filter((segment) => segment.liveSeq != null).at(-1);
				if (tagged) liveSeq = tagged.liveSeq;
				if (last.pdt != null) pdtEnd = last.pdt + last.seconds * 1000;
			}

			return { fresh, adverts, missedSeconds: missedSegments * average, changed: added.length > 0 };
		},

		/** What a later run needs to carry on without repeating anything. */
		snapshot() {
			return { lastLiveSeq: liveSeq, lastPdt: pdtEnd };
		},
	};
}

/**
 * How long to wait before reading the playlist again, in seconds: the target
 * duration after a change, half of it when nothing was new — what the HLS
 * specification asks of a client, kept within sensible bounds.
 */
export function pollDelaySeconds(playlist, changed) {
	const target = playlist?.targetDuration || 6;
	const delay = changed ? target : target / 2;
	return Math.min(Math.max(delay, 1), 10);
}

// The partial recording's companion: what a later run on the same broadcast
// needs to append to it rather than start again. Written after the data it
// describes, as the VOD path's resume state is.
const STATE_VERSION = 1;

export function liveStatePath(target) {
	return `${target}.live`;
}

export async function readLiveState(target) {
	try {
		const state = JSON.parse(await readFile(liveStatePath(target), 'utf8'));
		return state?.version === STATE_VERSION ? state : null;
	} catch {
		return null;
	}
}

/**
 * Whether a partial recording at `target` belongs to this broadcast at this
 * quality, so it can be carried on. Anything else — another broadcast, another
 * quality, no record at all — is left alone.
 */
export async function partialBelongs(target, { broadcast, quality }) {
	const state = await readLiveState(target);
	return Boolean(state && String(state.broadcast) === String(broadcast) && state.quality === (quality ?? null));
}

export async function discardLivePartial(target) {
	await Promise.all([rm(target, { force: true }), rm(liveStatePath(target), { force: true })]);
}

const STALL_SECONDS = 60;
const MAX_QUIET_SECONDS = 300;
// Nothing new, and the site itself cannot be asked whether the broadcast is
// still on, for this long: the network is gone. Long enough to ride out a
// router restart or a laptop changing networks, short enough that a recording
// left unattended does not poll an unreachable host until someone notices.
const MAX_UNREACHABLE_SECONDS = 900;
// The longest a Retry-After on the playlist is honoured for; a live playlist
// asking for more would be past the window by the time it was asked again.
const MAX_RETRY_AFTER_SECONDS = 60;
// Kept free so the MP4 can still be written beside the pieces once recording stops.
const DISK_MARGIN_BYTES = 256 * 1024 * 1024;

/** Wait `ms`, or less if `signal` aborts first. Never rejects. */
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

async function fetchAll(segments, concurrency, fetchOne) {
	const results = new Array(segments.length);
	let next = 0;
	const worker = async () => {
		while (next < segments.length) {
			const index = next;
			next += 1;
			try {
				results[index] = { buffer: await fetchOne(segments[index]) };
			} catch (error) {
				results[index] = { error };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));
	return results;
}

async function startsWith(file, expected) {
	const handle = await open(file, 'r');
	try {
		const buffer = Buffer.alloc(expected.length);
		const { bytesRead } = await handle.read(buffer, 0, expected.length, 0);
		return bytesRead === expected.length && buffer.equals(expected);
	} finally {
		await handle.close();
	}
}

/**
 * Record a live stream into `target` until it ends, the caller aborts, or the
 * disk is about to run out.
 *
 * `playlistUrl` is the chosen quality's media playlist. `reopen()` is asked for
 * a fresh one when that playlist stops answering or stops moving: it resolves
 * to a URL while the same broadcast is still live, or null once it is over —
 * which is how the end of a stream that never says `#EXT-X-ENDLIST` is noticed.
 *
 * The file is only ever appended to, a whole segment at a time, so at every
 * moment it is a playable MPEG-TS (or init segment plus fragments) that ffmpeg
 * can remux — whether this returns normally or the process is killed.
 *
 * Resolves `{ bytes, seconds, segments, advertSeconds, missedSeconds, reason }`,
 * `reason` being ended, interrupted, stalled, unreachable, disk or format.
 */
export async function recordLive({
	playlistUrl,
	reopen,
	target,
	broadcast,
	quality = null,
	append = false,
	concurrency = 4,
	signal,
	onProgress,
	onEvent,
	freeBytes = () => null,
	deps = {},
}) {
	const getText = deps.getText ?? defaultGetText;
	const fetchSegment = deps.fetchSegment ?? defaultFetchSegment;
	const wait = deps.sleep ?? sleep;
	const now = deps.now ?? Date.now;

	const previous = append ? await readLiveState(target) : null;
	let bytes = 0;
	if (previous) {
		// Anything past the recorded size is a segment cut short; the record is
		// written after the data, so it never claims more than the file holds.
		const size = (await stat(target).catch(() => ({ size: 0 }))).size;
		bytes = Math.min(size, previous.bytes ?? 0);
		if (size !== bytes) await truncate(target, bytes);
	} else {
		await rm(target, { force: true });
	}

	const tracker = createLiveTracker(previous ?? {});
	let seconds = previous?.seconds ?? 0;
	let segments = previous?.segments ?? 0;
	let advertSeconds = previous?.advertSeconds ?? 0;
	let missedSeconds = previous?.missedSeconds ?? 0;
	let format = previous?.format ?? null;
	let header = null;
	let headerChecked = !previous || previous.format !== 'fmp4';
	let currentInit = null;
	let inAdvert = 0;

	const handle = await open(target, 'a');
	const started = now();
	const startSeconds = seconds;

	const report = () =>
		onProgress?.({
			seconds,
			bytes,
			advertSeconds,
			missedSeconds,
			speed: (seconds - startSeconds) / Math.max((now() - started) / 1000, 0.001),
		});

	const saveState = () =>
		writeFile(
			liveStatePath(target),
			JSON.stringify({
				version: STATE_VERSION,
				broadcast: String(broadcast),
				quality,
				format,
				headerBytes: header?.length ?? previous?.headerBytes ?? null,
				bytes,
				seconds,
				segments,
				advertSeconds,
				missedSeconds,
				...tracker.snapshot(),
			})
		);

	const missed = (amount, why) => {
		if (amount <= 0) return;
		missedSeconds += amount;
		onEvent?.({ type: 'missed', seconds: amount, why });
	};

	/**
	 * Make sure the file can take this segment, writing the init segment first
	 * for a fragmented MP4 that has none yet. Answers 'ok'; 'format' when the
	 * stream has changed format, which a single file cannot follow; 'missing'
	 * when the init segment could not be fetched, so this segment is skipped
	 * and the next one asks again; or 'aborted'.
	 */
	const prepareFor = async (segment) => {
		const segmentFormat = segment.init ? 'fmp4' : 'ts';
		if (format && format !== segmentFormat) return 'format';

		if (segment.init && !(currentInit && sameMap(currentInit, segment.init))) {
			let fetched;
			try {
				fetched = await fetchSegment(segment.init.url, signal, null, segment.init.byteRange);
			} catch {
				// Asked again with the next segment rather than ending the recording:
				// a new map comes with a new playlist session, exactly when a CDN is
				// most likely to fail a request, and one miss is not worth hours.
				return signal?.aborted ? 'aborted' : 'missing';
			}
			if (header) {
				// A new map URL holding the same bytes is a new session, not a new format.
				if (!fetched.equals(header)) return 'format';
			} else if (!headerChecked) {
				if (fetched.length !== previous.headerBytes || !(await startsWith(target, fetched))) return 'format';
				header = fetched;
				headerChecked = true;
			} else {
				header = fetched;
				if (bytes === 0) {
					await handle.write(header).catch((error) => {
						throw writeFailure(error);
					});
					bytes += header.length;
				}
			}
			currentInit = segment.init;
		}
		format = segmentFormat;
		return 'ok';
	};

	let url = playlistUrl;
	let quietSince = now();
	let lastReopen = -Infinity;
	let reopenedToNothing = false;
	let gone = false;
	let failures = 0;
	let askAfter = null;
	let reason = 'ended';

	const heartbeat = setInterval(report, 500);
	heartbeat.unref?.();

	try {
		while (!signal?.aborted) {
			let text = null;
			try {
				text = await getText(url, { timeout: 10_000, signal });
				failures = 0;
				gone = false;
				askAfter = null;
			} catch (error) {
				// Ctrl+C lands here as often as anywhere: the request is cut short.
				if (signal?.aborted) break;
				if (!(error instanceof UserFacingError)) throw error;
				failures += 1;
				// 403, 404 and 410 mean this playlist is finished with: the broadcast
				// is over or the session expired, and only asking for the channel
				// again can tell which. Anything else — a timeout, a dropped
				// connection — is worth simply trying again.
				gone = [403, 404, 410].includes(error.status);
				// A 429 or 503 that says how long to back off is listened to, within
				// reason: hammering a rate limit only extends it.
				const asked = [429, 503].includes(error.status) ? retryAfterMs(error.retryAfter) : null;
				askAfter = asked == null ? null : Math.min(asked / 1000, MAX_RETRY_AFTER_SECONDS);
			}

			// Parsed outside the try: a playlist this cannot read (encrypted, say)
			// will not become readable by asking again.
			const playlist = text == null ? null : parseLivePlaylist(text, url);
			let changed = false;

			if (playlist) {
				const taken = tracker.take(playlist);
				changed = taken.changed;
				if (changed) {
					quietSince = now();
					reopenedToNothing = false;
				}

				missed(taken.missedSeconds, 'window');

				for (const segment of taken.adverts) {
					if (inAdvert === 0) onEvent?.({ type: 'advert-start' });
					inAdvert += segment.seconds;
					advertSeconds += segment.seconds;
				}

				if (taken.fresh.length > 0) {
					if (inAdvert > 0) {
						onEvent?.({ type: 'advert-end', seconds: inAdvert });
						inAdvert = 0;
					}
					if (!(await writeSegments(taken.fresh))) {
						reason = signal?.aborted ? 'interrupted' : 'format';
						break;
					}
				}

				if (playlist.ended) {
					reason = 'ended';
					break;
				}
			}

			const free = freeBytes();
			if (free != null && free < bytes + DISK_MARGIN_BYTES) {
				reason = 'disk';
				break;
			}

			const quiet = (now() - quietSince) / 1000;
			const sinceReopen = (now() - lastReopen) / 1000;
			if ((gone && sinceReopen > 10) || (quiet > STALL_SECONDS && sinceReopen > STALL_SECONDS)) {
				lastReopen = now();
				let next;
				try {
					next = await reopen();
				} catch {
					next = undefined; // could not ask: the next round tries again
					// ...but not for ever. Neither the playlist nor the site has had
					// anything to say for a quarter of an hour: the network is down,
					// and what was recorded is better saved than left waiting.
					if (quiet > MAX_UNREACHABLE_SECONDS) {
						reason = 'unreachable';
						break;
					}
				}
				if (next === null) {
					reason = 'ended';
					break;
				}
				if (next) {
					// Still live by the site's account, yet nothing has arrived for
					// minutes — not even after a fresh playlist. Stop rather than wait
					// forever on a broadcast that has in all but name ended.
					if (reopenedToNothing && quiet > MAX_QUIET_SECONDS) {
						reason = 'stalled';
						break;
					}
					reopenedToNothing = true;
					url = next;
					tracker.newSession();
					onEvent?.({ type: 'reopened' });
					continue;
				}
			}

			const delay = playlist ? pollDelaySeconds(playlist, changed) : Math.max(Math.min(2 * failures, 10), askAfter ?? 0);
			await wait(delay * 1000, signal);
		}
		if (signal?.aborted) reason = 'interrupted';
	} finally {
		clearInterval(heartbeat);
		await handle.close();
	}

	if (segments > 0 || previous) await saveState();
	report();
	return { bytes, seconds, segments, advertSeconds, missedSeconds, reason };

	/**
	 * Fetch the new segments (a few at once) and append them in order. Returns
	 * false when recording has to stop: aborted, or a change of format.
	 */
	async function writeSegments(fresh) {
		const results = await fetchAll(fresh, concurrency, (segment) => fetchSegment(segment.url, signal));
		if (signal?.aborted) return false;

		for (const [index, segment] of fresh.entries()) {
			const result = results[index];
			if (result.error) {
				// A live stream cannot wait for one stubborn segment; the retries in
				// fetchSegment have already had their go.
				missed(segment.seconds, 'failed');
				continue;
			}
			const ready = await prepareFor(segment);
			if (ready === 'missing') {
				missed(segment.seconds, 'failed');
				continue;
			}
			if (ready !== 'ok') {
				await saveState();
				return false;
			}
			try {
				await handle.write(result.buffer);
			} catch (error) {
				throw writeFailure(error);
			}
			bytes += result.buffer.length;
			seconds += segment.seconds;
			segments += 1;
		}

		await saveState();
		report();
		return true;
	}
}
