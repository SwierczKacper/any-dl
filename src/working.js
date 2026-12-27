import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { lockedByAnother } from './lock.js';
import { formatBytes, formatDuration } from './ui.js';

/**
 * Which working files a download writes to.
 *
 * They are named after the MP4: "<name>.mp4.part", and "<name>.mp4.sound.part"
 * where the sound is a file of its own. The whole of a video and every cut of it
 * have the same name, so an unfinished one of them may be there already, perhaps
 * hours of fetching. It is not in the way of another: that one takes
 * "<name>.mp4.2.part", or the first number that is free, and each finds its own
 * again by the range in its record. No name of a finished file depends on this.
 *
 * Only the range keeps two apart. The same range at another quality starts its
 * partial over as it always did.
 *
 * Nothing here removes a file. What stays behind is reported on every run.
 */

/** How a record says what it is a partial of. */
export function rangeKey({ from = null, to = null }) {
	return from == null && to == null ? 'whole' : `${from ?? 0}-${to ?? 'end'}`;
}

/** The same in words, for a record's `range`. */
function describeRange(range) {
	if (range === 'whole') return 'the whole video';
	const [, from, to] = /^([\d.]+)-([\d.]+|end)$/.exec(range ?? '') ?? [];
	if (from == null) return 'another range or quality of it';
	return `${formatDuration(Number(from))} → ${to === 'end' ? 'the end' : formatDuration(Number(to))}`;
}

function sizeOf(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

function readRecord(path) {
	try {
		const record = JSON.parse(readFileSync(path, 'utf8'));
		return record && typeof record === 'object' ? record : null;
	} catch {
		return null;
	}
}

/**
 * What a record says it holds. Until 4.22.0 the range was not written down. The
 * signature of a file fetched in ranges still tells a whole one from a cut
 * ("cut", of an unknown stretch); that of a stream does not (null), so whether
 * such a partial is the one wanted is only known once its pieces are compared.
 */
function rangeOf(record) {
	if (typeof record.range === 'string') return record.range;
	if (record.format !== 'file') return null;
	return String(record.signature).split(':').length > 3 ? 'cut' : 'whole';
}

/** The working files "<base>.part" and "<base>.sound.part", and whose they are. */
function inspect(base, { owner, range }) {
	const files = [`${base}.part`, `${base}.sound.part`].map((path) => ({ path, bytes: sizeOf(path) })).filter(({ bytes }) => bytes > 0);
	const bytes = files.reduce((total, file) => total + file.bytes, 0);
	const slot = { base, bytes, path: files[0]?.path ?? null };
	if (existsSync(`${base}.part.live`) && existsSync(`${base}.part`)) return { ...slot, path: `${base}.part`, holds: 'other', range: 'live' };
	if (files.length === 0) return { ...slot, holds: 'nothing' };

	const records = files.map(({ path }) => readRecord(`${path}.state`)).filter(Boolean);
	if (records.length === 0) return { ...slot, holds: 'unknown' };
	if (records.some(({ item }) => item && owner && item !== owner)) return { ...slot, holds: 'other', range: null, foreign: true };

	const ranges = records.map(rangeOf);
	const known = ranges.find((found) => found != null && found !== range && !(found === 'cut' && range !== 'whole'));
	if (known) return { ...slot, holds: 'other', range: known };
	const quality = records.find((record) => record.quality)?.quality ?? null;
	return { ...slot, holds: ranges.every((found) => found === range) ? 'ours' : 'perhaps', range: ranges[0], quality };
}

/** "<name>.mp4", "<name>.mp4.2", "<name>.mp4.3" and so on, what partials are named after. */
const numbered = (path, n) => (n === 1 ? path : `${path}.${n}`);

/** Every base with working files under the name `path` or a " (2)", " (3)" of it. */
function basesUnder(path) {
	let names;
	try {
		names = readdirSync(dirname(path));
	} catch {
		return [];
	}
	const stem = basename(path).replace(/\.mp4$/i, '');
	const found = new Map();
	for (const name of names) {
		if (!name.startsWith(stem)) continue;
		const match = /^((?: \((\d+)\))?\.mp4)(?:\.(\d+))?(?:\.sound)?\.part$/i.exec(name.slice(stem.length));
		if (!match) continue;
		const output = join(dirname(path), `${stem}${match[1]}`);
		const n = Number(match[3] ?? 1);
		found.set(numbered(output, n), { output, copy: Number(match[2] ?? 1), n });
	}
	return [...found].map(([base, rest]) => ({ base, ...rest })).sort((a, b) => a.copy - b.copy || a.n - b.n);
}

/**
 * Choose the working files for one download.
 *
 * `outputPath` is where the MP4 goes and `requestedPath` the name before a " (2)"
 * was added to it: the whole may have been stopped under the plain name, which a
 * cut finished since has taken. `owner` is mediaKey(), `range` rangeKey().
 *
 * Resolves `{ base, fallback, bytes, kept }`. The working files are `base` with
 * ".part" or ".sound.part" added, `bytes` of them there already. `fallback` is the
 * base to turn to when what is at `base` proves not to be this download, which is
 * then left alone; null when it may be started over. `kept` is what else of this
 * video is unfinished here: `[{ path, bytes, range }]`.
 */
export async function chooseWorkingFiles({ outputPath, requestedPath = outputPath, owner, range, quality = null, onWait = null }) {
	const slots = [];
	for (const { base, output } of basesUnder(requestedPath)) {
		// A " (2)" may be another run's, started under that very name.
		if (output !== requestedPath && (await lockedByAnother(output, { onWait }))) continue;
		slots.push({ ...inspect(base, { owner, range }), here: output === outputPath });
	}

	const firstFree = (...free) => {
		for (let n = 1; ; n += 1) {
			const base = numbered(outputPath, n);
			const { holds } = inspect(base, { owner, range });
			if (holds === 'nothing' || (n === 1 && free.includes(holds))) return base;
		}
	};

	// Under another name than this run's, one of another quality cannot be carried
	// on and is not to be started over either.
	const sameQuality = (slot) => !slot.quality || !quality || slot.quality === quality;
	const usable = slots.filter((slot) => slot.holds === 'perhaps' || (slot.holds === 'ours' && (slot.here || sameQuality(slot))));
	const score = (slot) => (slot.holds === 'ours' ? 4 : 0) + (sameQuality(slot) ? 2 : 0) + (slot.here ? 1 : 0);
	const [found] = usable.sort((a, b) => score(b) - score(a));
	const kept = slots.filter((slot) => slot !== found && !slot.foreign && ['ours', 'perhaps', 'other'].includes(slot.holds));

	return {
		// A file without a record under the plain name is dealt with where the
		// download starts, as it was before there were numbers.
		base: found?.base ?? firstFree('unknown'),
		fallback: found && !(found.here && found.holds === 'ours') ? firstFree() : null,
		bytes: found?.bytes ?? 0,
		kept: kept.map(({ path, bytes, range: held }) => ({ path, bytes, range: held })),
	};
}

/** One line about an unfinished download that is left where it is. */
export function keptNotice({ path, bytes, range }) {
	const where = `(${formatBytes(bytes)}) in ${basename(path)}`;
	if (range === 'live') return `Kept: an unfinished --live recording ${where}. It plays as it is; delete the file if you do not need it.`;
	return `Kept: an unfinished download of ${describeRange(range)} ${where}. Run it again to finish it, or delete the file.`;
}
