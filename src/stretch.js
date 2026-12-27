/**
 * Which stretch of a video a saved file holds, written into its description tag
 * and read back when a batch looks for what is already on disk.
 *
 *   Video from 00:10:00 to 00:20:00 (of 03:31:05)
 *   Video from 00:00:00 to 03:31:04.5, its end (of 03:31:05)
 *   Video from 00:00:00 to 01:12:30, its end so far (of 01:12:44)
 *   Video from 00:00:00 to its end
 *
 * The first two times are positions in the video, never lengths of the file, so
 * they mean the same however the video was cut. The one in brackets is how long
 * the site listed the video as at the time, which is how a video that has grown
 * since is told from one whose listing is merely a little off. "Its end" is
 * only said when the file was let run to it, or its playlist showed nothing left:
 * a cut that stops where the listing does may still miss seconds, since sites
 * list some clips shorter than they are. "So far" is a stream still running.
 */

/** What a listing may be off by without the video being another length. */
const LISTING_TOLERANCE_SECONDS = 2;
// Positions are written to the millisecond.
const ROUNDING_SECONDS = 0.05;
// Clips run up to 4 s longer than listed; an end further past it is past the clip.
const PAST_ANY_END_SECONDS = 10;
// What a playlist may have left after a cut that still counts as its end.
const NOTHING_LEFT_SECONDS = 1;
// Real parts came out 0 to 0.2 s over their plan. A cut may begin a keyframe
// early, never late, so being longer is the lesser sign of a wrong tag.
const SHORT_TOLERANCE_SECONDS = 2;
const LONG_TOLERANCE_SECONDS = 10;

/**
 * The stretch a download is about to write: `{ from, to, end, soFar, total }`.
 *
 * `playlist` is `{ totalSeconds, complete }` for a stream, whose real end is
 * known; without one the listed length is all there is to go by.
 */
export function stretchOf({ from = null, to = null, itemSec = null, playlist = null }) {
	const total = itemSec > 0 ? itemSec : null;
	const start = from ?? 0;
	if (playlist) {
		const length = playlist.totalSeconds;
		if (to != null && to < length - NOTHING_LEFT_SECONDS) return { from: start, to, end: false, soFar: false, total };
		return { from: start, to: Math.min(to ?? length, length), end: true, soFar: !playlist.complete, total };
	}
	if (to != null && (total == null || to <= total + PAST_ANY_END_SECONDS)) return { from: start, to, end: false, soFar: false, total };
	return { from: start, to: total, end: true, soFar: false, total };
}

export function timecode(seconds) {
	const ms = Math.round(seconds * 1000);
	const pad = (n) => String(n).padStart(2, '0');
	const whole = Math.floor(ms / 1000);
	const fraction = ms % 1000 ? `.${String(ms % 1000).padStart(3, '0').replace(/0+$/, '')}` : '';
	return `${pad(Math.floor(whole / 3600))}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}${fraction}`;
}

export function formatStretch({ from, to, end, soFar, total }) {
	const ending = end ? `its end${soFar ? ' so far' : ''}` : null;
	const until = to == null ? ending : timecode(to) + (ending ? `, ${ending}` : '');
	return `Video from ${timecode(from)} to ${until}${total == null ? '' : ` (of ${timecode(total)})`}`;
}

const TIME = '(\\d{2,4}:[0-5]\\d:[0-5]\\d(?:\\.\\d{1,3})?)';
const STRETCH = new RegExp(`^Video from ${TIME} to (?:${TIME}(?:, (its end)( so far)?)?|(its end)( so far)?)(?: \\(of ${TIME}\\))?$`);

const secondsOf = (text) => {
	if (text == null) return null;
	const [hours, minutes, seconds] = text.split(':').map(Number);
	return hours * 3600 + minutes * 60 + seconds;
};

/** Damaged: compares false with everything, so it never vouches for a file. */
const UNREADABLE = Object.freeze({ from: NaN, to: NaN, end: false, soFar: false, total: null });

/**
 * The stretch in a description tag. Null when it is not one of ours, as in every
 * file from before it was written; one that begins like ours but is not what
 * formatStretch() writes was edited, and holds nothing for certain.
 */
export function parseStretch(description) {
	const text = String(description ?? '');
	if (!text.startsWith('Video from ')) return null;
	const match = text.length > 200 ? null : STRETCH.exec(text);
	if (!match) return UNREADABLE;
	const from = secondsOf(match[1]);
	const to = secondsOf(match[2]);
	if (to != null && to <= from) return UNREADABLE;
	return { from, to, end: Boolean(match[3] ?? match[5]), soFar: Boolean(match[4] ?? match[6]), total: secondsOf(match[7]) };
}

/**
 * The quality a file was saved in, by the name it has in --quality and in a
 * {quality} template: "Quality: 1080p60". It is a tag of its own (the keywords)
 * rather than more words in the description, because versions 4.17 and 4.18 take
 * a description with anything added for a damaged one, and would fetch again
 * every file that had it.
 */
export function formatQuality(name) {
	return `Quality: ${name}`;
}

/** The quality in a keywords tag, or null when it is not one written here. */
export function parseQuality(keywords) {
	return /^Quality: ([^\s,;]{1,64})$/.exec(String(keywords ?? ''))?.[1] ?? null;
}

/** Whether the video is still as long as when the file was saved. */
function sameLength(stretch, itemSec) {
	// A site can give a stream no length until it is over, so there may be more by now.
	if (!(itemSec > 0)) return !stretch.soFar;
	if (stretch.total == null) return false;
	// A running stream lists itself ahead of what can be fetched, so there any
	// growth at all means more to fetch.
	return itemSec <= stretch.total + (stretch.soFar ? 0.5 : LISTING_TOLERANCE_SECONDS);
}

/** Whether the stretch runs to the end of a video now `itemSec` long. */
function reachesEnd(stretch, itemSec) {
	if (!stretch.end) return false;
	return sameLength(stretch, itemSec) || (itemSec > 0 && stretch.to >= itemSec - LISTING_TOLERANCE_SECONDS);
}

/**
 * Whether a stretch says it includes everything from `from` to `to`, null
 * meaning the start and the end of the video. Going by the tag alone; the file
 * may still be shorter than it says.
 */
export function stretchCovers(stretch, { from = null, to = null, itemSec = null } = {}) {
	if (!(stretch.from <= (from ?? 0) + ROUNDING_SECONDS)) return false;
	if (to != null && stretch.to != null && stretch.to >= to - ROUNDING_SECONDS) return true;
	return reachesEnd(stretch, itemSec);
}

/** Seconds of video the file should have, by its tag; null when that is unknown. */
export function stretchSeconds({ from, to, end, soFar, total }) {
	if (total == null) return to == null ? null : to - from;
	// "Its end" has to be near the listed one, whatever position is given for it.
	// Within what a listing may be off by, the position is the better of the two:
	// near the end of a video that difference is much of a short range. An end
	// asked for a little past the listed one may not have been there.
	const farFromListed = to == null || to < total - LISTING_TOLERANCE_SECONDS;
	return (end && !soFar && farFromListed ? total : Math.min(to ?? total, total)) - from;
}

/**
 * Of files that each say which stretch they hold (`{ stretch, durationSec }`),
 * the ones that together hold everything from `from` to `to`, in order, or null.
 *
 * A file whose length is not what its tag says is left out. Overlaps do no
 * harm. A gap does, however short: a part begins exactly where the one before
 * it was cut, so there is none between parts that belong together. Only at the
 * end of the video (`openEnd`) is there slack, for the listing.
 */
export function chainStretches(entries, { from = 0, to, openEnd = false }) {
	if (to == null) return null;
	const usable = entries.filter(({ stretch, durationSec }) => {
		if (!stretch || stretch.to == null || durationSec == null) return false;
		const length = stretch.to - stretch.from;
		const short = Math.min(SHORT_TOLERANCE_SECONDS, Math.max(1, length * 0.05));
		return durationSec >= length - short && durationSec <= length + LONG_TOLERANCE_SECONDS;
	});
	const chain = [];
	let position = from ?? 0;
	for (;;) {
		let next = null;
		for (const entry of usable) {
			if (entry.stretch.from <= position + ROUNDING_SECONDS && entry.stretch.to > (next?.stretch.to ?? position)) next = entry;
		}
		if (!next) return null;
		chain.push(next);
		position = next.stretch.to;
		if (position >= to - (openEnd ? LISTING_TOLERANCE_SECONDS : ROUNDING_SECONDS)) return chain;
		if (openEnd && reachesEnd(next.stretch, to)) return chain;
	}
}
