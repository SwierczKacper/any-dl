import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { readMp4Tags } from './mp4tags.js';
import { checkPlan, numberedRegisters, planParts, registerCovers, registryPath, wellFormedRegister } from './parts.js';
import { chainStretches, parseQuality, parseStretch, stretchCovers, stretchSeconds } from './stretch.js';
import { expandHome, parseTimestamp, UserFacingError } from './util.js';

/**
 * The pieces of --batch and --all that do not touch the network: reading the
 * list of links, choosing which of a channel's VODs to take and in what order,
 * deciding what is already on disk, and adding up the result. The downloading
 * itself is the single-item path in cli.js, called once per item.
 */

/**
 * The links in a batch file, one per line. Blank lines and lines starting with
 * "#" are skipped, so a list can be annotated and items commented out. Only a
 * whole-line "#" counts: a link may carry a fragment, and cutting it there
 * would quietly change the link.
 *
 * Each entry keeps its line number, so a failure can say which line it was.
 */
export function parseBatchList(text) {
	return String(text ?? '')
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map((raw, index) => ({ line: index + 1, target: raw.trim() }))
		.filter((entry) => entry.target && !entry.target.startsWith('#'));
}

/** Text as Windows writes it too: `>` in its own PowerShell makes UTF-16. */
function decodeText(bytes) {
	if (typeof bytes === 'string') return bytes;
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le');
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString('utf16le');
	return bytes.toString('utf8');
}

/** Read a batch file, or stdin for "-". Fails on an unreadable or empty list. */
export function readBatchList(path, { readStdin = () => readFileSync(0) } = {}) {
	let text;
	try {
		text = decodeText(path === '-' ? readStdin() : readFileSync(expandHome(path)));
	} catch (error) {
		throw new UserFacingError(
			`Could not read the batch file ${path}: ${error.code === 'ENOENT' ? 'no such file' : error.message}`
		);
	}

	const entries = parseBatchList(text);
	if (entries.length === 0) {
		throw new UserFacingError(
			`The batch file ${path === '-' ? '(stdin)' : path} has no links in it.`,
			'One link per line; blank lines and lines starting with # are skipped.'
		);
	}
	return entries;
}

/**
 * --since takes a calendar date, YYYY-MM-DD, read in local time — the same
 * clock the dates in file names use, so "--since 2026-12-20" keeps exactly the
 * files whose names say 2026-12-20 or later.
 */
export function parseSince(value) {
	const match = String(value ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
	const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
	if (!date || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) {
		throw new UserFacingError(`--since is not a valid date: ${value}`, 'Use the form YYYY-MM-DD, e.g. 2026-12-01.');
	}
	return date;
}

/**
 * Which of a channel's VODs --all takes, oldest first.
 *
 * --since drops anything that started before that date; a VOD with no start
 * time is dropped then too, because nothing says it qualifies. --limit keeps
 * the newest n of what is left — the same ones `--list --limit n` shows — and
 * those are then taken in the order they were streamed, so an interrupted run
 * has fetched the old ones and a re-run adds the new ones at the end.
 */
export function selectChannelItems(items, { since = null, limit = null } = {}) {
	const timed = items.map((item, index) => ({ item, index, time: parseTimestamp(item.startTime)?.getTime() ?? null }));

	let kept = since ? timed.filter((entry) => entry.time != null && entry.time >= since.getTime()) : timed;

	// Newest first for the cut, ties and unknown times keeping the site's order.
	kept = [...kept].sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || a.index - b.index);
	if (limit != null) kept = kept.slice(0, limit);

	return kept.reverse().map((entry) => entry.item);
}

/** How a channel's clips can be ordered, and the periods the sites list them by. */
export const CLIP_SORTS = ['views', 'date'];
export const CLIP_PERIODS = ['day', 'week', 'month', 'all'];

const DAY_MS = 24 * 60 * 60 * 1000;
// The windows the sites' period buckets cover, counted back from now. A month
// is taken as 30 days, which is what both sites' listings show in practice.
export const PERIOD_MS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };

/**
 * The narrowest period that still reaches back to `since`, so asking for clips
 * since last Monday asks the site for the past week rather than all time. That
 * matters most on Twitch, where only the first 100 of a period can be had: the
 * most-viewed 100 of all time are mostly years old and say nothing about last
 * week.
 */
export function periodForSince(since, now = new Date()) {
	if (!since) return 'all';
	const back = now.getTime() - since.getTime();
	for (const period of ['day', 'week', 'month']) {
		if (back <= PERIOD_MS[period]) return period;
	}
	return 'all';
}

/**
 * The period and order to ask a site for, and what to tell the user about the
 * difference between that and what was asked.
 *
 * `listing` is the provider's `clipListing`: the sorts it can do, the periods
 * it has, and `cap` when only so many clips of a period can be reached at all.
 * A sort the site cannot do is still honoured, by sorting what it does return
 * — but that is a different thing from the site's own order, and is said so.
 */
export function planClipListing(listing, { sort = 'views', period = null, since = null, now = new Date() } = {}) {
	const sorts = listing?.sorts ?? ['views'];
	const periods = listing?.periods ?? CLIP_PERIODS;
	const wanted = period ?? periodForSince(since, now);
	const notes = [];

	const sitePeriod = periods.includes(wanted) ? wanted : 'all';
	const siteSort = sorts.includes(sort) ? sort : sorts[0];

	if (siteSort !== sort) {
		const cap = listing?.cap ? ` (at most ${listing.cap})` : '';
		notes.push(
			`${listing?.label ?? 'This site'} cannot list clips by ${sort}, so these are the most viewed of the period${cap}, put in ${sort} order here.`
		);
	}
	return { sort: siteSort, period: sitePeriod, notes };
}

/**
 * Which of a channel's clips to take, and in what order.
 *
 * --since drops clips made before that date, and undated ones with it;
 * --min-views drops those with fewer views. The rest are put in --sort order —
 * most viewed first, or newest first — and --limit keeps the first n. So
 * "--sort views --limit 10" is the ten most viewed that pass the filters, and
 * "--sort date --limit 10" the ten newest.
 */
export function selectClips(items, { sort = 'views', minViews = 0, since = null, limit = null } = {}) {
	const entries = items.map((item, index) => ({
		item,
		index,
		time: parseTimestamp(item.startTime)?.getTime() ?? null,
		views: Number(item.views) || 0,
	}));

	let kept = entries.filter((entry) => entry.views >= (minViews ?? 0));
	if (since) kept = kept.filter((entry) => entry.time != null && entry.time >= since.getTime());

	const byDate = (a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity);
	kept = [...kept].sort(
		sort === 'date'
			? (a, b) => byDate(a, b) || b.views - a.views || a.index - b.index
			: (a, b) => b.views - a.views || byDate(a, b) || a.index - b.index
	);
	if (limit != null) kept = kept.slice(0, limit);
	return kept.map((entry) => entry.item);
}

/**
 * Whether a listing sorted by the site can stop asking for more pages.
 *
 * Only an order the site itself applies lets anything be concluded from the
 * last clip of a page: sorted by views, once a page ends below --min-views
 * nothing after it can qualify; sorted by date, once a page ends before
 * --since nothing after it is recent enough. And once --limit clips have
 * passed the filters, the first n are known, because the order will not
 * change. Exported for testing.
 */
export function clipPagingDone(clips, { sort = 'views', minViews = 0, since = null, limit = null } = {}) {
	const last = clips[clips.length - 1];
	if (!last) return false;
	if (sort === 'views' && minViews > 0 && (Number(last.views) || 0) < minViews) return true;
	if (sort === 'date' && since) {
		const time = parseTimestamp(last.startTime)?.getTime();
		if (time != null && time < since.getTime()) return true;
	}
	if (limit != null && selectClips(clips, { sort, minViews, since }).length >= limit) return true;
	return false;
}

/**
 * The name a clip gets in --all --clips when no --output-template says
 * otherwise. Clip titles repeat — a channel's clips of one evening are often
 * all called the same thing — so a name without the id would take the second
 * for the first and skip it as already saved.
 */
export const BULK_CLIP_TEMPLATE = '{channel} - {date} - {title} [{id}]';

/**
 * Whether a download is already on disk, so a batch can pass it by.
 *
 * The finished file is the evidence for a single download. A `.part` file is not
 * a finished download — that item is resumed, not skipped.
 */
export function alreadySaved(path, { exists = existsSync } = {}) {
	return exists(path);
}

/**
 * The same for a --split download, which is finished when its register says so:
 * its parts are meant to be moved away as they complete, so their absence proves
 * nothing. `wanted` is what this run asks for (see registerCovers); a register
 * of another stretch of the video is no evidence for it.
 *
 * Resolves the name the parts are numbered from — `path`, or a " (2)" of it when
 * another plan had the plain name (see claimPartsName) — or null.
 */
export function savedInParts(path, wanted) {
	const dir = dirname(path);
	const whole = (file, register) => {
		if (!wellFormedRegister(register)) return false;
		const checked = checkPlan(dir, file, register, wanted);
		return checked != null && !checked.changed;
	};
	const finished = numberedRegisters(dir, basename(path)).find(({ file, register }) => register?.complete && registerCovers(register, wanted) && whole(file, register));
	return finished ? join(dir, finished.file) : null;
}

/** Whether a --split download holding what `wanted` asks for is still under way. */
export function unfinishedInParts(path, wanted) {
	return numberedRegisters(dirname(path), basename(path)).some(({ register }) => register && !register.complete && registerCovers(register, wanted));
}

/**
 * What identifies an item across names: site, kind and id. A VOD whose title
 * was edited, or whose file was renamed, keeps all three.
 */
export function mediaKey(provider, media) {
	if (!provider?.key || !media?.id || (media.kind !== 'vod' && media.kind !== 'clip')) return null;
	return `${provider.key}:${media.kind}:${media.id}`;
}

/**
 * The same key, read back from the source link a file was tagged with. The link
 * goes through the site's own parser rather than being compared as text, so a
 * file tagged with another form of the same link (Twitch has three for a clip)
 * is still recognised. A link to a channel — a --live recording — has no id.
 */
export function keyFromUrl(url, providers) {
	let parsed;
	try {
		parsed = new URL(String(url ?? '').trim());
	} catch {
		return null;
	}
	const provider = providers.find((candidate) => candidate.matchUrl(parsed));
	if (!provider) return null;
	try {
		const target = provider.parseTarget(parsed.href);
		const kind = target.type === 'video' ? 'vod' : target.type === 'clip' ? 'clip' : null;
		return kind && target.id ? `${provider.key}:${kind}:${target.id}` : null;
	} catch {
		return null;
	}
}

/** Whether a source link is a channel's own page, as a --live recording carries. */
function isChannelLink(url, providers) {
	let parsed;
	try {
		parsed = new URL(String(url ?? '').trim());
	} catch {
		return false;
	}
	const provider = providers.find((candidate) => candidate.matchUrl(parsed));
	try {
		return provider?.parseTarget(parsed.href).type === 'channel';
	} catch {
		return false;
	}
}

/**
 * A --split part is titled "<title> (part 2/5)" or "(part 2/5: Chapter)": one
 * piece, not the item. The chapter is a game name and may hold brackets of its
 * own ("Resident Evil 4 (2005)"), so anything up to the final bracket counts.
 */
export function isPartTitle(title) {
	// Same as /\(part \d+\/\d+(?::.*)?\)\s*$/, which was quadratic: from every
	// "(part 1/2:" it ran to the end of the title and back. The title is read out
	// of whatever MP4 sits in the folder, up to a megabyte of it, so one crafted
	// file could stall a batch for minutes. "." stops at a line break, so only
	// the last line can hold the match.
	const text = String(title ?? '').trimEnd();
	if (!text.endsWith(')')) return false;
	const inner = text.slice(0, -1);
	const lastLine = inner.slice(Math.max(...['\n', '\r', '\u2028', '\u2029'].map((mark) => inner.lastIndexOf(mark))) + 1);
	return /\(part \d+\/\d+(?::|$)/.test(lastLine);
}

/**
 * Whether a file found by its id holds the whole item. A file cut with
 * --from/--to carries the same link as the whole VOD, and so does one an
 * interrupted remux left short; its length tells them apart.
 *
 * Listings round, but hardly ever up: of 38 clips from both sites none was more
 * than 0.03 s shorter than listed (Kick's run up to 4 s longer), and of 28 VODs
 * none more than a second. So a file may be 5% short, though always by a second
 * and never by more than ten, until 2% is more than that.
 */
export function holdsWholeItem(fileSec, itemSec) {
	if (!(itemSec > 0)) return true;
	if (!(fileSec >= 0)) return false;
	return fileSec >= itemSec - Math.max(1, Math.min(10, itemSec * 0.05), itemSec * 0.02);
}

/**
 * Whether a file that says which stretch of the video it holds has all of what
 * is `wanted`: `{ from, to, itemSec }`, null for the start, the end and an
 * unlisted length. The tag alone is never enough: the file has to be as long as
 * it says, and for a whole item as long as holdsWholeItem() has always asked.
 */
export function fileHolds({ stretch, durationSec }, wanted) {
	if (!stretchCovers(stretch, wanted) || !holdsWholeItem(durationSec, stretchSeconds(stretch))) return false;
	return wanted.from > 0 || wanted.to != null || holdsWholeItem(durationSec, wanted.itemSec);
}

/**
 * Whether a file is certain to be in another quality than the one `wanted`,
 * which is given only when the names carry it: otherwise any quality counts.
 */
function inOtherQuality(file, wanted) {
	return wanted.quality != null && file.quality != null && file.quality !== wanted.quality;
}

/** Whether it is certain to be in that quality, or in any when none is given. */
function inQuality(file, wanted) {
	return wanted.quality == null || file.quality === wanted.quality;
}

/**
 * The file to take for an item whose name is already on disk at `path`, or null
 * when what is there does not hold what this run wants: all of the item, or its
 * `from`-`to`, in the `quality` its name says when there is one in it.
 *
 * Only a file tagged with this very item can be called a cut: one that says
 * nothing about itself (saved before 4.3.0, or by something else) is trusted by
 * its name, as it always was. A --live recording has the channel's link, and
 * holds whatever part of the broadcast was on while it ran: it counts when it is
 * as long as what is wanted. One that has the link but not the stretch it holds
 * (saved before that was written) is judged by its length when `byLength`, which
 * only a run after whole items can do, and trusted otherwise. A file that does
 * not say its quality has the one in its name. A --split part that says its
 * stretch is judged like any other cut; one that does not is trusted.
 *
 * The new download then goes to "<name> (2).mp4", so the numbered copies are
 * looked at as well. Any of them that is this item, and does not say it is
 * another stretch of it, counts whatever its length: should a site list a video
 * as longer than it can be downloaded, the fetch is made once more and not on
 * every run from then on.
 */
export function copyByName(path, key, wanted, { byLength = true, providers, readTags = readMp4Tags, exists = existsSync } = {}) {
	const tagsOf = (file) => {
		const tags = readTags(file);
		if (!tags?.comment || keyFromUrl(tags.comment, providers) !== key) return null;
		const stretch = parseStretch(tags.description);
		if (!stretch && isPartTitle(tags.title)) return null;
		return { durationSec: tags.durationSec, stretch, quality: parseQuality(tags.keywords) };
	};
	const file = key ? tagsOf(path) : null;
	const recording = key && !file && isChannelLink(readTags(path)?.comment, providers);
	if (!file && !recording) return path;
	if (recording) {
		if (wanted.from == null && wanted.to == null && holdsWholeItem(readTags(path)?.durationSec, wanted.itemSec)) return path;
	} else if (!inOtherQuality(file, wanted) && (file.stretch ? fileHolds(file, wanted) : !byLength || holdsWholeItem(file.durationSec, wanted.itemSec))) return path;
	const stem = path.replace(/\.mp4$/i, '');
	for (let n = 2; exists(`${stem} (${n}).mp4`); n++) {
		const copy = tagsOf(`${stem} (${n}).mp4`);
		// Without its stretch, a numbered copy is no answer to a run after a range.
		if (copy && !inOtherQuality(copy, wanted) && (copy.stretch ? stretchCovers(copy.stretch, wanted) : byLength)) return `${stem} (${n}).mp4`;
	}
	return null;
}

/**
 * The MP4s under `root`, down to `depth` folders below it, by the id in their
 * tags: `{ found: Map key → [{ path, durationSec, stretch, quality }], parts,
 * stats }`. Hidden folders and symlinks are not followed; files without a source
 * link (made before the tags were written, or by something else) are left out.
 * --split parts are kept apart, in `parts`: Map key → [{ path, title,
 * durationSec, stretch, quality, mtimeMs }]. `stretch` and `quality` are null for
 * files that do not say them.
 */
export function scanForIds(root, { depth = 1, readTags = readMp4Tags, listDir = listDirSafe, mtime = mtimeSafe, providers } = {}) {
	const found = new Map();
	const parts = new Map();
	const stats = { files: 0, tagged: 0, bytesRead: 0 };
	const walk = (dir, level) => {
		for (const entry of listDir(dir)) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (level < depth && !entry.name.startsWith('.')) walk(path, level + 1);
				continue;
			}
			if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue;
			stats.files++;
			const tags = readTags(path);
			stats.bytesRead += tags?.bytesRead ?? 0;
			if (!tags?.comment) continue;
			const key = keyFromUrl(tags.comment, providers);
			if (!key) continue;
			const about = { durationSec: tags.durationSec ?? null, stretch: parseStretch(tags.description), quality: parseQuality(tags.keywords) };
			if (isPartTitle(tags.title)) {
				if (!parts.has(key)) parts.set(key, []);
				parts.get(key).push({ path, title: tags.title, ...about, mtimeMs: mtime(path) });
				continue;
			}
			stats.tagged++;
			if (!found.has(key)) found.set(key, []);
			found.get(key).push({ path, ...about });
		}
	};
	walk(root, 0);
	return { found, parts, stats };
}

function mtimeSafe(path) {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return null;
	}
}

// How far a part may be from its planned length. Real ones were 0 to 0.2 s over
// it; the last one follows the end of the video, which listings put up to a
// second off.
const PART_TOLERANCE_SECONDS = 2;

const PART_FILE = /^(.*) - part \d{2,}(?: - .*)?\.mp4$/i;

/** The name a part file is numbered from, its folder included, or null once renamed. */
const partBase = (path) => PART_FILE.exec(path)?.[1] ?? null;

/** Whether the register beside a set of parts is there and still has some to fetch. */
function isUnfinished(base, { readRegister, exists }) {
	const register = base == null ? null : registryPath(base);
	return register != null && exists(register) && !readRegister(register)?.complete;
}

/**
 * --split parts that together hold what is `wanted` (`{ from, to, openEnd }`, as
 * registerCovers takes it, and `quality` as copyByName does), going by the
 * stretch each says it holds: `{ files, base }` as from findPartSet, or null.
 *
 * However they were cut: at another --split, re-cut with --replan, carried on
 * once the video had grown, or as a wider range than the one wanted. Like a
 * finished register, this answers whether the video is there, not whether it is
 * cut the way this run would cut it.
 *
 * Only parts numbered from one name in one folder are put together, those since
 * renamed counting as one more name: parts of two downloads may differ in
 * quality. An unfinished register beside them has the last word, as below.
 */
export function findPartsHolding(candidates, wanted, { readRegister = readJson, exists = existsSync } = {}) {
	const groups = new Map();
	for (const entry of candidates ?? []) {
		if (!entry.stretch || !inQuality(entry, wanted)) continue;
		const base = partBase(entry.path);
		const group = base ?? dirname(entry.path) + '\0';
		if (!groups.has(group)) groups.set(group, { base, entries: [] });
		groups.get(group).entries.push(entry);
	}
	for (const { base, entries } of groups.values()) {
		const chain = chainStretches(entries, wanted);
		if (!chain || isUnfinished(base, { readRegister, exists })) continue;
		const files = chain.map((entry) => entry.path);
		return { files, base: base != null ? `${base}.mp4` : files[0] };
	}
	return null;
}

/**
 * A complete set of --split parts of one item, for a run whose register is
 * gone and whose parts do not say which stretch they hold (see findPartsHolding
 * for those that do): `{ files, base }`, or null when anything about it is in
 * doubt.
 *
 * Such a part's tags say which item it is from and that it is N of M, but not where
 * in the video it was cut, so "all M are here" proves nothing by itself: the
 * parts of an hour in the middle look the same. What settles it is `plan`, the
 * cut this run would make of the whole item. Every part has to be there once,
 * in one folder, with the length (and the chapter) the plan gives it. A cut of
 * part of the video, another --split value, or a part that ended early differs
 * in at least one of them.
 *
 * `plan` is null for --split auto, which cuts differently whenever the free
 * space has changed. The first part then gives the length, and the rest have to
 * follow from it exactly as planParts() would have cut the whole item.
 *
 * Two plans can agree on everything but the offset, and an interrupted run of
 * the second then leaves its first parts beside the last one of the first.
 * Parts are saved in order, so one older than the part before it gives that
 * away. And a register that is there and unfinished always has the last word.
 *
 * `base` is the name the parts are numbered from, or the first part's own path
 * once they were renamed.
 */
export function findPartSet(candidates, { plan = null, durationSec, readRegister = readJson, exists = existsSync } = {}) {
	if (!(durationSec > 0)) return null;
	const folders = new Map();
	for (const entry of candidates ?? []) {
		const dir = dirname(entry.path);
		if (!folders.has(dir)) folders.set(dir, []);
		folders.get(dir).push(entry);
	}
	for (const entries of folders.values()) {
		for (const cut of plan ? [plan] : inferPlans(entries, durationSec)) {
			const files = matchPlan(entries, cut);
			if (!files) continue;
			const bases = new Set(files.map(partBase));
			if ([...bases].some((base) => isUnfinished(base, { readRegister, exists }))) continue;
			const [base] = bases;
			return { files, base: bases.size === 1 && base != null ? `${base}.mp4` : files[0] };
		}
	}
	return null;
}

/** The plans by time that the first parts in a folder could have come from. */
function inferPlans(entries, durationSec) {
	const plans = [];
	for (const entry of entries) {
		const total = Number(/\(part 1\/(\d+)\)$/.exec(entry.title.trimEnd())?.[1]);
		if (!(total >= 1) || total > entries.length) continue;
		// --split is a whole number of seconds, and a part runs a fraction of one over.
		const splitSeconds = total === 1 ? durationSec : Math.round(entry.durationSec);
		if (!(splitSeconds >= 1)) continue;
		const plan = planParts({ from: 0, to: durationSec, splitSeconds });
		if (plan.length === total) plans.push(plan);
	}
	return plans;
}

/** The files holding `plan`, in order, or null unless each part is there once. */
function matchPlan(entries, plan) {
	if (entries.length < plan.length) return null;
	const byTitle = new Map(plan.map((part) => [`(part ${part.index}/${plan.length}${part.title ? `: ${part.title}` : ''})`, []]));
	const suffixes = [...byTitle.keys()];
	for (const entry of entries) {
		const title = entry.title.trimEnd();
		const suffix = suffixes.find((candidate) => title.endsWith(candidate));
		if (suffix) byTitle.get(suffix).push(entry);
	}
	let previous = null;
	const files = [];
	for (const [i, part] of plan.entries()) {
		const matches = byTitle.get(suffixes[i]);
		if (matches.length !== 1) return null;
		const [entry] = matches;
		const planned = part.to - part.from;
		const tolerance = Math.min(PART_TOLERANCE_SECONDS, Math.max(1, planned * 0.05));
		if (entry.durationSec == null || Math.abs(entry.durationSec - planned) > tolerance) return null;
		// One that says where it was cut has to have been cut there.
		const { stretch } = entry;
		if (stretch && !(Math.abs(stretch.from - part.from) <= 1 && Math.abs(stretch.to - part.to) <= tolerance)) return null;
		if (entry.mtimeMs == null || (previous != null && entry.mtimeMs < previous)) return null;
		previous = entry.mtimeMs;
		files.push(entry.path);
	}
	return files;
}

function listDirSafe(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

/**
 * One scan per folder per run: the first item not found by name lists the
 * folder and reads each MP4's tags once, and every later item is a lookup.
 * Files the run saves itself are found by name, so the cache never needs to
 * learn about them.
 */
export function createIdIndex(scanOptions = {}) {
	const scans = new Map();
	const scan = (root, depth) => {
		const cacheKey = `${depth}\0${root}`;
		if (!scans.has(cacheKey)) scans.set(cacheKey, scanForIds(root, { ...scanOptions, depth }));
		return scans.get(cacheKey);
	};
	return {
		/**
		 * A file holding what is `wanted`, as copyByName takes it. For a range only
		 * one that says which stretch it holds will do; a length proves nothing.
		 * Nor does it for a --split part, which may be one chapter that is nearly
		 * all of the video; one that says it holds everything wanted is as good as
		 * any file. For a `quality`, only one that says it is in it.
		 */
		find(root, depth, key, wanted) {
			if (!key) return null;
			const whole = !(wanted.from > 0) && wanted.to == null;
			const { found, parts } = scan(root, depth);
			const holds = (entry) => (entry.stretch ? fileHolds(entry, wanted) : whole && holdsWholeItem(entry.durationSec, wanted.itemSec));
			const usable = (entry) => inQuality(entry, wanted) && holds(entry);
			const part = (entry) => entry.stretch && usable(entry);
			return (found.get(key)?.find(usable) ?? parts.get(key)?.find(part))?.path ?? null;
		},
		/** The same for a --split run: see findPartsHolding. */
		findPartsHolding(root, depth, key, wanted) {
			return key ? findPartsHolding(scan(root, depth).parts.get(key), wanted) : null;
		},
		/** And for parts that do not say what they hold: see findPartSet. */
		findParts(root, depth, key, { plan, durationSec }) {
			if (!key) return null;
			return findPartSet(scan(root, depth).parts.get(key), { plan, durationSec });
		},
		stats: () => [...scans.values()].map((scan) => scan.stats),
	};
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * The closing summary and the exit code.
 *
 * `results` holds one `{ label, status, reason?, file?, skippedBy? }` per item,
 * status being saved, skipped, failed, or stopped for the item Ctrl+C
 * interrupted; a skipped one says whether it was found by "name" or by "id". Anything
 * failed makes the exit code 1; being stopped makes it 130, as it does for a
 * single download, and counts what was never reached.
 */
export function summarizeBatch(results, { total = results.length, interrupted = false } = {}) {
	const saved = results.filter((result) => result.status === 'saved');
	const skipped = results.filter((result) => result.status === 'skipped');
	const failed = results.filter((result) => result.status === 'failed');
	const stopped = results.filter((result) => result.status === 'stopped');
	const notReached = Math.max(0, total - results.length);

	const byId = skipped.filter((result) => result.skippedBy === 'id').length;

	const lines = [];
	// Broken down only once something was recognised by its tags, so the line
	// reads as it always has until then.
	const present = byId > 0 ? ` (${skipped.length - byId} by name, ${byId} by id)` : '';
	const counts = [`${saved.length} saved`, `${skipped.length} already present${present}`, `${failed.length} failed`];
	if (stopped.length > 0) counts.push(`${stopped.length} stopped`);
	if (notReached > 0) counts.push(`${notReached} not started`);
	lines.push(`${interrupted ? 'Stopped' : 'Done'}: ${counts.join(', ')} (of ${total}).`);
	for (const result of failed) lines.push(`  failed: ${result.label} — ${result.reason}`);

	const exitCode = interrupted ? 130 : failed.length > 0 ? 1 : 0;
	return { lines, exitCode, saved: saved.length, skipped: skipped.length, skippedById: byId, failed: failed.length, notReached };
}
