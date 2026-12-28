import fs, { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';

// Characters no filesystem accepts, plus '!' — legal, but it triggers history
// expansion in interactive shells, which makes such files annoying to handle.
const ILLEGAL_CHARS = '<>:"/\\|?*!';
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// Letters that carry no combining mark, so NFD alone cannot reduce them.
const TRANSLITERATIONS = {
	ł: 'l', Ł: 'L',
	ø: 'o', Ø: 'O',
	đ: 'd', Đ: 'D',
	ð: 'd', Ð: 'D',
	ß: 'ss',
	æ: 'ae', Æ: 'AE',
	œ: 'oe', Œ: 'OE',
	þ: 'th', Þ: 'TH',
	ı: 'i',
};

/**
 * Reduce accented Latin letters to their plain form: ÓWKA → OWKA, żółć → zolc.
 * Scripts with no ASCII equivalent — Cyrillic, Greek, CJK — are left untouched,
 * because mangling them would be worse than keeping them. That includes their
 * combining marks: a Hindi vowel, a Thai tone, the voicing of a Japanese kana
 * and the breve of й are all marks to Unicode, and dropping them spells a
 * different word. Marks on anything but a letter (the selector in ❤️) still go:
 * keeping them would only rename files that resuming and skipping look for.
 */
function foldDiacritics(text) {
	let out = '';
	let keep = false; // whether the marks now being read belong to their letter
	for (const ch of text.normalize('NFD')) {
		if (/\p{M}/u.test(ch)) {
			if (keep) out += ch;
			continue;
		}
		keep = /\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch);
		out += TRANSLITERATIONS[ch] ?? ch;
	}
	return out.normalize('NFC');
}

function stripIllegalChars(text) {
	let out = '';
	for (const ch of text) {
		if (ch.codePointAt(0) < 0x20) continue; // control codes
		if (ILLEGAL_CHARS.includes(ch)) continue;
		out += ch;
	}
	return out;
}

/**
 * Strip the characters `oneChar` matches from both ends.
 *
 * What /^[…]+|[…]+$/g does, without its cost: a regex anchored only at the end
 * is retried from every position, and from each one inside a run it walks the
 * whole run before failing — quadratic in the run's length. A title of 40,000
 * dots took four seconds, and a hostile site sets the title.
 */
function trimEdges(text, oneChar) {
	let start = 0;
	let end = text.length;
	while (start < end && oneChar.test(text[start])) start += 1;
	while (end > start && oneChar.test(text[end - 1])) end -= 1;
	return text.slice(start, end);
}

/**
 * The longest file name ext4, NTFS, APFS and most others accept: 255 bytes
 * (NTFS counts UTF-16 units, which UTF-8 bytes never undercount).
 */
export const NAME_MAX_BYTES = 255;

/**
 * The most a name's own text — "<channel> - <date> - <title>", or one template
 * component — may take, in UTF-8 bytes. The rest of the 255 is what may still
 * be added to it, all at once in the worst case: a " [<id>]" when another
 * video already holds the name (39 bytes for Kick's 36-character ids), a
 * " (99)" from the free-name search, a " - part 999" from --split, and the
 * ".mp4.part.state" of an unfinished download — the longest of the files kept
 * next to it. The ".2" of a second one (see working.js) needs no room of its
 * own: a --split part never gets one, and " - part 999" is longer.
 *
 * Every name at or under this is exactly what it was when the cap counted
 * characters, so partial downloads and registers on disk are still found.
 */
export const STEM_MAX_BYTES = NAME_MAX_BYTES - ' [00000000-0000-0000-0000-000000000000]'.length - ' (99)'.length - ' - part 999'.length - '.mp4.part.state'.length;

/** Whether `text` ends in the first half of a surrogate pair. */
function endsMidPair(text) {
	const last = text.charCodeAt(text.length - 1);
	return last >= 0xd800 && last <= 0xdbff;
}

/** `text` cut to `length` UTF-16 units, backing off rather than halving an emoji. */
function sliceWhole(text, length) {
	const cut = text.slice(0, length);
	return endsMidPair(cut) ? cut.slice(0, -1) : cut;
}

let graphemeSegmenter;

/** Grapheme clusters where the runtime can tell them, code points otherwise. */
function* clusters(text) {
	if (graphemeSegmenter === undefined) {
		graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
	}
	if (graphemeSegmenter) {
		for (const { segment } of graphemeSegmenter.segment(text)) yield segment;
	} else {
		yield* text;
	}
}

/**
 * The longest start of `text` that is at most `maxBytes` in UTF-8. The cut
 * falls between whole characters — never inside a multi-byte sequence or a
 * surrogate pair — and, where Intl.Segmenter exists, between whole graphemes,
 * so a flag or a family emoji is kept or dropped as one.
 */
export function truncateBytes(text, maxBytes) {
	const value = String(text ?? '');
	if (Buffer.byteLength(value) <= maxBytes) return value;

	let out = '';
	let used = 0;
	for (const cluster of clusters(value)) {
		const size = Buffer.byteLength(cluster);
		if (used + size > maxBytes) break;
		out += cluster;
		used += size;
	}
	return out;
}

/**
 * Turn an arbitrary stream title into something every filesystem accepts, with
 * accents folded away so the name stays portable across systems and shells.
 * `fallback` stands in for a name that comes out empty or reserved (CON, NUL…).
 *
 * The name is capped twice: at `maxLength` characters, as it always was, and
 * at `maxBytes` of UTF-8, because file systems count bytes — a title in
 * Japanese takes three a character and would otherwise come out too long to
 * create. A name within both is exactly what it was before the byte cap.
 */
export function sanitizeFilename(name, maxLength = 120, fallback = 'video', maxBytes = STEM_MAX_BYTES) {
	let clean = trimEdges(stripIllegalChars(foldDiacritics(String(name ?? ''))).replace(/\s+/g, ' '), /[.\s]/).trim();

	if (clean.length > maxLength) clean = sliceWhole(clean, maxLength).trim();
	if (Buffer.byteLength(clean) > maxBytes) clean = trimEdges(truncateBytes(clean, maxBytes), /[.\s]/);
	if (!clean || RESERVED_WINDOWS_NAMES.test(clean)) clean = fallback;

	return clean;
}

/**
 * A title as a site gives it, or null. Without control characters: printed, an
 * escape sequence in one would be obeyed by the terminal.
 */
export function plainTitle(title) {
	return String(title ?? '').replace(/[\0-\x08\x0e-\x1f\x7f-\x9f]/g, '').trim() || null;
}

/**
 * Stream titles are advertising space: they routinely end in a run of chat
 * commands ("!sklep !skins !holy") that say nothing about the video. Strip
 * those, tidy the leftover punctuation, and keep the part worth reading.
 */
export function normalizeTitle(title, maxLength = 90) {
	let clean = String(title ?? '')
		.normalize('NFC')
		// A chat command is a lone "!word" token — drop it wherever it appears.
		.replace(/(^|\s)![\p{L}\p{N}_]+/gu, ' ');

	clean = trimEdges(
		stripIllegalChars(clean)
			.replace(/\s+/g, ' ')
			// Separators left dangling once the commands are gone.
			.replace(/\s*[-–—|]\s*(?=[-–—|]|$)/g, ' '),
		/[\s.,;:_-]/
	).trim();

	if (clean.length > maxLength) {
		const cut = sliceWhole(clean, maxLength);
		// Only back off to the previous space when the cut lands mid-word.
		const lastSpace = cut.lastIndexOf(' ');
		const endsOnWord = clean[maxLength] === ' ';
		clean = (endsOnWord || lastSpace <= maxLength * 0.6 ? cut : cut.slice(0, lastSpace))
			.replace(/[\s.,;:_-]+$/g, '')
			.trim();
	}

	return clean || 'untitled';
}

/**
 * "~" as the home folder. A shell leaves it as it is in "--output=~/x", and does
 * not touch it in quotes either.
 */
export function expandHome(path, platform = process.platform) {
	if (path === '~') return homedir();
	if (path.startsWith('~/')) return join(homedir(), path.slice(2));
	// Neither cmd nor PowerShell expands "~" for a program, so on Windows it
	// arrives as typed, with its own separator. Elsewhere "~\x" is a real name.
	if (platform === 'win32' && path.startsWith('~\\')) return join(homedir(), path.slice(2));
	return path;
}

/**
 * Work out where a download should land.
 *
 * An explicit --dir wins, then the ANY_DL_DIR environment variable, then the
 * current directory — which keeps the default behaving like any other CLI tool.
 */
export function resolveOutputDir({ dir, envDir, channel, perChannel = false, cwd = process.cwd(), platform = process.platform }) {
	const base = expandHome(String(dir || envDir || cwd), platform);
	const absolute = isAbsolute(base) ? base : resolve(cwd, base);

	if (!perChannel || !channel) return absolute;

	return join(absolute, sanitizeFilename(channel, 60));
}

const PATH_PROBLEMS = {
	EACCES: 'there is no permission to write there',
	EPERM: 'there is no permission to write there',
	EROFS: 'the disk is read-only',
	ENOTDIR: 'one of the folders in it is a file',
	EEXIST: 'there is a file by that name where a folder should be',
	ENAMETOOLONG: 'the name is too long',
	ENOENT: 'the folder or the drive is not there',
	ENOSPC: 'the disk is full',
};

/** Why nothing can be saved at `path`, for the user; null when `error` is about something else. */
export function unusablePath(path, error) {
	const why = PATH_PROBLEMS[error?.code];
	return why ? new UserFacingError(`Cannot save to ${path}: ${why}.`, 'Choose another place with --dir or --output.') : null;
}

/**
 * Free space on the filesystem holding `path`, in bytes.
 *
 * Uses the space available to an unprivileged user, not the raw free blocks, so
 * it matches what `df` reports. Returns null when it cannot be determined —
 * statfsSync arrived in Node 18.15 — and callers must treat that as "unknown"
 * rather than "no space".
 */
export function freeSpaceBytes(path) {
	if (typeof fs.statfsSync !== 'function') return null;

	try {
		const { bavail, bsize } = fs.statfsSync(path);
		const free = Number(bavail) * Number(bsize);
		return Number.isFinite(free) && free >= 0 ? free : null;
	} catch {
		return null;
	}
}

/**
 * Append " (2)", " (3)", … until the path is free, so we never clobber a finished download.
 *
 * An absolute filename stands on its own rather than being nested under `dir`.
 */
export function uniquePath(dir, filename) {
	const full = resolve(dir, filename);
	const ext = extname(full);
	const stem = full.slice(0, full.length - ext.length);

	let candidate = full;
	let counter = 2;
	while (existsSync(candidate)) {
		candidate = `${stem} (${counter})${ext}`;
		counter += 1;
	}
	return candidate;
}

/**
 * Parse "90", "1:30", "01:23:45" or "00:00:04.5" into seconds.
 * Returns null when the input is not a valid timecode.
 */
export function parseTimecode(input) {
	if (input == null) return null;
	const raw = String(input).trim();
	if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(raw)) return null;

	const parts = raw.split(':').map(Number);
	if (parts.some((n) => Number.isNaN(n))) return null;

	return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * Parse a length written with a unit — "2h", "90m", "45min", "1.5 hours",
 * "30s" — into seconds, unrounded. Returns null for anything else, including a
 * bare number, whose unit would be a guess. Units can follow one another from the
 * largest down, "1h30m" or "1h2m3s", which is how Twitch's links give a
 * position. Every option that takes a time reads it through this, so all of them
 * accept the same words.
 */
export function parseUnitDuration(input) {
	if (input == null) return null;
	const text = String(input).trim().toLowerCase();
	const joined = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
	if (text && joined) return Number(joined[1] ?? 0) * 3600 + Number(joined[2] ?? 0) * 60 + Number(joined[3] ?? 0);
	const match = text.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|seconds)$/);
	if (!match) return null;
	const unit = match[2];
	const factor = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
	return Number(match[1]) * factor;
}

/**
 * Every timestamp a site hands us, whatever shape it arrives in.
 *
 * Kick mixes two: "2026-08-07T17:28:32+00:00" in some responses and
 * "2026-08-07 17:28:32" in others. The second is UTC as well, but Date() reads
 * it as local time — so the offset is pinned explicitly. Twitch only ever sends
 * the first form, and passes through unchanged.
 */
export function parseTimestamp(value) {
	if (!value) return null;

	let text = String(value).trim().replace(' ', 'T');
	if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) text += 'Z';

	const date = new Date(text);
	return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Whether a site-supplied address is a plain http(s) URL. ffmpeg would also
 * open file:, concat:, subfile:, tcp: and many more, so anything else is
 * refused before it gets that far.
 */
export function isWebUrl(value) {
	if (typeof value !== 'string') return false;
	try {
		const { protocol } = new URL(value);
		return protocol === 'https:' || protocol === 'http:';
	} catch {
		return false;
	}
}

export function isUuid(value) {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Kick migrated its VOD ids to UUIDv7, whose first 48 bits are a millisecond
 * timestamp — and for a VOD that timestamp is exactly the stream's start time.
 * That is what lets us match a new-style link against the older API.
 * Returns null for any other UUID version.
 */
export function uuidV7Timestamp(uuid) {
	if (!isUuid(uuid) || uuid[14] !== '7') return null;

	const milliseconds = parseInt(uuid.replace(/-/g, '').slice(0, 12), 16);
	if (!Number.isFinite(milliseconds)) return null;

	const date = new Date(milliseconds);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Errors we raise ourselves — printed as a plain message instead of a stack trace. */
export class UserFacingError extends Error {
	constructor(message, hint) {
		super(message);
		this.name = 'UserFacingError';
		this.hint = hint;
	}
}
