import { open, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { createLiveClock } from './fragments.js';
import { expectManyListeners, fetchSegment as defaultFetchSegment, retryAfterMs, writeFailure } from './downloader.js';
import { parseAttributes } from './hls.js';
import { getText as defaultGetText } from './http.js';
import { renameOver } from './parts.js';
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
 *
 * With --from-start the playlist is a different one: the recording the site
 * itself is making, which both publish while the broadcast runs. That is a list
 * that only grows (`#EXT-X-PLAYLIST-TYPE:EVENT`), numbered from 0 and holding
 * everything since the first second, so nothing passes by unseen and there is
 * no live edge to join: following it to its end is the whole job. It is a
 * little behind the broadcast (new pieces every ten seconds) and carries no
 * adverts. Kick's lists two-second pieces as byte ranges of ten-second files.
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

/**
 * `#EXT-X-BYTERANGE:<length>[@<offset>]`. Without an offset the range starts
 * where the one before it ended.
 */
function parseByteRange(line, previous) {
	const match = line.match(/^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?$/);
	if (!match || Number(match[1]) === 0) {
		throw new UserFacingError(`The playlist gives an unreadable byte range (${line}).`, 'Please report the channel.');
	}
	const offset = match[2] != null ? Number(match[2]) : previous ? previous.offset + previous.length : 0;
	return { offset, length: Number(match[1]) };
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
export function parseLivePlaylist(text, playlistUrl, { byteRanges = false } = {}) {
	const segments = [];
	const ranges = [];
	const sources = [];
	let targetDuration = null;
	let mediaSequence = 0;
	let ended = false;

	let pending = null;
	let range = null;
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
				...(range && { byteRange: range }),
			});
			range = null;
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
		} else if (byteRanges && line.startsWith('#EXT-X-BYTERANGE:')) {
			range = parseByteRange(line, segments.at(-1)?.byteRange);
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
	// A new session whose first broadcast piece is still to come: what went by
	// before it is told by that piece, however many adverts come first.
	let between = true;
	// Carried on from an earlier run, which was away for as long as the dates say.
	// While this one runs they only show that the broadcaster was.
	let away = true;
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
			between = true;
			seen = new Set();
		},

		take(playlist) {
			const { segments } = playlist;
			if (segments.length === 0) return { fresh: [], adverts: [], missedSeconds: 0, changed: false };

			let renumbered = false;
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
				between = true;
				renumbered = true;
			}

			const sameSession = lastSeq != null;
			const firstSeq = segments[0].seq;
			const added = segments.filter(isNew);
			const fresh = added.filter((segment) => !segment.advert);
			const adverts = added.filter((segment) => segment.advert);
			if (renumbered && fresh[0]) fresh[0].discontinuity = true;
			for (const segment of segments) {
				seen.delete(segment.url);
				seen.add(segment.url);
			}
			for (const url of seen) {
				if (seen.size <= SEEN_LIMIT) break;
				seen.delete(url);
			}

			// What slipped past unseen. Within a session the media sequence says it
			// exactly; across sessions only the broadcast's own numbering can, or between
			// two runs the dates in a playlist that has none.
			const average = segments.reduce((total, s) => total + s.seconds, 0) / segments.length;
			let missedSeconds = 0;
			const first = fresh[0];
			if (between && first && liveSeq != null && first.liveSeq != null) {
				missedSeconds = Math.max(0, first.liveSeq - liveSeq - 1) * average;
			} else if (between && away && first && pdtEnd != null && first.pdt != null) {
				const gap = (first.pdt - pdtEnd) / 1000;
				if (gap > first.seconds / 2) missedSeconds = gap;
			} else if (sameSession) {
				missedSeconds = Math.max(0, firstSeq - lastSeq - 1) * average;
			}
			if (first) between = away = false;

			lastSeq = segments.at(-1).seq;
			const last = fresh.at(-1);
			if (last) {
				const tagged = fresh.filter((segment) => segment.liveSeq != null).at(-1);
				if (tagged) liveSeq = tagged.liveSeq;
				if (last.pdt != null) pdtEnd = last.pdt + last.seconds * 1000;
			}

			return { fresh, adverts, missedSeconds, changed: added.length > 0 };
		},

		/** What a later run needs to carry on without repeating anything. */
		snapshot() {
			return { lastLiveSeq: liveSeq, lastPdt: pdtEnd };
		},
	};
}

// How much video one request may cover when neighbouring byte ranges are joined.
// Kick's files are ten seconds long, so in practice a file is one request.
const JOIN_SECONDS = 15;

/**
 * Where a --from-start recording has got to in the site's own recording.
 *
 * That list is never renumbered, so the position is simply the number of the
 * next segment. It moves only once a piece has been written (`done`), never on
 * having seen it: unlike a live window, what failed now can be asked for again.
 *
 * The number belongs to one recording, named by its path. Should the site ever
 * hand out another for the same broadcast, the date the last piece ended at
 * says where to carry on in the new one, or, in a list without dates, how many
 * seconds had been dealt with. Until that has been worked out, `source` stays
 * the recording the number was counted in, so a run stopped in between does not
 * leave the old number under the new name.
 */
export function createArchiveReader({ next = 0, source = null, lastPdt = null, elapsed = null, seconds = 0 } = {}) {
	let opened = source;
	// A record written before this was kept has only the seconds written.
	let passed = elapsed ?? seconds;

	const positionIn = (playlist) => {
		const end = playlist.mediaSequence + playlist.segments.length;
		if (lastPdt != null && playlist.segments.some((s) => s.pdt != null)) {
			return playlist.segments.find((s) => s.pdt != null && s.pdt + s.seconds * 500 > lastPdt)?.seq ?? end;
		}
		let at = 0;
		for (const segment of playlist.segments) {
			if (at + segment.seconds / 2 > passed) return segment.seq;
			at += segment.seconds;
		}
		return end;
	};

	return {
		/** The playlist about to be read, at the start of a run and after every reopen. */
		open(url) {
			opened = new URL(url).pathname;
			source ??= opened;
		},

		/**
		 * The next `limit` pieces to fetch, in order, each `{ url, byteRange,
		 * seconds, init, end, pdtEnd }`. Neighbouring ranges of one file are one
		 * piece: five requests for what one can bring would be wasteful.
		 */
		pending(playlist, limit) {
			// Another recording just begun: where to carry on is not known until it lists something.
			if (playlist.segments.length === 0) return [];
			if (opened !== source) {
				next = positionIn(playlist);
				source = opened;
			}

			const pieces = [];
			for (let i = Math.max(0, next - playlist.mediaSequence); i < playlist.segments.length; i += 1) {
				const segment = playlist.segments[i];
				const pdtEnd = segment.pdt == null ? null : segment.pdt + segment.seconds * 1000;
				const last = pieces.at(-1);
				if (
					last?.byteRange &&
					segment.byteRange &&
					last.url === segment.url &&
					last.init === segment.init &&
					!segment.discontinuity &&
					last.byteRange.offset + last.byteRange.length === segment.byteRange.offset &&
					last.seconds + segment.seconds <= JOIN_SECONDS
				) {
					last.byteRange.length += segment.byteRange.length;
					last.seconds += segment.seconds;
					last.end = segment.seq + 1;
					last.pdtEnd = pdtEnd;
					continue;
				}
				if (pieces.length === limit) break;
				pieces.push({
					url: segment.url,
					byteRange: segment.byteRange ? { ...segment.byteRange } : null,
					seconds: segment.seconds,
					init: segment.init,
					discontinuity: segment.discontinuity,
					end: segment.seq + 1,
					pdtEnd,
				});
			}
			return pieces;
		},

		/** This piece is dealt with: written, or given up on. */
		done(piece) {
			next = piece.end;
			passed += piece.seconds;
			if (piece.pdtEnd != null) lastPdt = piece.pdtEnd;
		},

		/** Seconds the playlist lists beyond the position. */
		behind(playlist) {
			return playlist.segments.reduce((total, s) => (s.seq >= next ? total + s.seconds : total), 0);
		},

		/** What a later run needs to carry on. */
		snapshot() {
			return { fromStart: true, next, source, lastPdt, elapsed: passed };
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

/**
 * How long one piece may be tried for. Nothing new is looked for meanwhile, and
 * what comes after it stays listed for as long as the playlist is, about half a
 * minute: one piece lost is a few seconds, and waiting longer costs more.
 */
export function patienceMs(playlist) {
	const listed = playlist.segments.reduce((total, segment) => total + segment.seconds, 0);
	return Math.min(Math.max(listed - 2 * (playlist.targetDuration || 2), 24), 60) * 1000;
}

// The partial recording's companion: what a later run on the same broadcast
// needs to append to it rather than start again. Written after the data it
// describes, as the VOD path's resume state is.
const STATE_VERSION = 1;
// The record says where the last pieces end, and now and then an earlier one.
// After a power cut the file can be missing what the system had not yet put on
// the disk: half a minute of writing as a rule, which is hours of video while a
// recording from the start is catching up.
const MARKS_KEPT = 60;
const EVERY_SO_MANY_KEPT = 100;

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
 * quality, no record at all — is left alone. So is a recording that began part
 * way through when this one is to begin at the start, and the other way round.
 */
export async function partialBelongs(target, { broadcast, quality, fromStart = false }) {
	const state = await readLiveState(target);
	return Boolean(
		state &&
			String(state.broadcast) === String(broadcast) &&
			state.quality === (quality ?? null) &&
			Boolean(state.fromStart) === fromStart
	);
}

export async function discardLivePartial(target) {
	await Promise.all([rm(target, { force: true }), rm(liveStatePath(target), { force: true }), rm(`${target}.tmp`, { force: true })]);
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
// With --from-start, how many looks in a row a piece may fail (each one already
// several attempts, and only counted while the playlist itself answers) before
// it is given up on: more than a passing fault lasts.
const PIECE_ROUNDS = 6;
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
 * With `fromStart`, `playlistUrl` is the site's own recording of the broadcast
 * instead, which reaches back to its first second and keeps growing. What is
 * already there is fetched as fast as it comes, and from then on each new piece.
 *
 * Resolves `{ bytes, seconds, segments, advertSeconds, missedSeconds, reason,
 * behindSeconds }`, `reason` being ended, interrupted, stalled, unreachable,
 * disk or format, and `behindSeconds` how much a recording from the start still
 * had to fetch when it stopped (0 for one that began at the live edge).
 */
export async function recordLive({
	playlistUrl,
	reopen,
	target,
	broadcast,
	quality = null,
	append = false,
	fromStart = false,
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
	expectManyListeners(signal);

	let previous = append ? await readLiveState(target) : null;
	let bytes = 0;
	let marks = [];
	let lost = 0;
	if (previous) {
		// Anything past the recorded size is a segment cut short. The record is
		// written after the data, but a power cut can take the data and leave the
		// record: then the file goes back to the last whole piece it still has, and
		// so does the position, for the rest to be fetched again or counted as missed.
		const size = (await stat(target).catch(() => ({ size: 0 }))).size;
		marks = Array.isArray(previous.marks) ? previous.marks : [];
		if (size < (previous.bytes ?? 0)) {
			marks = marks.filter((mark) => mark.bytes <= size);
			if (marks.length > 0) {
				previous = { ...previous, ...marks.at(-1) };
			} else {
				// Nothing says where a piece ends any more.
				lost = (previous.seconds ?? 0) * (1 - size / previous.bytes);
				previous = { ...previous, seconds: (previous.seconds ?? 0) - lost };
			}
		}
		bytes = Math.min(size, previous.bytes ?? 0);
		if (size !== bytes) await truncate(target, bytes);
	} else {
		await rm(target, { force: true });
	}

	const archive = fromStart ? createArchiveReader(previous ?? {}) : null;
	archive?.open(playlistUrl);
	const tracker = archive ?? createLiveTracker(previous ?? {});
	// Where a recording from the live edge has got to in the file. The tracker is
	// ahead of it by whatever is still being fetched, which Ctrl+C leaves out.
	let position = tracker.snapshot();
	// Missed since that position: the run that carries on from it counts it itself.
	let missedSince = 0;
	const passed = (segment) => {
		if (archive) return;
		missedSince = 0;
		position = {
			lastLiveSeq: segment.liveSeq ?? position.lastLiveSeq,
			lastPdt: segment.pdt == null ? position.lastPdt : segment.pdt + segment.seconds * 1000,
		};
	};
	let seconds = previous?.seconds ?? 0;
	let segments = previous?.segments ?? 0;
	let advertSeconds = previous?.advertSeconds ?? 0;
	let missedSeconds = previous?.missedSeconds ?? 0;
	let format = previous?.format ?? null;
	let header = null;
	let headerChecked = !previous || previous.format !== 'fmp4';
	let currentInit = null;
	// Fragments carry their own clock, which runs on through whatever the file goes
	// without: a reconnect, an advert, a piece that was missed, the time between runs.
	let clock = null;
	let apart = Boolean(previous);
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

	// Renamed into place, so a crash or a full disk while it is written leaves the
	// previous record. An empty one would leave hours of recording that no later
	// run knows how to carry on.
	const saveState = async () => {
		const record = {
			version: STATE_VERSION,
			broadcast: String(broadcast),
			quality,
			format,
			headerBytes: header?.length ?? previous?.headerBytes ?? null,
			bytes,
			seconds,
			segments,
			advertSeconds,
			missedSeconds: missedSeconds - missedSince,
			...((clock || previous?.clock) && { clock: clock?.state() ?? previous.clock }),
			...(archive ? archive.snapshot() : position),
			marks,
		};
		try {
			await writeFile(`${target}.tmp`, JSON.stringify(record));
			await renameOver(`${target}.tmp`, liveStatePath(target));
		} catch (error) {
			throw writeFailure(error);
		}
	};

	// writeFile() rather than write(), which may take only part of what it is given
	// and say so in an answer: a nearly full disk does that before it fails.
	const addToFile = async (data) => {
		try {
			await handle.writeFile(data);
		} catch (error) {
			throw writeFailure(error);
		}
		bytes += data.length;
	};

	const missed = (amount, why) => {
		if (amount <= 0) return;
		missedSeconds += amount;
		apart = true;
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
				if (bytes === 0) await addToFile(header);
			}
			clock ??= createLiveClock(header, previous?.clock);
			currentInit = segment.init;
		}
		format = segmentFormat;
		return 'ok';
	};

	/** Note where the file has got to, once a piece is in it and the position is past it. */
	const mark = () => {
		marks.push({ bytes, seconds, segments, missedSeconds: missedSeconds - missedSince, ...(clock && { clock: clock.state() }), ...(archive ? archive.snapshot() : position) });
		const old = marks.at(-1 - MARKS_KEPT);
		if (old && old.segments % EVERY_SO_MANY_KEPT !== 0) marks.splice(-1 - MARKS_KEPT, 1);
	};

	const addPiece = async (piece, data) => {
		clock?.fix(data, seconds, apart || piece.discontinuity);
		await addToFile(data);
		apart = false;
		seconds += piece.seconds;
		segments += 1;
	};

	let url = playlistUrl;
	let quietSince = now();
	let lastReopen = -Infinity;
	let reopenedToNothing = false;
	let gone = false;
	let failures = 0;
	let askAfter = null;
	let reason = 'ended';
	let behindSeconds = 0;
	let caughtUp = false;
	const stubborn = { end: null, rounds: 0 };

	const diskFull = () => {
		const free = freeBytes();
		return free != null && free < bytes + DISK_MARGIN_BYTES;
	};

	const heartbeat = setInterval(report, 500);
	heartbeat.unref?.();

	missed(lost, 'lost');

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
			const playlist = text == null ? null : parseLivePlaylist(text, url, { byteRanges: fromStart });
			let changed = false;
			const readAt = now();

			if (playlist && archive) {
				const outcome = await writeArchive(playlist);
				changed = outcome.changed;
				if (changed) {
					quietSince = now();
					reopenedToNothing = false;
				}
				if (outcome.stop) {
					reason = outcome.stop;
					break;
				}
				if (behindSeconds === 0) {
					if (playlist.ended) {
						reason = 'ended';
						break;
					}
					// Level with the broadcast only if getting here took no longer than
					// the site takes to publish more; otherwise there is more already.
					if (!caughtUp && now() - readAt < pollDelaySeconds(playlist, true) * 1000) {
						caughtUp = true;
						onEvent?.({ type: 'caught-up', seconds });
					}
				}
			} else if (playlist) {
				const taken = tracker.take(playlist);
				changed = taken.changed;
				if (changed) {
					quietSince = now();
					reopenedToNothing = false;
				}

				missed(taken.missedSeconds, 'window');
				missedSince += taken.missedSeconds;

				for (const segment of taken.adverts) {
					if (inAdvert === 0) onEvent?.({ type: 'advert-start' });
					apart = true;
					inAdvert += segment.seconds;
					advertSeconds += segment.seconds;
				}

				if (taken.fresh.length > 0) {
					if (inAdvert > 0) {
						onEvent?.({ type: 'advert-end', seconds: inAdvert });
						inAdvert = 0;
					}
					if (!(await writeSegments(taken.fresh, patienceMs(playlist)))) {
						reason = signal?.aborted ? 'interrupted' : 'format';
						break;
					}
				}

				if (playlist.ended) {
					reason = 'ended';
					break;
				}
			}

			if (diskFull()) {
				reason = 'disk';
				break;
			}

			const quiet = (now() - quietSince) / 1000;
			const sinceReopen = (now() - lastReopen) / 1000;
			// Pieces listed but not fetched yet are not a playlist that stopped moving.
			const stuck = quiet > STALL_SECONDS && !(playlist && behindSeconds > 0);
			if ((gone && sinceReopen > 10) || (stuck && sinceReopen > STALL_SECONDS)) {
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
				// The site's own recording outlives the broadcast, so when it could not
				// be read just now, its last pieces are still worth coming back for.
				if (next === null && archive && !gone && !playlist && quiet <= MAX_UNREACHABLE_SECONDS) next = undefined;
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
					if (archive) archive.open(url);
					else tracker.newSession();
					apart = true;
					onEvent?.({ type: 'reopened' });
					continue;
				}
			}

			const delay = playlist ? pollDelaySeconds(playlist, changed) : Math.max(Math.min(2 * failures, 10), askAfter ?? 0);
			// Catching up on hours of broadcast takes a while and the list grows in the
			// meantime, so that time counts towards the wait.
			const spent = archive ? now() - readAt : 0;
			await wait(Math.max(delay * 1000 - spent, 0), signal);
		}
		if (signal?.aborted) reason = 'interrupted';
	} finally {
		clearInterval(heartbeat);
		await handle.close();
	}

	if (segments > 0 || previous) await saveState();
	report();
	return { bytes, seconds, segments, advertSeconds, missedSeconds, reason, behindSeconds };

	/**
	 * Write everything the site's recording holds past the position, a few pieces
	 * at a time so that hours of backlog never sit in memory. Answers `changed`,
	 * and `stop` with a reason when recording has to end. A piece that fails is
	 * asked for again on the next look instead of being skipped.
	 */
	async function writeArchive(playlist) {
		let changed = false;
		for (;;) {
			const pieces = archive.pending(playlist, concurrency);
			behindSeconds = archive.behind(playlist);
			if (pieces.length === 0) return { changed };

			const results = await fetchAll(pieces, concurrency, (piece) => fetchSegment(piece.url, signal, null, piece.byteRange));
			if (signal?.aborted) return { changed, stop: 'interrupted' };

			for (const [index, piece] of pieces.entries()) {
				const ready = results[index].error ? 'missing' : await prepareFor(piece);
				if (signal?.aborted || ready === 'format') {
					behindSeconds = archive.behind(playlist);
					await saveState();
					return { changed, stop: ready === 'format' ? 'format' : 'interrupted' };
				}
				if (ready === 'missing') {
					stubborn.rounds = stubborn.end === piece.end ? stubborn.rounds + 1 : 1;
					stubborn.end = piece.end;
					if (stubborn.rounds < PIECE_ROUNDS) {
						behindSeconds = archive.behind(playlist);
						await saveState();
						return { changed };
					}
					missed(piece.seconds, 'failed');
				} else {
					await addPiece(piece, results[index].buffer);
				}
				archive.done(piece);
				if (ready !== 'missing') mark();
				changed = true;
			}

			await saveState();
			report();
			behindSeconds = archive.behind(playlist);
			if (behindSeconds > 0 && diskFull()) return { changed, stop: 'disk' };
		}
	}

	/**
	 * Fetch the new segments (a few at once) and append them in order. Returns
	 * false when recording has to stop: aborted, or a change of format.
	 */
	async function writeSegments(fresh, withinMs) {
		// Fetched together they share the line, and each takes that much longer.
		const giveUpMs = 2 * withinMs * Math.min(concurrency, fresh.length);
		const results = await fetchAll(fresh, concurrency, (segment) => fetchSegment(segment.url, signal, null, null, { withinMs, giveUpMs }));
		if (signal?.aborted) return false;

		for (const [index, segment] of fresh.entries()) {
			const result = results[index];
			if (result.error) {
				// A live stream cannot wait for one stubborn segment; the retries in
				// fetchSegment have already had their go.
				missed(segment.seconds, 'failed');
				passed(segment);
				continue;
			}
			const ready = await prepareFor(segment);
			if (ready === 'missing') {
				missed(segment.seconds, 'failed');
				passed(segment);
				continue;
			}
			if (ready !== 'ok') {
				await saveState();
				return false;
			}
			await addPiece(segment, result.buffer);
			passed(segment);
			mark();
		}

		await saveState();
		report();
		return true;
	}
}
