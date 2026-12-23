import { existsSync, readFileSync } from 'node:fs';

import { registryPath } from './parts.js';
import { parseTimestamp, UserFacingError } from './util.js';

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

/** Read a batch file, or stdin for "-". Fails on an unreadable or empty list. */
export function readBatchList(path, { readStdin = () => readFileSync(0, 'utf8') } = {}) {
	let text;
	try {
		text = path === '-' ? readStdin() : readFileSync(path, 'utf8');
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
const PERIOD_MS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };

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
 * The finished file is the evidence for a single download. A --split download
 * is finished when its register says so: its parts are meant to be moved away
 * as they complete, so their absence proves nothing. A `.part` file is not a
 * finished download — that item is resumed, not skipped.
 */
export function alreadySaved(path, { split = false, exists = existsSync, readRegister = readJson } = {}) {
	if (exists(path)) return true;
	if (!split) return false;
	const register = readRegister(registryPath(path));
	return Boolean(register?.complete);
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
 * `results` holds one `{ label, status, reason?, file? }` per item, status being
 * saved, skipped, failed, or stopped for the item Ctrl+C interrupted. Anything
 * failed makes the exit code 1; being stopped makes it 130, as it does for a
 * single download, and counts what was never reached.
 */
export function summarizeBatch(results, { total = results.length, interrupted = false } = {}) {
	const saved = results.filter((result) => result.status === 'saved');
	const skipped = results.filter((result) => result.status === 'skipped');
	const failed = results.filter((result) => result.status === 'failed');
	const stopped = results.filter((result) => result.status === 'stopped');
	const notReached = Math.max(0, total - results.length);

	const lines = [];
	const counts = [`${saved.length} saved`, `${skipped.length} already present`, `${failed.length} failed`];
	if (stopped.length > 0) counts.push(`${stopped.length} stopped`);
	if (notReached > 0) counts.push(`${notReached} not started`);
	lines.push(`${interrupted ? 'Stopped' : 'Done'}: ${counts.join(', ')} (of ${total}).`);
	for (const result of failed) lines.push(`  failed: ${result.label} — ${result.reason}`);

	const exitCode = interrupted ? 130 : failed.length > 0 ? 1 : 0;
	return { lines, exitCode, saved: saved.length, skipped: skipped.length, failed: failed.length, notReached };
}
