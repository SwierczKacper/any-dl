/**
 * Chapters: the named stretches of a broadcast, such as each game played.
 *
 * A provider hands them over as `{ title, startSec, durationSec }`, measured
 * against the whole VOD. Everything here is pure, so the arithmetic that moves
 * them onto a slice of the VOD — a `--from`/`--to` range, or one part of a
 * `--split` download — and the text ffmpeg reads them from can be tested
 * without a network or an ffmpeg.
 */

import { formatDuration } from './ui.js';
import { UserFacingError } from './util.js';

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

/**
 * `--chapter <name>`: the chapters whose title contains `name`, ignoring case.
 *
 * A title equal to the name wins over titles that merely contain it, so
 * "minecraft" picks "Minecraft" and not also "Minecraft Dungeons". A game played
 * twice in one stream is two chapters with one title, and both are returned.
 */
export function matchChapters(chapters, name) {
	const wanted = normalizeName(name);
	if (!wanted) return [];
	const containing = (chapters ?? []).filter((chapter) => normalizeName(chapter.title).includes(wanted));
	const exact = containing.filter((chapter) => normalizeName(chapter.title) === wanted);
	return exact.length > 0 ? exact : containing;
}

function normalizeName(value) {
	return String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** "00:00:00  Fortnite" per chapter or planned part, times against the whole VOD. */
function chapterList(chapters) {
	return chapters.map((chapter) => `${formatDuration(chapter.startSec ?? chapter.from)}  ${chapter.title}`);
}

function noChapters() {
	return new UserFacingError(
		'This video has no chapters to choose from.',
		'Twitch only marks chapters when the game changes during a stream, and Kick has none. Give the range with --from and --to (or --length) instead.'
	);
}

function noMatch(name, chapters) {
	return new UserFacingError(
		`No chapter matches "${name}". The chapters are:\n${chapterList(chapters).map((line) => `  ${line}`).join('\n')}`,
		'--chapter matches any part of a title, ignoring case.'
	);
}

/**
 * The range one `--chapter` picks: `{ from, to, title }` in seconds against the
 * whole VOD. Exactly one chapter has to match. Several are refused with their
 * times rather than one being guessed, and so is a game played twice — joined
 * into one file it would hold everything played in between.
 *
 * The range is the one `--split chapters` would give that chapter's part, so the
 * two never disagree: it runs until the next chapter begins, the first chapter
 * from the start of the video and the last to `durationSec`. A stretch no marker
 * covers belongs to the chapter before it, as the player shows it.
 */
export function chapterRange(chapters, name, durationSec = null) {
	if (!chapters?.length) throw noChapters();
	const matches = matchChapters(chapters, name);
	if (matches.length === 0) throw noMatch(name, chapters);
	if (matches.length > 1) {
		throw new UserFacingError(
			`"${name}" matches ${matches.length} chapters:\n${chapterList(matches).map((line) => `  ${line}`).join('\n')}`,
			'Give more of the title to pick one, or add --split chapters to save each match as a file of its own.'
		);
	}
	const [chapter] = matches;
	const ordered = [...chapters].sort((a, b) => a.startSec - b.startSec);
	const first = ordered[0] === chapter;
	const next = ordered.find((other) => other.startSec > chapter.startSec);
	const ownEnd = chapter.startSec + chapter.durationSec;
	const to = next ? next.startSec : Math.max(durationSec ?? ownEnd, ownEnd);
	return { from: first ? 0 : chapter.startSec, to, title: chapter.title };
}

/**
 * `--split chapters --chapter <name>...`: only the planned parts whose game one
 * of the names matches, numbered again from 1 so the files read "part 1 of 2"
 * rather than "part 4 of 9" with gaps. A name that matches none of the parts is
 * an error, never silently dropped — it is most likely a typo.
 *
 * Matched against the parts rather than the raw chapters, because planning may
 * fold a chapter of a few seconds into its neighbour, and the parts are what
 * gets saved.
 */
export function keepChapterParts(parts, names, chapters = parts) {
	const kept = new Set();
	for (const name of names) {
		const matches = matchChapters(parts, name);
		if (matches.length === 0) throw noMatch(name, chapters);
		for (const part of matches) kept.add(part);
	}
	return parts.filter((part) => kept.has(part)).map((part, i) => ({ ...part, index: i + 1 }));
}
