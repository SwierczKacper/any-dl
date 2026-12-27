import { readdirSync, readFileSync } from 'node:fs';
import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chaptersInRange, keepChapterParts } from './chapters.js';
import { writeFailure } from './downloader.js';
import { lockedByAnother } from './lock.js';
import { readMp4Tags } from './mp4tags.js';
import { parseStretch } from './stretch.js';
import { formatDuration } from './ui.js';
import { NAME_MAX_BYTES, parseUnitDuration, sanitizeFilename, UserFacingError } from './util.js';

/**
 * Splitting one long download into several files.
 *
 * A 22-hour stream is 87 GB at 1080p60, and assembling it needs twice that at
 * once — more than most machines have free. The way through is to take it in
 * ranges, moving each finished file off the disk before the next one starts.
 *
 * The register is what makes that work. Progress is recorded in a file beside
 * the output, never inferred from which parts are present, because the whole
 * point is that the user moves finished parts away and deletes them: a tool
 * that looked at the directory would see part 1 missing and fetch it again.
 */

const REGISTRY_VERSION = 1;

/** Keep a little back, so finishing a part never leaves the disk completely dry. */
const FREE_SPACE_MARGIN = 0.9;
/**
 * Planning is stricter than the check that admits a part, deliberately.
 *
 * Sizing a part against the same margin it is later tested with puts it exactly
 * on the limit, so anything occupying space in between — a `.part` left by an
 * interrupted run, most obviously — makes the very first part fail the check
 * that was supposed to have made room for it.
 */
const SPLIT_PLANNING_MARGIN = 0.8;
// A part is on disk twice while ffmpeg writes the MP4 beside the pieces.
const PEAK_MULTIPLIER = 2;

const UNITS = {
	gb: 1024 ** 3,
	g: 1024 ** 3,
	mb: 1024 ** 2,
	tb: 1024 ** 4,
	t: 1024 ** 4,
};

/**
 * Turn `--split` into a number of seconds per part.
 *
 * Accepts a duration ("2h", "90m", "45min"), a size ("10GB", "500MB") which is
 * converted through the variant's bitrate, or "auto" to fit what is free.
 */
export function parseSplit(value, { bytesPerSecond = null, freeBytes = null } = {}) {
	const wanted = String(value ?? '').trim().toLowerCase();
	if (!wanted) throw new UserFacingError('--split needs a value, e.g. 2h, 10GB, auto, or chapters.');
	// 4G is a size and 90m a time. Read as minutes, 500M would be parts of 8 hours.
	const unclear = /^\s*(\d+(?:\.\d+)?)\s*M\s*$/.exec(value);
	if (unclear) {
		throw new UserFacingError(`--split ${unclear[1]}M could be minutes or megabytes.`, `Write ${unclear[1]}m for minutes, or ${unclear[1]}MB for megabytes.`);
	}

	if (wanted === 'auto') {
		if (!bytesPerSecond || !freeBytes) {
			throw new UserFacingError(
				'--split auto needs to know the size of the stream and the free space.',
				'Give a size or a duration instead, e.g. --split 10GB or --split 2h.'
			);
		}
		// Halved for the peak, then trimmed again so the disk is never filled to
		// the last byte. Everything about this number is deliberately pessimistic.
		const budget = (freeBytes * SPLIT_PLANNING_MARGIN) / PEAK_MULTIPLIER;
		const seconds = Math.floor(budget / bytesPerSecond);
		if (seconds < 60) {
			throw new UserFacingError(
				'There is not enough free space to split this into usable parts.',
				'Free some space, or choose a lower quality with --quality.'
			);
		}
		return seconds;
	}

	const duration = parseUnitDuration(wanted);
	if (duration != null) {
		const seconds = Math.floor(duration);
		if (seconds < 1) throw new UserFacingError('--split must be at least one second.');
		return seconds;
	}

	const size = wanted.match(/^(\d+(?:\.\d+)?)\s*(tb|t|gb|g|mb)$/);
	if (size) {
		if (!bytesPerSecond) {
			throw new UserFacingError(
				'A size for --split needs a known bitrate, which this item does not have.',
				'Give a duration instead, e.g. --split 2h.'
			);
		}
		const bytes = Number(size[1]) * UNITS[size[2]];
		const seconds = Math.floor(bytes / bytesPerSecond);
		if (seconds < 1) throw new UserFacingError('--split is smaller than a single second of video.');
		return seconds;
	}

	throw new UserFacingError(
		`--split does not understand "${value}".`,
		'Use a duration (2h, 90m), a size (10GB), auto, or chapters.'
	);
}

/**
 * Cut [from, to) into consecutive ranges of at most `splitSeconds`.
 *
 * A final remainder shorter than a tenth of a part is folded into the one
 * before it: a 22-hour stream split at 4 hours would otherwise end with a
 * two-minute file, which is a nuisance rather than a part.
 */
export function planParts({ from = 0, to, splitSeconds }) {
	if (!(to > from)) throw new UserFacingError('Nothing to split: the range is empty.');
	if (!(splitSeconds > 0)) throw new UserFacingError('--split must be a positive duration.');

	const parts = [];
	let start = from;

	while (start < to) {
		const end = Math.min(start + splitSeconds, to);
		parts.push({ index: parts.length + 1, from: start, to: end });
		start = end;
	}

	if (parts.length > 1) {
		const last = parts.at(-1);
		if (last.to - last.from < splitSeconds / 10) {
			parts.pop();
			parts.at(-1).to = last.to;
		}
	}

	return parts;
}

/** `--split chapters`: one part per chapter instead of one per stretch of time. */
export function isChapterSplit(value) {
	return String(value ?? '').trim().toLowerCase() === 'chapters';
}

// A chapter this short is a game picked and dropped again a moment later. As a
// file of its own it is hardly worth having, and one shorter than the gap
// between keyframes comes out of ffmpeg empty, which would stop the run.
const SHORTEST_CHAPTER_PART = 10;

/**
 * Cut [from, to) at the chapter boundaries: one part per chapter, each carrying
 * the chapter's title so the file can be named after the game.
 *
 * Chapters are measured against the whole VOD, and so are the parts — the same
 * shape planParts() produces, so the rest of the machinery cannot tell them
 * apart. A chapter cut by either edge of the range is shortened, not dropped,
 * and one under SHORTEST_CHAPTER_PART is folded into its neighbour.
 */
export function planChapterParts({ chapters, from = 0, to = null }) {
	if (!chapters?.length) {
		throw new UserFacingError(
			'This video has no chapters to split by.',
			'Twitch only marks chapters when the game changes during a stream, and Kick has none. Split by time instead, e.g. --split 2h.'
		);
	}

	const start = from ?? 0;
	const inRange = chaptersInRange(chapters, { from: start, to }).map((chapter) => ({
		title: chapter.title,
		from: start + chapter.startSec,
		to: start + chapter.startSec + chapter.durationSec,
	}));

	if (inRange.length === 0) {
		throw new UserFacingError(
			'None of the chapters fall inside the --from / --to range.',
			'Widen the range, or split by time instead, e.g. --split 2h.'
		);
	}

	// The parts must cover the whole range, chapters or not: a stretch before the
	// first marker, between two, or after a last one whose length falls short of
	// the end would otherwise never be fetched by anything. Each chapter runs
	// until the next begins, the first from the start of the range and the last
	// to its end — which also keeps two overlapping markers from saving the
	// same minutes twice.
	inRange[0].from = start;
	for (let i = 0; i < inRange.length - 1; i += 1) inRange[i].to = inRange[i + 1].from;
	if (to != null) inRange[inRange.length - 1].to = to;

	const parts = [];
	for (const chapter of inRange) {
		const previous = parts.at(-1);
		if (previous && chapter.to - chapter.from < SHORTEST_CHAPTER_PART) {
			previous.to = chapter.to;
		} else if (previous && previous.to - previous.from < SHORTEST_CHAPTER_PART) {
			// Only the first part can still be this short: everything after it was
			// folded backwards already. It goes forwards into the next one instead.
			previous.to = chapter.to;
			previous.title = chapter.title;
		} else {
			parts.push({ ...chapter });
		}
	}

	return parts.map((part, i) => ({ index: i + 1, from: part.from, to: part.to, title: part.title }));
}

/**
 * --split chapters with --chapter names: the chapter plan, keeping only the
 * parts of the games named. Without names it is the plan as it always was.
 */
export function planChapterSplit({ chapters, from, to, names }) {
	const parts = planChapterParts({ chapters, from, to });
	return names?.length ? keepChapterParts(parts, names, chapters) : parts;
}

/**
 * What a register made by --split chapters is keyed on: the names given to
 * --chapter as well, so keeping other games next time makes a new plan rather
 * than resuming one that leaves them out. Without names it is 'chapters', the
 * same as before --chapter existed, so registers already on disk still match.
 */
export function chapterSplitMode(names = []) {
	if (!names.length) return 'chapters';
	const normalized = [...new Set(names.map((name) => name.trim().replace(/\s+/g, ' ').toLowerCase()))].sort();
	return `chapters=${normalized.join('|')}`;
}

/**
 * Identifies the download a register belongs to, so an unrelated one is refused.
 *
 * `mode` is only added for a plan that is not by time. A time-based signature
 * must stay exactly what it has always been, or every register already on disk
 * would stop matching and its download would start over.
 */
export function registrySignature({ provider, id, quality, from, to, mode = null }) {
	const fields = [provider, id, quality ?? 'default', Math.round(from ?? 0), Math.round(to ?? 0)];
	if (mode) fields.push(mode);
	return fields.join(':');
}

// How far the end of a video may move between two looks at it: listings round,
// and one shot at a "whole video" must not become another for a second's sake.
const END_TOLERANCE_SECONDS = 2;

/**
 * The fields of a signature, or null for something that is not one. Ids and
 * quality names hold no colon; the names given to --chapter may.
 */
export function parseSignature(signature) {
	const match = /^([^:]+):([^:]+):([^:]*):(\d+):(\d+)(?::(chapters(?:=.*)?))?$/s.exec(String(signature ?? ''));
	if (!match) return null;
	const [, provider, id, quality, from, to, mode = null] = match;
	return { provider, id, quality, from: Number(from), to: Number(to), mode };
}

/**
 * Whether two signatures are the same download: equal, or for a run up to the
 * end of the video (`openEnd`) equal but for an end that moved by a second or
 * two.
 */
function sameDownload(signature, wanted, openEnd) {
	if (signature === wanted) return true;
	const a = parseSignature(signature);
	const b = parseSignature(wanted);
	if (!openEnd || !a || !b) return false;
	const same = ['provider', 'id', 'quality', 'from', 'mode'].every((field) => a[field] === b[field]);
	return same && Math.abs(a.to - b.to) <= END_TOLERANCE_SECONDS;
}

/**
 * Whether a register's last part ended before the length then listed, as it does
 * on a running stream, and the video, `length` long by now, may have gone on
 * since. A length that is still the same says nothing new: there may never be
 * more. A shorter one does, for a stream can end just before the length it had.
 */
function endedShort(register, to, length) {
	const last = register?.parts?.at?.(-1);
	const listed = last?.listed ?? parseSignature(register?.signature)?.to;
	return last?.savedTo != null && Math.abs(length - listed) > 0.5 && to > last.savedTo + END_TOLERANCE_SECONDS;
}

/**
 * Whether what a register describes includes everything between `from` and
 * `to` of this item, whatever the quality and wherever it was cut. One that
 * kept only the games named with --chapter never does. `openEnd` as above; with no
 * `to` at all the length is unknown, and then nothing can be said to cover it.
 */
export function registerCovers(register, { provider, id, from, to, openEnd = false, length = to }) {
	const has = parseSignature(register?.signature);
	if (!has || has.provider !== provider || has.id !== String(id)) return false;
	if (has.mode?.startsWith('chapters=')) return false;
	if (has.from > Math.round(from ?? 0)) return false;
	if (endedShort(register, to, length)) return false;
	return to != null && has.to >= Math.round(to) - (openEnd ? END_TOLERANCE_SECONDS : 0);
}

/** "<stem>.mp4", "<stem> (2).mp4", … — the names one download's parts may be numbered from. */
function numberedName(file, n) {
	const ext = /\.mp4$/i.exec(file)?.[0] ?? '';
	return n === 1 ? file : `${file.slice(0, file.length - ext.length)} (${n})${ext}`;
}

// macOS and Windows take "A.mp4" and "a.mp4" for one file, and macOS two ways
// of writing one accented letter as well.
const comparable = (name) => {
	const text = name.normalize('NFC');
	return process.platform === 'win32' || process.platform === 'darwin' ? text.toLowerCase() : text;
};

/**
 * The registers under a name and its numbered variants, lowest number first:
 * `[{ n, file, register }]`, `file` being the name the parts are numbered from
 * and `register` null when it cannot be read.
 */
export function numberedRegisters(dir, file, { entries = listNames(dir), read = readJsonSync } = {}) {
	const stem = comparable(file.replace(/\.mp4$/i, ''));
	const found = [];
	for (const entry of entries) {
		const name = comparable(entry);
		if (!name.startsWith(stem)) continue;
		const match = /^(?: \(([2-9]|[1-9]\d+)\))?\.parts\.json$/.exec(name.slice(stem.length));
		if (!match) continue;
		const n = Number(match[1] ?? 1);
		found.push({ n, file: numberedName(file, n), register: read(join(dir, entry)) });
	}
	return found.sort((a, b) => a.n - b.n);
}

/** Whether any file is named like a part of `file`, finished or not. */
function hasPartFiles(file, entries) {
	const prefix = comparable(`${file.replace(/\.mp4$/i, '')} - part `);
	return entries.some((entry) => {
		const name = comparable(entry);
		return name.startsWith(prefix) && /^\d{2,}(?: - .*)?\.mp4(?:(?:\.sound)?\.part(?:\.state)?)?$/i.test(name.slice(prefix.length));
	});
}

/**
 * Whether a register is this very download from when the video was shorter: a
 * VOD split while its stream was still running, asked for again since.
 *
 * Only a register that says it ran to the end of the video as it then was
 * (`openEnd`) qualifies. The same range asked for with --to is finished when it
 * is finished, and one written before this was recorded could be either.
 */
function grownSince(register, wanted, openEnd) {
	const has = parseSignature(register?.signature);
	const wants = parseSignature(wanted);
	if (register?.openEnd !== true || !has || !wants) return false;
	const same = ['provider', 'id', 'quality', 'from', 'mode'].every((field) => has[field] === wants[field]);
	// The listed end may be a second or two off. An end asked for is exact.
	return same && wants.to > has.to + (openEnd ? END_TOLERANCE_SECONDS : 0);
}

/**
 * Whether a register is a plan of this item that nothing was ever saved from,
 * so that its name can go to another download of the same item.
 *
 * Parts moved away since are marked done, and one done part is enough to keep
 * the plan. A register that was edited and disagrees with itself (a finished
 * part's file or size still noted, a re-cut made after finished parts) is not
 * taken for empty, and neither is one that could not be loaded as it is.
 */
export function isUnusedPlan(register, wanted) {
	const has = parseSignature(register?.signature);
	const wants = parseSignature(wanted);
	if (!has || !wants || has.provider !== wants.provider || has.id !== wants.id) return false;
	if (register.complete || !wellFormedRegister(register)) return false;
	if (register.parts.some((part) => part.done || part.file != null || part.bytes != null)) return false;
	return register.replans == null || (Array.isArray(register.replans) && register.replans.every((replan) => replan?.afterPart === 0));
}

/**
 * Which name a --split download's parts are numbered from.
 *
 * `file` itself, unless something that is not this download is there already:
 * another plan's register (a different range, quality or choice of chapters),
 * or parts whose register is gone. Starting from "part 01" then would write
 * over them, so the download moves on to "<name> (2)", "(3)" and so on.
 *
 * A register of this very download always wins, whatever its number, so a
 * resumed run finds its own. With `grows` (no --to was given), so does the
 * register of this download from when the video was shorter, see grownSince.
 * Only then is a free name taken: one with no
 * register, not even an unreadable one, and no file named like its parts. A
 * plan of this item that nothing was saved from (isUnusedPlan) leaves its name
 * free too, unless another run holds the lock on it.
 *
 * `pastEnd` is the signature this download had before 4.23.0 when its --to is past
 * the end of the video: parts were planned up to it, and those that do not exist
 * kept it from finishing. Such a register is taken over and cut to the video,
 * which is `length` seconds long (see cutToEnd and checkPlan). `chapters` are the
 * parts a split by chapter would have now.
 *
 * Resolves `{ file, registry, why }`: registry is null for a new plan, and why
 * says what is under the plain name when another had to be used. `changed` is there,
 * and true, when the registry differs from the one on disk and is to be saved
 * before anything else. `grown` is
 * there, and true, when the registry has yet to be extended (extendPlan) to the
 * length the video has now, and `longer` when that has been done (growChapters).
 * `replaces`
 * is there only when the new plan takes the place of an unused one, and says
 * how that one differed.
 */
export async function claimPartsName({ dir, file, signature, openEnd = false, grows = false, pastEnd = null, length = null, chapters = null, onWait = null }) {
	const entries = listNames(dir);
	const registers = numberedRegisters(dir, file, { entries });
	const first = registers.find((entry) => entry.n === 1);
	const whyNot = () => {
		if (first) return describeRegister(first.register, signature, grows);
		return hasPartFiles(file, entries) ? 'parts without their .parts.json' : null;
	};

	for (const entry of registers) {
		if (!sameDownload(entry.register?.signature, signature, openEnd)) continue;
		if (grows && grownSince(entry.register, signature, openEnd)) continue;
		const registry = await loadRegistry(registryPath(join(dir, entry.file)), entry.register.signature);
		if (!registry) continue;
		const why = entry.n === 1 ? null : whyNot();
		const checked = checkPlan(dir, entry.file, registry, { to: parseSignature(signature).to, length: length ?? undefined, openEnd, chapters });
		if (checked) return { file: entry.file, why, ...claimedAs(checked, registry) };
	}

	for (const entry of pastEnd ? registers : []) {
		const registry = await loadRegistry(registryPath(join(dir, entry.file)), pastEnd);
		const cut = registry && cutToEnd(dir, entry.file, registry, signature, chapters);
		if (cut) return { file: entry.file, why: entry.n === 1 ? null : whyNot(), ...claimedAs(cut) };
	}

	// The longest of them, should there be several: it has the most to keep.
	const shorter = grows ? registers.filter((entry) => grownSince(entry.register, signature, openEnd)) : [];
	shorter.sort((a, b) => parseSignature(b.register.signature).to - parseSignature(a.register.signature).to);
	for (const entry of shorter) {
		const registry = await loadRegistry(registryPath(join(dir, entry.file)), entry.register.signature);
		if (!registry) continue;
		if (isChapterRegistry(registry)) {
			const longer = growChapters(dir, entry.file, registry, { signature, chapters, openEnd });
			if (longer) return { file: entry.file, registry: longer, why: entry.n === 1 ? null : whyNot(), changed: true, longer: true };
			continue;
		}
		if (!(planSeconds(registry) > 0)) continue;
		const checked = checkPlan(dir, entry.file, registry, { to: parseSignature(signature).to, length: length ?? undefined, openEnd });
		return { file: entry.file, why: entry.n === 1 ? null : whyNot(), ...claimedAs({ ...checked, grown: true }) };
	}

	const taken = new Map(registers.map((entry) => [entry.n, entry.register]));
	for (let n = 1; ; n += 1) {
		const name = numberedName(file, n);
		if (hasPartFiles(name, entries)) continue;
		if (taken.has(n) && (!isUnusedPlan(taken.get(n), signature) || (await lockedByAnother(join(dir, name), { onWait })))) continue;
		return {
			file: name,
			registry: null,
			why: n === 1 ? null : whyNot(),
			...(taken.has(n) && { replaces: differences(taken.get(n).signature, signature).join(', ') }),
		};
	}
}

/** What checkPlan() found, as claimPartsName() says it; `asItWas` when it found nothing. */
function claimedAs({ registry, changed, grown }, asItWas = registry) {
	return { registry: changed || grown ? registry : asItWas, ...(changed && { changed: true }), ...(grown && { grown: true }) };
}

/** What a finished part says it holds (see parseStretch), or null when it is not there or does not say. */
function stretchOfPart(dir, file, registry, part) {
	const name = part.file ?? registryPartFilename(file, registry, part);
	const tags = readMp4Tags(join(dir, name));
	const stretch = parseStretch(tags?.description);
	return stretch?.to != null && Math.abs(stretch.from - part.from) < 1 ? { ...stretch, link: tags.comment } : null;
}

/**
 * Check a register against what its parts really hold: `{ registry, changed,
 * grown }`, or null when its plan cannot be put right and is to be left alone.
 *
 * A part cut short by the end of a running stream holds less than was planned for
 * it. The register says so in `savedTo`, but not in every version, and then the
 * file does. Believed to be full, it leaves a hole nobody would notice. So each
 * finished part has to reach the one after it, and the last one the end asked for
 * (`to`), unless the video, `length` long now, has not gone on since.
 *
 * One with others saved after it is fetched again whole, for those keep their
 * numbers. After the last one the plan goes on from where that ended: `grown`,
 * and then extendPlan() is still to be called. Unless the part to follow would
 * begin about where this one does, as on a stream that has stalled, where each run
 * would add one more; then this one is fetched again. `doubtLast` has the last one
 * fetched again also when nothing tells where it ended.
 *
 * A plan by chapter is only touched while the chapters are still the ones it was
 * made for: `chapters` are the parts it would have now. Otherwise null.
 */
export function checkPlan(dir, file, registry, { to, length = to, openEnd = false, doubtLast = false, chapters = null }) {
	const ends = registry.parts.map((part) => {
		if (!part.done) return null;
		const stretch = stretchOfPart(dir, file, registry, part);
		const at = part.savedTo ?? stretch?.to ?? null;
		const listed = part.listed ?? stretch?.total ?? parseSignature(registry.signature)?.to;
		const over = stretch && !stretch.soFar;
		return { at, listed, wentOn: over ? length > listed + END_TOLERANCE_SECONDS : Math.abs(length - listed) > 0.5 };
	});
	const last = registry.parts.findLastIndex((part) => part.done);
	if (last === -1) return { registry, changed: false, grown: false };

	const { complete, ...rest } = registry;
	const reopen = ({ savedTo, listed, file: name, bytes, ...part }) => ({ ...part, done: false, again: true });
	let changed = false;
	const parts = registry.parts.map((part, i) => {
		const { at } = ends[i] ?? {};
		// Its own end as well: with --chapter the next one can begin much later.
		if (i >= last || at == null || at >= Math.min(part.to, registry.parts[i + 1].from, to) - 0.5) return part;
		changed = true;
		return reopen(part);
	});

	const part = registry.parts[last];
	const { at, listed, wentOn } = ends[last];
	// Only the listed end of the video may be off, not where another part begins.
	const atTheEnd = openEnd && part.to >= to - END_TOLERANCE_SECONDS;
	const wanted = atTheEnd ? to - END_TOLERANCE_SECONDS : Math.min(part.to, to) - 0.5;
	// A part still to come may already take up where it ended.
	const followed = at != null && registry.parts[last + 1]?.from <= at + 0.5;
	const short = at != null && at < wanted && wentOn && !followed;
	const doubted = at == null && doubtLast;
	if (isChapterRegistry(registry)) {
		if (!changed && !short && !doubted && !(doubtLast && wentOn)) return { registry, changed: false, grown: false };
		if (!sameChapters(registry.parts, chapters, to)) return null;
		if (short || doubted) parts[last] = reopen(part);
		return changed || short || doubted ? { registry: { ...rest, parts }, changed: true, grown: false } : { registry, changed: false, grown: false };
	}
	if (short) {
		const ahead = Math.min(at, to - SHORTEST_ADDED_PART) - part.from;
		const ended = ahead < Math.min(SHORTEST_ADDED_PART, planSeconds(registry) / 2) ? reopen(part) : { ...part, savedTo: at, listed };
		return { registry: { ...rest, parts: [...parts.slice(0, last), ended] }, changed: true, grown: true };
	}
	if (doubted) {
		changed = true;
		parts[last] = reopen(part);
	} else if (at != null && at < part.to) {
		parts[last] = { ...part, savedTo: at, listed };
	}
	return { registry: changed ? { ...rest, parts } : { ...registry, parts }, changed, grown: false };
}

/**
 * Carry a plan by chapter on to `chapters`, the parts it would have now that the
 * video is longer; null when it is not the beginning of them.
 *
 * The games before the last one stay as they are, and new ones follow. The last
 * may still have been going when its part was saved. It is then fetched again
 * whole, for one game is one file, whatever moment it was asked for.
 */
function growChapters(dir, file, registry, { signature, chapters, openEnd }) {
	const had = registry.parts;
	const last = had.length - 1;
	if (!chapters || chapters.length < had.length) return null;
	const same = had.every((part, i) => {
		const { title, from, to } = chapters[i];
		if (part.title !== title || Math.abs(part.from - from) >= 1) return false;
		// The last can also end a little earlier: a game only just begun belonged to it.
		return i < last ? Math.abs(part.to - to) <= END_TOLERANCE_SECONDS : to > part.to - SHORTEST_CHAPTER_PART;
	});
	if (!same) return null;

	const { to: end } = parseSignature(signature);
	const { complete, ...rest } = registry;
	const parts = chapters.map((chapter, i) => {
		const part = had[i];
		if (!part?.done) return { ...chapter, done: false, ...(part?.again && { again: true }) };
		const held = part.savedTo ?? stretchOfPart(dir, file, registry, part)?.to ?? part.to;
		const slack = openEnd && chapter.to >= end - END_TOLERANCE_SECONDS ? END_TOLERANCE_SECONDS : 0.5;
		if (held >= chapter.to - slack) return { ...part, to: chapter.to };
		return { ...chapter, done: false, again: true };
	});
	return { ...rest, signature, nameWidth: Math.max(registry.nameWidth ?? 2, String(had.length).length), parts };
}

/** Whether the parts of a register, up to `to`, are the chapters in `plan`. */
function sameChapters(parts, plan, to) {
	return (
		plan?.length === parts.length &&
		plan.every((part, i) => part.title === parts[i].title && Math.abs(part.from - parts[i].from) < 1 && Math.abs(Math.min(part.to, to) - Math.min(parts[i].to, to)) <= END_TOLERANCE_SECONDS)
	);
}

/**
 * Whether the file at a part's place is the short one it is fetched again for,
 * and not somebody's own: from the same `link`, and ending before the part does.
 */
export function isShortCopy(dir, file, registry, part, link) {
	if (!part.again) return false;
	const stretch = stretchOfPart(dir, file, registry, part);
	return stretch != null && stretch.to < part.to - 0.5 && stretch.link === link;
}

/** A plan that went on past the end of the video, without what is not there; null when it cannot be. */
function cutToEnd(dir, file, registry, signature, chapters) {
	const { to } = parseSignature(signature);
	if (registry.parts.some((part) => part.done && part.from >= to)) return null;
	const checked = checkPlan(dir, file, registry, { to, openEnd: true, doubtLast: true, chapters });
	if (!checked) return null;
	const { complete, ...rest } = checked.registry;
	const parts = rest.parts.filter((part) => part.from < to).map((part) => (part.to > to ? { ...part, to } : part));
	return {
		registry: { ...rest, signature, nameWidth: Math.max(registry.nameWidth ?? 2, String(registry.parts.length).length), openEnd: true, parts },
		changed: true,
		grown: checked.grown,
	};
}

/** How one download of an item differs from the one wanted, in words. */
function differences(signature, wanted) {
	const has = parseSignature(signature);
	const wants = parseSignature(wanted);
	const differs = [];
	if (has.from !== wants.from || has.to !== wants.to) differs.push(`range ${formatDuration(has.from)} → ${formatDuration(has.to)}`);
	if (has.quality !== wants.quality) differs.push(`quality ${has.quality}`);
	if (has.mode !== wants.mode) {
		differs.push(has.mode == null ? 'cut by time' : has.mode === 'chapters' ? 'cut by chapter' : `only the chapters ${has.mode.slice('chapters='.length).split('|').join(', ')}`);
	}
	return differs;
}

/** What sets the download a register describes apart from the one wanted. */
function describeRegister(register, wanted, grows = false) {
	const has = parseSignature(register?.signature);
	const wants = parseSignature(wanted);
	if (!has || !wants) return 'a .parts.json that cannot be read';
	if (has.provider !== wants.provider || has.id !== wants.id) return 'parts of another video';
	const differs = differences(register.signature, wanted);
	if (grows && register.openEnd === true && differs.length === 1 && has.from === wants.from && has.to < wants.to) {
		return `parts of this video from when it was shorter (${formatDuration(has.to)})`;
	}
	if (differs.length > 0) return `parts of another download of this video (${differs.join(', ')})`;
	return isChapterRegistry(register) && wellFormedRegister(register) ? 'parts cut by the chapters this video had before' : 'a .parts.json that cannot be read';
}

function listNames(dir) {
	try {
		return readdirSync(dir);
	} catch (error) {
		// No folder yet holds no parts. One that cannot be listed might, and
		// guessing that it does not is how they would be written over.
		if (error.code === 'ENOENT') return [];
		throw new UserFacingError(
			`Could not look into ${dir} (${error.code ?? error.message}).`,
			'--split has to see which parts are there already, so as not to write over them. Check the permissions of the folder.'
		);
	}
}

function readJsonSync(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return null;
	}
}

export function registryPath(outputPath) {
	return `${outputPath.replace(/\.mp4$/i, '')}.parts.json`;
}

function wellFormedPart(part) {
	return (
		part != null &&
		typeof part === 'object' &&
		Number.isInteger(part.index) &&
		part.index >= 1 &&
		Number.isFinite(part.from) &&
		Number.isFinite(part.to) &&
		(part.title == null || typeof part.title === 'string') &&
		(part.file == null || typeof part.file === 'string')
	);
}

/** Whether a register has the shape this version writes and can go by. */
export function wellFormedRegister(registry) {
	if (registry?.version !== REGISTRY_VERSION) return false;
	if (!Array.isArray(registry.parts) || registry.parts.length === 0) return false;
	// Part file names are built from these fields, so a register edited by hand
	// — or planted in a shared folder — must not be able to name a file outside
	// the output directory: an index of "/../../x" would do exactly that.
	if (!registry.parts.every(wellFormedPart)) return false;
	return registry.nameWidth == null || (Number.isInteger(registry.nameWidth) && registry.nameWidth >= 0 && registry.nameWidth <= 6);
}

/**
 * Read the register, if it describes this same download.
 *
 * A mismatch is not an error: it means the register belongs to a different
 * quality or range, and this download goes under another name (claimPartsName).
 */
export async function loadRegistry(path, signature) {
	let registry;
	try {
		registry = JSON.parse(await readFile(path, 'utf8'));
	} catch {
		return null;
	}

	return registry?.signature === signature && wellFormedRegister(registry) ? registry : null;
}

// Windows refuses to rename over a file another program has open, a virus
// scanner or an indexer most often, and those let go within moments. Elsewhere
// the same codes mean missing permissions, which waiting does not cure.
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_WAITS_MS = [50, 100, 200, 400, 800];

/** Rename over an existing file, waiting out a brief hold on it on Windows. */
export async function renameOver(from, to, { platform = process.platform, renameFile = rename, wait = sleep } = {}) {
	const waits = platform === 'win32' ? RENAME_WAITS_MS : [];
	for (let attempt = 0; ; attempt += 1) {
		try {
			await renameFile(from, to);
			return;
		} catch (error) {
			if (attempt >= waits.length || !RENAME_BUSY.has(error.code)) throw error;
			await wait(waits[attempt]);
		}
	}
}

/**
 * Written to a temporary file and renamed over the old one, so a crash or a
 * full disk mid-write leaves the previous register whole rather than half of
 * the new one. With --replan that is the difference between one plan and none.
 */
export async function saveRegistry(path, registry, renaming) {
	const temporary = `${path}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(registry, null, 2)}\n`);
		await renameOver(temporary, path, renaming);
	} catch (error) {
		throw writeFailure(error);
	}
}

/** Every part saved: the register a finished run leaves behind. */
export function registryComplete(registry) {
	return Boolean(registry?.parts?.length) && registry.parts.every((part) => part.done);
}

export async function removeRegistry(path) {
	await rm(path, { force: true });
}

/**
 * The file name for one part: "<base> - part 03.mp4".
 *
 * Numbers are padded to the width of the largest, so the parts sort correctly
 * in a file manager — which is how they will be watched.
 *
 * A part cut at a chapter adds the chapter's title: "<base> - part 03 -
 * Exodus.mp4". Without a title the name is exactly what it has always been —
 * registers and finished parts on disk are matched by it.
 *
 * The title gets what is left of the 255 bytes a file name may take once the
 * base, the number and ".mp4.part.state" are counted, and at most 60
 * characters; with no room left at all the part goes without it.
 *
 * `minWidth` only comes from a re-planned register (see replanRemaining).
 */
export function partFilename(baseName, index, total, title = null, minWidth = 0) {
	const base = baseName.replace(/\.mp4$/i, '');
	const width = Math.max(2, String(total).length, minWidth);
	const numbered = `${base} - part ${String(index).padStart(width, '0')}`;
	const own = numbered.slice(numbered.lastIndexOf('/') + 1);
	const room = NAME_MAX_BYTES - Buffer.byteLength(`${own} - .mp4.part.state`);
	const label = title ? sanitizeFilename(title, 60, '', room) : '';
	return `${numbered}${label ? ` - ${label}` : ''}.mp4`;
}

/**
 * Whether there is room for one more part, given what it is expected to weigh.
 * `fetchedBytes` of it are on the disk already, left by a run that was stopped, and
 * need no room again. Without that, a part planned to fit could not be resumed.
 */
export function hasRoomFor(estimatedBytes, freeBytes, fetchedBytes = 0) {
	if (estimatedBytes == null || freeBytes == null) return true;
	return freeBytes * FREE_SPACE_MARGIN >= estimatedBytes * PEAK_MULTIPLIER - fetchedBytes;
}

/**
 * The name a part of this register is saved under.
 *
 * `nameWidth` is only ever written by a re-plan, so a register that was never
 * re-cut names its parts exactly as partFilename always has.
 */
export function registryPartFilename(baseName, registry, part) {
	return partFilename(baseName, part.index, registry.parts.length, part.title ?? null, registry.nameWidth ?? 0);
}

/**
 * The part length a register was planned with.
 *
 * Registers written before it was recorded do not carry it, and for those the
 * first part says it: every part but the last is exactly that long, and the
 * last can only be longer when a remainder was folded into it.
 */
export function planSeconds(registry) {
	if (Number.isFinite(registry?.splitSeconds) && registry.splitSeconds > 0) return registry.splitSeconds;
	const first = registry?.parts?.[0];
	return first ? first.to - first.from : null;
}

/**
 * Re-cut the parts not yet saved, leaving every finished one exactly as it is.
 *
 * Pure: returns a new register (or the same one, with `changed: false`, when
 * the new cut would be identical) and never touches a file. Parts are saved in
 * order, so the finished ones are a prefix, but for those fetched `again` (see
 * checkPlan), which stay as they are too. Any other register where they are not
 * has been edited by hand and is refused rather than guessed at.
 *
 * The parts still to come are renumbered on from the last finished one, so the
 * files keep sorting in order. Finished files cannot be renamed — they may
 * already have been moved away — so the number width only ever grows, and is
 * recorded so the next run names the remaining parts the same way.
 */
export function replanRemaining(registry, { splitSeconds, split = null, at = new Date().toISOString() }) {
	const parts = registry.parts;
	if (isChapterRegistry(registry)) {
		throw new UserFacingError(
			'This download is split by chapter, and --replan only re-cuts parts by time.',
			'Run it without --replan to carry on, one part per game.'
		);
	}
	const firstOpen = parts.findLastIndex((part) => part.done) + 1;
	if (firstOpen === parts.length) return { registry, changed: false };
	if (parts.slice(0, firstOpen).some((part) => !part.done && !part.again)) {
		throw new UserFacingError(
			'The parts register lists a finished part after one that is not, so it cannot be re-cut safely.',
			'Run without --replan to carry on with the plan it has.'
		);
	}

	const done = parts.slice(0, firstOpen);
	const from = parts[firstOpen].from;
	const to = parts.at(-1).to;
	const tail = planParts({ from, to, splitSeconds }).map((part) => ({
		...part,
		index: done.length + part.index,
		done: false,
	}));
	if (parts[firstOpen].again) tail[0].again = true;

	const before = parts.slice(firstOpen);
	const same =
		tail.length === before.length &&
		tail.every((part, i) => part.from === before[i].from && part.to === before[i].to);
	if (same) return { registry, changed: false };

	const oldWidth = registry.nameWidth ?? Math.max(2, String(parts.length).length);
	const total = done.length + tail.length;
	const nameWidth = Math.max(oldWidth, String(total).length);

	return {
		changed: true,
		registry: {
			...registry,
			...(split != null && { split }),
			splitSeconds,
			nameWidth,
			parts: [...done, ...tail],
			replans: [
				...(registry.replans ?? []),
				{
					at,
					afterPart: done.length,
					from,
					split,
					previous: { splitSeconds: planSeconds(registry), parts: parts.length },
					splitSeconds,
					parts: total,
				},
			],
		},
	};
}

// The least an extension fetches. Below the gap between keyframes ffmpeg would
// write nothing, and while a stream runs its listed length is a few seconds
// ahead of the pieces there are, so a shorter part might not exist yet.
const SHORTEST_ADDED_PART = 15;

/**
 * Carry a plan on to the length the video has now (see grownSince).
 *
 * Pure, like replanRemaining. Every finished part stays exactly as it is, and
 * so does every other but the last. That one was cut where the video ended at
 * the time: not yet saved, it is planned again from where it starts; saved, the
 * new parts follow it. They follow where it really ended (`savedTo`), which on a
 * running stream is some seconds before the length then listed.
 *
 * `signature` is that of the longer download. From here on the register stands
 * for it, and is no longer complete until the new parts are saved.
 */
export function extendPlan(registry, { signature, to, at = new Date().toISOString() }) {
	const last = registry.parts.at(-1);
	const kept = last.done ? registry.parts : registry.parts.slice(0, -1);
	const from = last.done ? Math.max(last.from, Math.min(last.savedTo ?? last.to, to - SHORTEST_ADDED_PART)) : last.from;
	const added = planParts({ from, to, splitSeconds: planSeconds(registry) }).map((part) => ({
		...part,
		index: last.index - (last.done ? 0 : 1) + part.index,
		done: false,
	}));
	if (last.again) added[0].again = true;
	const { complete, ...rest } = registry;
	return {
		...rest,
		signature,
		parts: [...kept, ...added],
		extensions: [...(registry.extensions ?? []), { at, from, to, previous: { to: last.to, parts: registry.parts.length } }],
	};
}

/** What an extension did, in one line. */
export function extendNotice(before, after) {
	const last = before.parts.at(-1);
	const end = after.parts.at(-1).to;
	const finished = after.parts.filter((part) => part.done).length;
	const kept = finished === 0 ? 'no part was finished yet' : finished === 1 ? 'the finished part is kept' : `the ${finished} finished parts are kept`;
	return `The video has grown since this download was planned, from ${formatDuration(last.to < end ? last.to : (last.savedTo ?? last.from))} to ${formatDuration(end)}: carrying on to its new end; ${kept}.`;
}

/**
 * The line that opens a --split run: how many parts, how long, how far along.
 *
 * Always read off the register in use, never off --split as parsed this time:
 * a resumed run follows the plan it started with, and printing the new value
 * described parts that were never going to be cut.
 */
export function planHeadline(registry) {
	const total = registry.parts.length;
	const finished = registry.parts.filter((part) => part.done).length;
	if (isChapterRegistry(registry)) {
		return finished > 0
			? `${total} parts, one per chapter, ${finished} already done.`
			: `Splitting into ${total} parts, one per chapter.`;
	}
	const replanned = Boolean(registry.replans?.length);
	const length = formatDuration(partLength(registry, replanned ? registry.parts.filter((part) => !part.done) : registry.parts));

	if (finished === 0) return `Splitting into ${plural(total, 'part')} of about ${length}.`;
	if (replanned) return `${plural(total, 'part')}, ${finished} already done; the rest about ${length} each.`;
	return `${plural(total, 'part')} of about ${length}, ${finished} already done.`;
}

/**
 * How long the given parts run, for display: the planned length, but never
 * more than the longest of them. --split auto on a roomy disk plans parts of
 * days; a two-minute range cut that way is one part of two minutes.
 */
function partLength(registry, parts) {
	const longest = Math.max(...parts.map((part) => part.to - part.from));
	return Math.min(planSeconds(registry) ?? longest, longest);
}

function plural(count, word) {
	return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * One line for a resumed run whose --split no longer matches its plan, or null
 * when it does. `requestedSeconds` is null when --split could not be worked out
 * this time (auto on a disk that has since filled up); the plan still stands.
 */
export function keptPlanNotice({ registry, requestedSeconds, split, registryFile }) {
	if (isChapterRegistry(registry)) return null;
	const planned = planSeconds(registry);
	if (requestedSeconds != null && requestedSeconds === planned) return null;

	const total = registry.parts.length;
	const now = requestedSeconds != null ? ` (--split ${split} now means ${formatDuration(requestedSeconds)})` : '';
	return `Kept the earlier plan of ${total} x ${formatDuration(partLength(registry, registry.parts))}${now}; add --replan to re-cut the parts still to come, or delete ${registryFile} and its parts to start over.`;
}

/** What a re-plan did, in one line. */
export function replanNotice(before, after) {
	const finished = after.parts.filter((part) => part.done).length;
	const left = before.parts.length - finished;
	const tail = after.parts.length - finished;
	const kept = finished === 0 ? 'no part was finished yet' : finished === 1 ? 'part 1 is unchanged' : `parts 1-${finished} are unchanged`;
	const range = tail === 1 ? `part ${finished + 1}` : `parts ${finished + 1}-${after.parts.length}`;
	return `Re-cut the ${left} part${left === 1 ? '' : 's'} still to come into ${tail} of about ${formatDuration(partLength(after, after.parts.slice(finished)))} (${range}); ${kept}.`;
}

/**
 * A plan by chapter: one part per game, not a stretch of time. Its signature
 * says so (see registrySignature), so a time-based --split never loads it —
 * ending in ":chapters", or in ":chapters=<names>" when --chapter kept only
 * some of the games (see chapterSplitMode).
 */
export function isChapterRegistry(registry) {
	return /:chapters(?:$|=)/.test(String(registry?.signature ?? ''));
}
