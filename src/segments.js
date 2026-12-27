import { retryAfterMs, sleep, timings } from './downloader.js';
import { getText } from './http.js';
import { UserFacingError } from './util.js';

/**
 * Media playlists — the list of segments a variant is actually made of.
 *
 * `hls.js` reads the master playlist and answers "which qualities exist"; this
 * reads one of those qualities and answers "which pieces is it made of, and
 * where does each one sit in time". Handing ffmpeg the playlist URL leaves both
 * questions to ffmpeg, which is why a download today cannot be resumed, cannot
 * retry a single failed piece, and cannot start anywhere but the beginning
 * without ffmpeg reading its way there.
 *
 * Two container formats come through here. Kick, and older Twitch VODs, serve
 * plain MPEG-TS: every segment stands alone and they concatenate by appending
 * bytes. Since December 2026 many Twitch VODs are fragmented MP4 instead
 * (`#EXT-X-MAP`, HLS version 6): each segment is a `moof`+`mdat` fragment that
 * means nothing without the initialisation segment the map names, which holds
 * the `moov` box with the codec setup. The init segment followed by the
 * fragments in order is itself a valid fragmented MP4, so the downloader writes
 * exactly that and ffmpeg remuxes it the same way it remuxes TS.
 *
 * Encryption and segments packed into one file by byte range are still
 * refused: no supported site serves them, and failing clearly beats writing a
 * file of noise.
 */

/** Parsed from `#EXTINF:<seconds>,<title>` — the title is optional and unused. */
function parseExtinf(line) {
	const seconds = Number.parseFloat(line.slice('#EXTINF:'.length));
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function attributeOf(line, name) {
	const match = line.match(new RegExp(`${name}=("[^"]*"|[^,]*)`));
	return match ? match[1].replace(/^"|"$/g, '') : null;
}

/**
 * `#EXT-X-MAP:URI="init-0.mp4"` with an optional `BYTERANGE="<length>@<offset>"`,
 * in which case the init segment is that slice of the file rather than all of it.
 */
export function parseMap(line, playlistUrl) {
	const uri = attributeOf(line, 'URI');
	if (!uri) {
		throw new UserFacingError(
			'The playlist names an initialisation segment without saying where it is.',
			'Please report the link.'
		);
	}

	let byteRange = null;
	const range = attributeOf(line, 'BYTERANGE');
	if (range) {
		const match = range.match(/^(\d+)(?:@(\d+))?$/);
		if (!match || Number(match[1]) === 0) {
			throw new UserFacingError(`The playlist gives an unreadable byte range (${range}).`, 'Please report the link.');
		}
		byteRange = { offset: Number(match[2] ?? 0), length: Number(match[1]) };
	}

	return { url: new URL(uri, playlistUrl).href, byteRange };
}

export function sameMap(a, b) {
	return a.url === b.url && a.byteRange?.offset === b.byteRange?.offset && a.byteRange?.length === b.byteRange?.length;
}

/**
 * Turn a media playlist into the segments it lists, each with its position in
 * the stream so a range can be picked without fetching anything.
 *
 * Returns `{ segments, totalSeconds, complete, init }`. `complete` is false for
 * a playlist with no `#EXT-X-ENDLIST` — a broadcast still running, where the
 * list is a snapshot rather than the whole stream. `init` is null for MPEG-TS;
 * for fragmented MP4 it is the initialisation segment as `{ url, byteRange }`,
 * with `byteRange` either null or `{ offset, length }`. A segment that comes under
 * another one has that as its own `init`, and one that follows a break in the
 * stream is `broken`: its timestamps need not go on from those before it.
 */
export function parseMediaPlaylist(text, playlistUrl) {
	const lines = text.split(/\r?\n/);
	const segments = [];
	let pendingSeconds = null;
	let start = 0;
	let complete = false;
	let init = null;
	let current = null;
	let broken = false;

	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;

		if (line.startsWith('#')) {
			if (line.startsWith('#EXTINF:')) {
				pendingSeconds = parseExtinf(line);
				continue;
			}
			if (line === '#EXT-X-ENDLIST') {
				complete = true;
				continue;
			}
			if (line.startsWith('#EXT-X-KEY:')) {
				// METHOD=NONE is a formal way of saying "not encrypted from here on",
				// and is fine. Anything else would need the key fetched and every
				// segment decrypted, which nothing here does — better to say so than
				// to write a file of noise.
				const method = attributeOf(line, 'METHOD');
				if (method && method !== 'NONE') {
					throw new UserFacingError(
						`This stream is encrypted (${method}), which is not supported.`,
						'Please report the link — no supported site has served an encrypted playlist before.'
					);
				}
				continue;
			}
			if (line.startsWith('#EXT-X-BYTERANGE:')) {
				throw new UserFacingError(
					'This stream packs several segments into one file, which is not supported.',
					'Please report the link — no supported site has served a playlist like this before.'
				);
			}
			if (line === '#EXT-X-DISCONTINUITY') {
				broken = segments.length > 0;
				continue;
			}
			if (line.startsWith('#EXT-X-MAP:')) {
				const map = parseMap(line, playlistUrl);
				// A map that arrives after the first segment would need the output split
				// at that point. One that changes may not: Twitch names a new file after
				// a broadcaster reconnects, mostly with the same bytes in it. Only the
				// download can tell (see downloadSegments).
				if (init == null && segments.length > 0) {
					throw new UserFacingError(
						'This stream switches from MPEG-TS to fragmented MP4 part way through, which is not supported.',
						'Please report the link — no supported site has served a playlist like this before.'
					);
				}
				init ??= map;
				current = sameMap(init, map) ? init : map;
				continue;
			}
			// Everything else is informational: the Twitch counters, program date
			// times.
			continue;
		}

		// A URI line only counts as a segment when an #EXTINF introduced it.
		if (pendingSeconds == null) continue;

		segments.push({
			index: segments.length,
			url: new URL(line, playlistUrl).href,
			seconds: pendingSeconds,
			start,
			...(current !== init && { init: current }),
			...(broken && { broken }),
		});
		broken = false;
		start += pendingSeconds;
		pendingSeconds = null;
	}

	if (segments.length === 0) {
		throw new UserFacingError('The playlist listed no segments to download.');
	}

	return { segments, totalSeconds: start, complete, init };
}

// The playlist is one request standing between the user and hours of video,
// so a CDN's passing 503 or a dropped connection gets the same second chances a
// segment does. A 4xx other than 408 and 429 is an answer, not a hiccup.
const PLAYLIST_ATTEMPTS = 3;

function worthRetrying(error) {
	return error.status == null || error.status >= 500 || error.status === 408 || error.status === 429;
}

export async function getSegments(playlistUrl, { signal } = {}) {
	const { backoffMs, maxRetryAfterMs } = timings();
	let text;
	for (let attempt = 0; ; attempt += 1) {
		try {
			text = await getText(playlistUrl, {
				hint: 'The video may have been pruned, made private, or restricted to subscribers.',
				signal,
			});
			break;
		} catch (error) {
			if (signal?.aborted || !worthRetrying(error) || attempt >= PLAYLIST_ATTEMPTS - 1) throw error;
			const asked = [429, 503].includes(error.status) ? retryAfterMs(error.retryAfter) : null;
			if (asked != null && asked > maxRetryAfterMs) throw error;
			await sleep(Math.max(backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 0, asked ?? 0), signal);
			if (signal?.aborted) throw error;
		}
	}
	return parseMediaPlaylist(text, playlistUrl);
}

/**
 * The segments covering `from`–`to`, plus how far into the first one the wanted
 * range actually begins.
 *
 * Segments are whole units, so a cut almost never lands on a boundary: the
 * first one is kept in full and `leadingSeconds` says how much of it to trim
 * afterwards. That trim is what keeps `--from` frame-accurate while still only
 * fetching the part of the stream that was asked for.
 */
export function selectSegmentRange(segments, { from = null, to = null } = {}) {
	if (from == null && to == null) {
		return { segments, leadingSeconds: 0 };
	}

	const start = from ?? 0;
	const wanted = segments.filter((segment) => {
		const end = segment.start + segment.seconds;
		// A segment is in range when it overlaps it at all: `end > start` rather
		// than `>=` so a cut exactly on a boundary does not drag in the segment
		// that merely finishes there.
		if (end <= start) return false;
		if (to != null && segment.start >= to) return false;
		return true;
	});

	if (wanted.length === 0) {
		throw new UserFacingError(
			'The requested range falls outside this video.',
			`The video is ${Math.round(segments.at(-1).start + segments.at(-1).seconds)}s long.`
		);
	}

	return { segments: wanted, leadingSeconds: start - wanted[0].start };
}
