/**
 * Chapters: the named stretches of a broadcast, such as each game played.
 *
 * A provider hands them over as `{ title, startSec, durationSec }`, measured
 * against the whole VOD. Everything here is pure, so the arithmetic that moves
 * them onto a slice of the VOD — a `--from`/`--to` range, or one part of a
 * `--split` download — and the text ffmpeg reads them from can be tested
 * without a network or an ffmpeg.
 */

// Below this, a chapter is the leftover of a boundary that fell a moment inside
// the range — a chapter a viewer could not even click on.
const MINIMUM_CHAPTER_SECONDS = 1;

/**
 * The chapters that fall inside [from, to), moved so the range starts at zero.
 *
 * A chapter that straddles an edge is cut at it rather than dropped: a part
 * that begins an hour into a game still starts inside that game, and should say
 * so. `to` of null means "to the end", where the chapters' own ends stand.
 */
export function chaptersInRange(chapters, { from = null, to = null } = {}) {
	const start = from ?? 0;
	const end = to ?? Infinity;

	return (chapters ?? [])
		.map((chapter) => {
			const chapterEnd = chapter.startSec + chapter.durationSec;
			const clippedStart = Math.max(chapter.startSec, start);
			const clippedEnd = Math.min(chapterEnd, end);
			return {
				title: chapter.title,
				startSec: clippedStart - start,
				durationSec: clippedEnd - clippedStart,
			};
		})
		.filter((chapter) => chapter.durationSec >= MINIMUM_CHAPTER_SECONDS);
}

/**
 * Escape a value for ffmpeg's metadata file format, where `=`, `;`, `#`, a
 * backslash and a line break all mean something and are written with a
 * backslash before them. The backslash goes first, or the others would be
 * escaped twice.
 */
export function escapeFfmetadata(value) {
	return String(value)
		.replace(/\r\n?/g, '\n')
		.replace(/[\\=;#\n]/g, (char) => `\\${char}`);
}

/**
 * The FFMETADATA document that carries chapters into the MP4.
 *
 * Times are written in milliseconds, which is what the sites measure in and
 * keeps the numbers whole. Only chapters go in here: the title, artist and the
 * rest are passed as `-metadata` flags, and repeating them in this file would
 * give the same tag two sources to disagree from.
 */
export function buildFfmetadata(chapters) {
	const lines = [';FFMETADATA1'];

	for (const chapter of chapters ?? []) {
		const start = Math.round(chapter.startSec * 1000);
		const end = Math.round((chapter.startSec + chapter.durationSec) * 1000);
		if (!(end > start)) continue;
		lines.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${start}`, `END=${end}`, `title=${escapeFfmetadata(chapter.title)}`);
	}

	return `${lines.join('\n')}\n`;
}
