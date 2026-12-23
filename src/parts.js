import { readFile, writeFile, rm } from 'node:fs/promises';
import { chaptersInRange } from './chapters.js';
import { sanitizeFilename, UserFacingError } from './util.js';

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
	m: 1024 ** 2,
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

	const duration = wanted.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|seconds)$/);
	if (duration) {
		const amount = Number(duration[1]);
		const unit = duration[2];
		const factor = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
		const seconds = Math.floor(amount * factor);
		if (seconds < 1) throw new UserFacingError('--split must be at least one second.');
		return seconds;
	}

	const size = wanted.match(/^(\d+(?:\.\d+)?)\s*(tb|t|gb|g|mb|m)$/);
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

export function registryPath(outputPath) {
	return `${outputPath.replace(/\.mp4$/i, '')}.parts.json`;
}

/**
 * Read the register, if it describes this same download.
 *
 * A mismatch is not an error: it means the register belongs to a different
 * quality or range, and a fresh plan replaces it.
 */
export async function loadRegistry(path, signature) {
	let registry;
	try {
		registry = JSON.parse(await readFile(path, 'utf8'));
	} catch {
		return null;
	}

	if (registry?.version !== REGISTRY_VERSION || registry.signature !== signature) return null;
	if (!Array.isArray(registry.parts) || registry.parts.length === 0) return null;

	return registry;
}

export async function saveRegistry(path, registry) {
	await writeFile(path, `${JSON.stringify(registry, null, 2)}\n`);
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
 */
export function partFilename(baseName, index, total, title = null) {
	const base = baseName.replace(/\.mp4$/i, '');
	const width = Math.max(2, String(total).length);
	const label = title ? sanitizeFilename(title, 60, '') : '';
	return `${base} - part ${String(index).padStart(width, '0')}${label ? ` - ${label}` : ''}.mp4`;
}

/** Whether there is room for one more part, given what it is expected to weigh. */
export function hasRoomFor(estimatedBytes, freeBytes) {
	if (estimatedBytes == null || freeBytes == null) return true;
	return freeBytes * FREE_SPACE_MARGIN >= estimatedBytes * PEAK_MULTIPLIER;
}
