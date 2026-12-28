import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { DEFAULT_LIST_LIMIT, HELP_TEXT, parseArgs } from './args.js';
import {
	alreadySaved,
	BULK_CLIP_TEMPLATE,
	copyByName,
	createIdIndex,
	holdsWholeItem,
	mediaKey,
	planClipListing,
	readBatchList,
	savedInParts,
	selectChannelItems,
	selectClips,
	summarizeBatch,
	unfinishedInParts,
} from './batch.js';
import { completionScript } from './completion.js';
import { chapterRange, chaptersInRange } from './chapters.js';
import { listingToJson, mediaToJson } from './contract.js';
import { discardPartial, downloadSegments, writeFailure } from './downloader.js';
import { download, fileMetadata, remuxFellShort, requireFfmpeg } from './ffmpeg.js';
import { closeGaps } from './fragments.js';
import { asksForMore, BEST_WORDS, describeVariant, estimateBytes, getVariants, optInInstead, selectVariant } from './hls.js';
import { rememberChannel } from './history.js';
import { getText } from './http.js';
import { acquireLock } from './lock.js';
import { discardLivePartial, partialBelongs, recordLive, sleep } from './live.js';
import { timeRange } from './range.js';
import { getSegments, selectSegmentRange } from './segments.js';
import {
	hasRoomFor,
	claimPartsName,
	extendNotice,
	extendPlan,
	chapterSplitMode,
	isChapterSplit,
	isShortCopy,
	parseSplit,
	planChapterSplit,
	planHeadline,
	keptPlanNotice,
	registryPartFilename,
	replanNotice,
	replanRemaining,
	planParts,
	registryPath,
	registrySignature,
	registryComplete,
	saveRegistry,
} from './parts.js';
import { confirm, input, isInteractive, select } from './prompt.js';
import { PROVIDERS, resolveProvider } from './providers/index.js';
import {
	c,
	error,
	formatBytes,
	formatDate,
	formatDuration,
	formatLiveProgress,
	formatProgress,
	info,
	makeSizeProjector,
	success,
	warn,
} from './ui.js';
import {
	freeSpaceBytes,
	unusablePath,
	isWebUrl,
	resolveOutputDir,
	uniquePath,
	UserFacingError,
} from './util.js';
import { downloadFile, findCut, ownPartialBytes } from './single-file.js';
import { claimName, outputName, placeOutput, templateUses } from './naming.js';
import { readMp4Tags, readMp4Tracks } from './mp4tags.js';
import { lengthsMatch } from './join.js';
import { stretchOf } from './stretch.js';
import { chooseWorkingFiles, keptNotice, rangeKey } from './working.js';

// Below this, ffmpeg wrote a container header and nothing else.
const MINIMUM_USEFUL_SECONDS = 0.1;

// A cut of a picture and a sound in two files is fetched in fragments of up to
// five seconds, so it may take one more at either end than was asked for.
const CUT_MARGIN_SECONDS = 10;

// A best ordinary size below this is worth a word about the larger ones. Of the
// Facebook videos looked at, seven of the eight whose best H.264 file was smaller
// had a VP9 one of two to five times the height; the rest all had 720p.
const SMALL_PICTURE_HEIGHT = 480;
// The question runs beside the download. One over sooner waits this long for it.
const LARGER_SIZE_GRACE_MS = 2000;

function readVersion() {
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		return JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version;
	} catch {
		return 'unknown';
	}
}

// The default name lives in naming.js with the other two ways of naming a
// file; re-exported because it has always been importable from here.
export { buildFilename } from './naming.js';

/**
 * Quality list for the picker: name, resolution, bitrate and — the point of the
 * exercise — roughly what the file will weigh. Variants arrive best-first, so
 * the first entry is both the recommendation and the initial selection.
 */
export function qualityChoices(variants, seconds, freeBytes = null, peakMultiplier = 1) {
	const nameWidth = Math.max(...variants.map((variant) => variant.name.length));
	const resolutionWidth = Math.max(
		...variants.map((variant) => (variant.width && variant.height ? `${variant.width}x${variant.height}`.length : 7))
	);

	// A clip's sizes come as a bare height: no width, no bitrate, so no estimate
	// either. Columns nobody can fill are left out entirely rather than printed
	// as a row of "unknown", which is three columns of noise beside the one
	// piece of information there is.
	const hasResolution = variants.some((variant) => variant.width && variant.height);
	const hasBitrate = variants.some((variant) => variant.bandwidth);

	return variants.map((variant, index) => {
		const resolution = variant.width && variant.height ? `${variant.width}x${variant.height}` : 'unknown';
		const mbps = variant.bandwidth ? `${(variant.bandwidth / 1_000_000).toFixed(2)} Mbps` : '';
		const bytes = estimateBytes(variant, seconds);
		const size = bytes ? `~${formatBytes(bytes)}` : '';

		const columns = [variant.name.padEnd(nameWidth)];
		if (hasResolution) columns.push(resolution.padEnd(resolutionWidth));
		if (hasBitrate) columns.push(mbps.padStart(9), size.padStart(10));

		// Flagging this in the list is the whole point — better than finding out
		// when the disk fills up an hour into a download. The size shown is the
		// file's, but the space needed is the peak: a stream is assembled from
		// pieces that sit beside the MP4 until it is written.
		// Picture and sound in two files are always fetched before they are joined.
		const needed = bytes == null ? null : bytes * (variant.sound ? 2 : peakMultiplier);
		if (needed != null && freeBytes != null && needed > freeBytes) columns.push(' — not enough space');
		else if (variant.optIn) columns.push(` — ${variant.codec.toUpperCase()}, not every player shows it`);
		else if (index === 0) columns.push(' (recommended)');

		// trimEnd only: runs of spaces *between* columns are how the list stays
		// aligned, but padding hanging off the end of a line is just invisible
		// litter — and with one column it is the whole of the padding.
		return { name: columns.join('  ').trimEnd(), value: variant };
	});
}

function describeMedia(media) {
	const parts = [formatDate(media.startTime)];
	if (media.durationSec) parts.push(formatDuration(media.durationSec));
	if (media.category) parts.push(media.category);
	if (media.views) parts.push(`${media.views.toLocaleString('en-US')} views`);
	return parts.join(' · ');
}

// The header's values start after a nine-character label ("Range:   ",
// "File:    ", "Quality: "). "Chapters:" is longer than that, so it gets a line
// of its own and the chapters sit underneath, in the same column as the values.
const HEADER_INDENT = ' '.repeat(9);

/**
 * The chapters as header lines, one each, times against the whole VOD so they
 * read the same as Twitch's own player and can be given to --from. Exported
 * for testing.
 */
export function chapterLines(chapters) {
	if (!chapters?.length) return [];
	return ['Chapters:', ...chapters.map((chapter) => `${HEADER_INDENT}${formatDuration(chapter.startSec)}  ${chapter.title}`)];
}

function toChoices(items) {
	return items.map((item) => ({
		name: `${item.title}  ${c.gray(`(${item.durationSec ? formatDuration(item.durationSec) : '?'})`)}`,
		description: describeMedia(item),
		value: item,
	}));
}

/** Returned by the picker when the user asked for the other list instead. */
const SWITCH_KIND = Symbol('switch kind');

/**
 * Returned by resolveMedia once --list has printed the listing. It is kept
 * apart from null, which means the picker was cancelled: the first is a
 * success, the second exits 130.
 */
const LISTED = Symbol('listed');

/**
 * Resolve the CLI target into a single VOD/clip, prompting when needed.
 * Returns LISTED after --list, and null when the picker was cancelled.
 */
async function resolveMedia(target, provider, options, signal = null) {
	if (target.type === 'video') return provider.getVideo(target.id, { channel: target.channel, signal, onWait: info });
	if (target.type === 'clip') return provider.getClip(target.id);

	// The picker can swap between a channel's VODs and its clips, which means
	// fetching the other list rather than making the user rerun the command.
	let clips = options.clips;

	for (;;) {
		const label = clips ? 'clips' : 'VODs';
		const limit = options.limit ?? DEFAULT_LIST_LIMIT;
		let items;
		if (clips) {
			({ items } = await listChannelClips(provider, target.channel, options, limit));
		} else {
			info(`Fetching ${label} for ${c.bold(target.channel)}…`);
			items = await provider.getChannelVods(target.channel, { limit, onLimit: (message) => warn(message) });
		}

		if (items.length === 0) {
			// To a program polling a channel, nothing there yet is an answer, not a
			// failure. A channel that does not exist, or an answer that could not be
			// read, has thrown before this point.
			if (options.list && options.json) {
				info(`No ${label} found for channel "${target.channel}".`);
				process.stdout.write('[]\n');
				return LISTED;
			}

			// Only a fresh run has nothing to fall back to. Having switched, the
			// list we came from is known to have had something in it.
			if (clips === options.clips) {
				throw new UserFacingError(`No ${label} found for channel "${target.channel}".`);
			}
			warn(`This channel has no ${label}.`);
			clips = !clips;
			continue;
		}
		rememberChannel(provider.key, target.channel);

		if (options.list) {
			if (options.json) {
				// Same shape as a single --json result, minus the stream URL, which
				// would mean fetching every playlist just to list them.
				process.stdout.write(`${JSON.stringify(listingToJson(items, provider), null, 2)}\n`);
				return LISTED;
			}

			for (const [index, item] of items.entries()) {
				process.stdout.write(
					`${String(index + 1).padStart(2)}. ${item.title}\n    ${describeMedia(item)}\n    ${provider.webUrl(item)}\n`
				);
			}
			return LISTED;
		}

		if (options.batch) {
			throw new UserFacingError(
				'A channel name in a batch file would need a picker, and a batch never asks.',
				'Put links to single VODs or clips in the file, or use --all to take every VOD of a channel.'
			);
		}

		if (!isInteractive()) {
			throw new UserFacingError(
				'A channel name needs an interactive terminal to pick from.',
				'Pass a direct VOD link instead, or use --list to see what is available.'
			);
		}

		const chosen = await select({
			message: `Select a ${clips ? 'clip' : 'VOD'}`,
			choices: toChoices(items),
			actions: [{ key: 'c', hint: clips ? 'c VODs' : 'c clips', value: SWITCH_KIND }],
		});

		if (chosen !== SWITCH_KIND) return chosen;
		clips = !clips;
	}
}

const PERIOD_WORDS = { day: 'past day', week: 'past week', month: 'past month', all: 'all time' };

/**
 * A channel's clips, narrowed and ordered by --sort, --period, --since and
 * --min-views — for the listing, the picker and --all alike, so --list shows
 * exactly what --all would take.
 *
 * The site is asked for the period and order it can do; whatever it cannot is
 * done here, on what it returned, and said out loud. So is a listing that
 * ended for the site's reasons rather than ours (Twitch's single page, Kick
 * refusing further pages), unless --limit was met anyway and nothing that
 * would have been taken is missing (`always` when that cannot be known).
 */
async function listChannelClips(provider, channel, options, limit) {
	const sort = options.sort ?? 'views';
	const plan = planClipListing(provider.clipListing, { sort, period: options.period, since: options.since });

	const scope = [PERIOD_WORDS[plan.period], sort === 'date' ? 'newest first' : 'most viewed first'];
	if (options.minViews > 0) scope.push(`at least ${options.minViews.toLocaleString('en-US')} views`);
	info(`Fetching clips for ${c.bold(channel)} (${scope.join(', ')})…`);
	for (const note of plan.notes) warn(note);

	const limits = [];
	const listed = await provider.getChannelClips(channel, {
		limit,
		sort: plan.sort,
		period: plan.period,
		minViews: options.minViews,
		since: options.since,
		onLimit: (message, { always = false } = {}) => limits.push({ message, always }),
		onProgress: ({ pages, clips }) => {
			if (pages % 10 === 0) info(`Listed ${clips.toLocaleString('en-US')} clips so far (${pages} pages)…`);
		},
	});

	const items = selectClips(listed, { sort, minViews: options.minViews, since: options.since, limit });
	for (const { message, always } of limits) if (always || limit == null || items.length < limit) warn(message);
	return { items, listed, period: plan.period };
}

/**
 * Ask which site a bare channel name belongs to. Only ever reached when more
 * than one site is supported and nothing else has settled the question.
 */
function chooseSite(providers) {
	return select({
		message: 'Which site?',
		choices: providers.map((provider) => ({ name: provider.label, value: provider })),
	});
}

/** Validated up front, before any network work, so typos fail instantly. */
function parseTimeRange(options) {
	return timeRange({ from: options.from, to: options.to, length: options.length });
}

/**
 * Progress display. Returns the callback ffmpeg drives plus a done() that
 * leaves the terminal tidy.
 *
 * The download rate is measured here rather than taken from ffmpeg, which only
 * reports a multiple of realtime — true, but not what someone watching a
 * multi-gigabyte transfer wants to know. It is smoothed, because raw deltas
 * between 200 ms repaints jump around too much to read.
 */
function makeProgressReporter({ mode, totalSeconds, estimatedBytes, event = 'progress', label = null, fields = null }) {
	if (mode === 'none') {
		return { onProgress: undefined, done: () => {} };
	}

	// NDJSON on stdout: one object per line, for a caller that is a program.
	// stdout is unused during a download, so it stays free of anything else.
	if (mode === 'json') {
		let lastEmit = 0;
		return {
			onProgress: (stats) => {
				const now = Date.now();
				if (now - lastEmit < 500) return;
				lastEmit = now;

				process.stdout.write(
					`${JSON.stringify({
						// 'combining' is a second, shorter pass over the same range, so it is a
						// separate event rather than more 'progress' lines — a reader that only
						// knows the old shape never sees a ratio count up from zero twice.
						event,
						seconds: Number(stats.seconds.toFixed(3)),
						totalSeconds: totalSeconds || null,
						bytes: stats.bytes,
						estimatedBytes: estimatedBytes ? Math.round(estimatedBytes) : null,
						ratio: stats.ratio == null ? null : Number(stats.ratio.toFixed(5)),
						speed: stats.speed,
						// In a batch, which item this line is about: `item` counts from 1
						// in the order of the batch, `id` is the VOD or clip id. Added
						// fields only, so a reader of a single download sees no change.
						...fields,
					})}\n`
				);
			},
			done: () => {},
		};
	}

	if (!process.stderr.isTTY) {
		let lastLogged = 0;
		return {
			onProgress: (stats) => {
				// Non-TTY: one line every 30s of media so logs stay readable.
				if (stats.seconds - lastLogged < 30) return;
				lastLogged = stats.seconds;
				// Not a terminal: piped, redirected or under cron. Nobody is reading
				// this live, so the technical detail is worth keeping here even
				// though it was dropped from the interactive display.
				info(
					`${label ? `${label}: ` : ''}${formatDuration(stats.seconds)} · ${formatBytes(stats.bytes)} · ${stats.speed.toFixed(1)}x realtime`
				);
			},
			done: () => {},
		};
	}

	const out = process.stderr;
	let lastPaint = 0;
	let lastBytes = 0;
	let lastSampleAt = Date.now();
	let rate = 0;
	let painted = 0;

	const clear = () => {
		if (painted === 0) return;
		readline.moveCursor(out, 0, -(painted - 1));
		readline.cursorTo(out, 0);
		readline.clearScreenDown(out);
		painted = 0;
	};

	// Once underway, extrapolating from what has actually arrived beats the
	// playlist's advertised bitrate, which is a peak figure.
	const project = makeSizeProjector(estimatedBytes);

	return {
		onProgress: (stats) => {
			// Before the repaint throttle, so the first size reported is seen even
			// when it is not painted.
			const projected = project(stats);
			const now = Date.now();
			if (now - lastPaint < 200) return;

			const elapsed = (now - lastSampleAt) / 1000;
			if (elapsed > 0 && stats.bytes >= lastBytes) {
				const sample = (stats.bytes - lastBytes) / elapsed;
				// Exponential smoothing: responsive to real changes, not to jitter.
				rate = rate === 0 ? sample : rate * 0.7 + sample * 0.3;
			}
			lastBytes = stats.bytes;
			lastSampleAt = now;
			lastPaint = now;

			const lines = formatProgress({
				ratio: stats.ratio,
				seconds: stats.seconds,
				totalSeconds,
				bytes: stats.bytes,
				totalBytes: projected,
				rate,
				speed: stats.speed,
				width: out.columns || 80,
			});

			clear();
			out.write(lines.join('\n'));
			painted = lines.length;
		},
		done: clear,
	};
}

/**
 * Fetch a stream segment by segment, then remux the result into MP4.
 *
 * The segments land in a `.part` file next to the output, written in order, so
 * an interrupted run leaves something the next run can carry on from. The remux
 * is a local stream copy, and `--from` becomes a trim inside the first segment
 * rather than a seek through the whole playlist.
 *
 * Progress is reported for the fetching only. The remux is fast and local, and
 * `--progress json` promises one stream of positions — a second run of them
 * counting up from zero would look like the download had restarted.
 */
async function downloadStream({
	playlistUrl,
	outputPath,
	partPath,
	fallback = null,
	onStart,
	from,
	to,
	sliceSeconds,
	connections,
	faststart,
	reporter,
	progressMode,
	estimatedBytes,
	metadataFor,
	chapters,
	progressFields = null,
	owner = null,
	range = null,
	quality = null,
	signal = null,
}) {
	// Ctrl+C while the playlist is still being fetched: nothing has been written
	// for this range yet, and whatever an earlier run left stays as it was.
	const stoppedEarly = () => ({ interrupted: true, seconds: 0, partial: partPath, completed: 0 });

	let playlist;
	try {
		playlist = await getSegments(playlistUrl, { signal });
	} catch (error) {
		if (signal?.aborted) return stoppedEarly();
		throw error;
	}
	if (signal?.aborted) return stoppedEarly();

	const { segments, totalSeconds, complete, init } = playlist;
	const { segments: wanted, leadingSeconds } = selectSegmentRange(segments, { from, to });

	const fetched = await downloadSegments({
		segments: wanted,
		target: partPath,
		fallback,
		init,
		totalSeconds,
		concurrency: connections,
		owner,
		range,
		quality,
		onStart,
		onProgress: reporter.onProgress,
		signal,
	});

	// MPEG-TS is re-timed by ffmpeg itself; MP4 is not (see fragments.js).
	if (init && !fetched.interrupted) {
		try {
			await closeGaps(fetched.target, { pieces: wanted, offsets: fetched.offsets, signal });
		} catch (error) {
			throw writeFailure(error);
		}
		if (signal?.aborted) fetched.interrupted = true;
	}

	const result = await combine({
		fetched,
		pieces: wanted.length,
		contents: 'segments',
		notice: `Combining ${fetched.completed} parts…`,
		partPath: fetched.target,
		outputPath,
		from,
		to,
		leadingSeconds,
		sliceSeconds,
		faststart,
		reporter,
		progressMode,
		estimatedBytes,
		metadata: metadataFor({ totalSeconds, complete }),
		chapters,
		progressFields,
	});
	const last = wanted.at(-1);
	return { ...result, endsAt: Math.min(last.start + last.seconds, to ?? Infinity) };
}

/**
 * Turn a fetched `.part` file into the MP4, check that it all made it across,
 * and remove the working files. What a fetch that was stopped left is reported
 * as such and kept.
 */
async function combine({
	fetched,
	pieces,
	contents,
	notice,
	partPath,
	outputPath,
	from = null,
	to = null,
	leadingSeconds = 0,
	sliceSeconds,
	faststart,
	reporter,
	progressMode,
	estimatedBytes,
	metadata,
	chapters,
	progressFields,
	sound = null,
	cut = null,
}) {
	reporter.done();

	if (fetched.interrupted) {
		return { interrupted: true, seconds: fetched.seconds, partial: partPath, completed: fetched.completed };
	}

	info(notice);

	// Its own reporter, counting from zero: this pass reads the whole range again,
	// and on a 26 GB file it is minutes of apparently nothing happening. Reusing
	// the fetch reporter would make the bar jump backwards instead.
	const combining = makeProgressReporter({
		mode: progressMode,
		totalSeconds: sliceSeconds > 0 ? sliceSeconds : fetched.seconds || null,
		estimatedBytes,
		event: 'combining',
		label: 'Combining',
		fields: progressFields,
	});

	// Trimming happens here, against a local file, so it costs a seek rather than
	// a walk through the stream. Only the first segment needs it: the fetch
	// already stopped at the right place.
	const result = await download({
		url: partPath,
		sound: sound?.path ?? null,
		output: outputPath,
		from: cut ? cut.from : leadingSeconds > 0 ? leadingSeconds : null,
		to: cut ? cut.to : sliceSeconds > 0 && (from != null || to != null) ? leadingSeconds + sliceSeconds : null,
		soundFrom: cut?.soundFrom ?? null,
		// The length of what was fetched, so a whole VOD — no --from or --to, and
		// so no range for ffmpeg to measure against — still gets a ratio and an
		// ETA. It only feeds the progress; it is not passed to ffmpeg.
		durationSec: (cut?.from ?? 0) + fetched.seconds || null,
		faststart,
		metadata,
		chapters,
		onProgress: combining.onProgress,
	});

	combining.done();

	// Ctrl+C while combining: ffmpeg was told to stop, so what it wrote is not
	// the finished file. It goes, and the pieces stay where they are.
	if (result.interrupted) {
		rmSync(outputPath, { force: true });
		return { interrupted: true, seconds: fetched.seconds, partial: partPath, completed: fetched.completed };
	}

	// ffmpeg exits 0 on a short read, so what it wrote is measured against what
	// it was given. A second run truncating the pieces mid-remux has exactly this
	// shape, and its only symptom was a file half an hour shorter than the range
	// it claimed to hold — recorded as finished, with nothing in the output to
	// suggest otherwise. The lock makes that case rare; this makes it visible.
	const available = Math.max(0, fetched.seconds - leadingSeconds);
	const expected = (from != null || to != null) && sliceSeconds > 0 ? Math.min(sliceSeconds, available) : available;

	if (remuxFellShort(result.seconds, expected)) {
		rmSync(outputPath, { force: true });
		// Every piece was already on disk when this run started, and the file
		// reached every offset its record names — nothing was cut off, the pieces
		// themselves hold less than the playlist says. Kept, every later run would
		// combine them again and fail the same way, so they go.
		if (fetched.resumedFrom >= pieces) {
			await discardPartial(partPath);
			if (sound) await discardPartial(sound.path);
			throw new UserFacingError(
				`Combining produced ${formatDuration(result.seconds)} of video out of ${formatDuration(expected)} of ${contents}, again.`,
				'The pieces were removed, so running the same command again has them fetched again.'
			);
		}
		// The pieces stay: they are a valid prefix, so the next run carries on from
		// where this one got to instead of fetching the range again.
		throw new UserFacingError(
			`Combining produced ${formatDuration(result.seconds)} of video out of ${formatDuration(expected)} of ${contents}.`,
			'The pieces are kept, so running the same command again finishes the job. If another copy of this download is running, stop that first.'
		);
	}

	if (sound) {
		// ffmpeg says how far it got, not in which track, and exits 0 either way.
		// The file itself is asked, so that a video never comes out mute.
		const tracks = readMp4Tracks(outputPath) ?? [];
		const secondsOf = (type) => tracks.find((track) => track.type === type)?.seconds ?? 0;
		try {
			assertSameLength(sound.quality, secondsOf('vide'), secondsOf('soun'));
			if (!(secondsOf('soun') > 0)) throw new UserFacingError(`${sound.quality} came out without its sound, so it was not kept.`, 'Take another --quality.');
			const shorter = Math.min(secondsOf('vide'), secondsOf('soun'));
			if (cut && shorter < cut.seconds - Math.min(2, cut.seconds / 2)) {
				throw new UserFacingError(
					`The cut of ${sound.quality} came out ${formatDuration(shorter)} long instead of ${formatDuration(cut.seconds)}, so it was not kept.`,
					'Take another --quality, or the whole video.'
				);
			}
		} catch (err) {
			// Both are complete, so combining them again would end the same way.
			rmSync(outputPath, { force: true });
			await Promise.all([discardPartial(partPath), discardPartial(sound.path)]);
			throw err;
		}
		await discardPartial(sound.path);
	}

	await discardPartial(partPath);
	// What ffmpeg wrote, never what was fetched: falling back to the fetched length
	// here used to hide an empty remux from the check in fetchRange.
	return result;
}

// A cut this close to the listed end may reach past the real one.
const LISTED_TOO_LONG_SECONDS = 15;

/**
 * Fetch one range into one file, and report what came of it.
 *
 * Pulled out of run() so --split can call it once per part: everything from the
 * progress display to the empty-file check is identical whether a download is
 * one file or the ninth of eighteen.
 *
 * `working` says where the pieces go, as chooseWorkingFiles resolves it, with the
 * range to note in their record. Without it they go beside the MP4 under its own
 * name, which a --split part shares with nothing. The result of a run that was
 * stopped has `partials`, the working files it left or found.
 */
async function fetchRange({
	isStream,
	sourceUrl,
	outputPath,
	working = { base: outputPath },
	// Told already that the disk is too small, and to go on.
	roomOrNot = false,
	inPieces = false,
	sound = null,
	renew = null,
	from,
	to,
	media,
	options,
	estimate,
	quality,
	provider,
	part = null,
	parts = null,
	chapter = null,
	onFetch = null,
	signal = null,
}) {
	onFetch?.();
	// Where a stream really ends is known only from its playlist.
	const metadataFor = (playlist = null) =>
		fileMetadata({
			...media,
			webUrl: provider.webUrl(media),
			part,
			parts,
			chapter,
			stretch: stretchOf({ from, to, itemSec: media.durationSec, playlist: playlist && { ...playlist, complete: playlist.complete && !media.running } }),
			quality,
		});
	const sliceSeconds = (to ?? media.durationSec ?? 0) - (from ?? 0);
	// Measured against the whole VOD; the file starts at `from`, so they move with
	// it, and a part keeps only the ones that fall inside it.
	const chapters = chaptersInRange(media.chapters, { from, to });

	// The address comes from the site's answer, and ffmpeg takes far more than
	// web addresses: file:, concat:, subfile:, tcp: and the rest would have it
	// read a local file or another host on the site's say-so. Only a web
	// address is ever handed on.
	if (!isWebUrl(sourceUrl) || (sound && !isWebUrl(sound.url))) {
		throw new UserFacingError(
			`${provider.label} gave a stream address that is not a web address.`,
			'Nothing was downloaded. Please report the link.'
		);
	}

	const reporter = makeProgressReporter({
		mode: options.progress,
		totalSeconds: sliceSeconds > 0 ? sliceSeconds : null,
		estimatedBytes: estimate,
		fields: options.progressFields,
	});

	// A stream is a playlist of segments, and fetching them here rather than
	// leaving it to ffmpeg is what allows an interrupted download to be resumed
	// and a single failed piece to be retried.
	//
	// Keyed on the master playlist, not on having picked a variant: a Twitch clip
	// has variants too, but each one is a finished MP4 rather than a playlist, so
	// it goes straight to ffmpeg as before.
	//
	// A whole video served as one file is fetched in ranges for the same reasons,
	// where the server allows it; `inPieces` says there is room for that.
	const owner = mediaKey(provider, media);
	const { base, fallback = null, range = null } = working;
	let partPath = `${base}.part`;
	let soundPath = soundPartOf(base);
	const partials = () => (sound ? [partPath, soundPath] : [partPath]);
	const stopped = () => ({ interrupted: true, seconds: 0, partial: partPath, partials: partials(), completed: 0, size: 0 });
	// What was there may have proved to be another download: this one then went
	// elsewhere, and what is left behind is not to be forgotten.
	let told = false;
	const movedFrom = (path) => ({ target }) => {
		if (target === path) return;
		const bytes = fileSize(path);
		if (told || bytes === 0) return;
		told = true;
		info(keptNotice({ path, bytes, range: null }));
		// The space check took what is there for the beginning of this download.
		const free = freeSpaceBytes(dirname(path));
		if (!roomOrNot && estimate != null && free != null && estimate * 2 > free) {
			throw new UserFacingError(
				`Not enough free disk space: this needs about ${formatBytes(estimate * 2)} beside it, and ${formatBytes(free)} is free.`,
				'Delete the unfinished download if you do not need it, or free some space, and run the same command again.'
			);
		}
	};
	const record = { owner, range, quality: range && quality };

	// A cut takes only the fragments it needs of each file. The picture's come
	// first, for where its keyframe is: the sound has to begin there as well.
	let cut = null;
	if (sound && (from != null || to != null)) {
		let found;
		try {
			found = await findCut({ url: sourceUrl, renew, from, to, signal });
		} catch (error) {
			if (signal?.aborted) return stopped();
			throw error;
		}
		// An index of only some of the video would make a short file look finished.
		if (!found || !lengthsMatch(found.total, media.durationSec)) throw notJoinable('ranges', partPath, sound, provider, { cutting: true });
		const seconds = Math.min(to ?? Infinity, found.total) - (from ?? 0);
		if (!(seconds > 0)) {
			throw new UserFacingError(`--from (${formatDuration(from)}) is past the end of the video (${formatDuration(found.total)}).`);
		}
		cut = { from: from ?? 0, to, soundFrom: found.start, seconds };
	}

	// First, being a hundredth of the whole: if it cannot be had, nothing else is
	// fetched for a video that would have no sound.
	let soundBytes = 0;
	if (sound) {
		const { interrupted, unsuitable, target } = await downloadFile({
			url: sound.url,
			renew: renew ? () => renew('sound') : null,
			target: soundPath,
			fallback: fallback && soundPartOf(fallback),
			cut: cut && { from: cut.soundFrom, to },
			durationSec: cut?.seconds ?? media.durationSec,
			...record,
			concurrency: options.connections,
			onStart: movedFrom(soundPath),
			signal,
		});
		if (unsuitable) throw notJoinable(unsuitable, soundPath, sound, provider, { cutting: Boolean(cut) });
		soundPath = target ?? soundPath;
		if (interrupted) return stopped();
		soundBytes = fileSize(soundPath);
	}
	const fetched = inPieces
		? await downloadFile({
				url: sourceUrl,
				renew,
				target: partPath,
				fallback: fallback && `${fallback}.part`,
				cut: cut && { from, to },
				durationSec: cut?.seconds ?? media.durationSec,
				...record,
				concurrency: options.connections,
				onProgress: reporter.onProgress && ((stats) => reporter.onProgress({ ...stats, bytes: stats.bytes + soundBytes })),
				onStart: movedFrom(partPath),
				onRestart: () => info('What an earlier run left is of another quality or range, or the video has been replaced since: starting over.'),
				signal,
			})
		: null;
	if (sound && fetched.unsuitable) throw notJoinable(fetched.unsuitable, partPath, sound, provider, { cutting: Boolean(cut) });
	if (fetched?.unsuitable === 'taken') {
		info(`${basename(partPath)} was not left by this download, so it is not touched. An interrupted download will start again.`);
	} else if (fetched?.unsuitable) {
		info(`${provider.label} serves this file only whole, so an interrupted download will start again.`);
	}
	partPath = fetched?.target ?? partPath;
	const direct = !isStream && (!fetched || Boolean(fetched.unsuitable));

	let result;
	if (isStream) {
		result = await downloadStream({
			playlistUrl: sourceUrl,
			outputPath,
			partPath,
			fallback: fallback && `${fallback}.part`,
			onStart: movedFrom(partPath),
			from,
			to,
			sliceSeconds,
			connections: options.connections,
			faststart: options.faststart,
			reporter,
			progressMode: options.progress,
			estimatedBytes: estimate,
			metadataFor,
			chapters,
			progressFields: options.progressFields,
			...record,
			signal,
		});
	} else if (direct) {
		result = await download({
			url: sourceUrl,
			output: outputPath,
			durationSec: media.durationSec,
			from,
			to,
			faststart: options.faststart,
			metadata: metadataFor(),
			chapters,
			onProgress: reporter.onProgress,
		});
	} else {
		result = await combine({
			fetched,
			pieces: fetched.completed,
			contents: 'downloaded video',
			notice: sound ? 'Joining picture and sound into the MP4…' : 'Writing the MP4…',
			sound: sound && { path: soundPath, quality: sound.quality },
			cut,
			partPath,
			outputPath,
			sliceSeconds,
			faststart: options.faststart,
			reporter,
			progressMode: options.progress,
			estimatedBytes: estimate,
			metadata: metadataFor(),
			chapters,
			progressFields: options.progressFields,
		});
	}

	reporter.done();
	if (result.partial) {
		partPath = result.partial;
		result = { ...result, partials: partials() };
	}

	let size = 0;
	try {
		size = statSync(outputPath).size;
	} catch {
		// Nothing written — the error path below covers it.
	}

	// ffmpeg exits 0 even when it wrote no frames, which happens when a --from/--to
	// range is shorter than the gap to the next keyframe. Don't call that a success.
	if (!result.interrupted && result.seconds < MINIMUM_USEFUL_SECONDS) {
		rmSync(outputPath, { force: true });
		throw new UserFacingError(
			'ffmpeg produced an empty file — nothing was downloaded.',
			from != null || to != null
				? 'The requested range is probably shorter than the distance to the next keyframe. Widen it (10 seconds or more) and try again.'
				: `The stream may have been pruned by ${provider.label}. Retry, or try a different quality.`
		);
	}

	// A file read straight from its address has no pieces to check against, and
	// ffmpeg exits 0 when the connection dies for good part way ("Stream ends
	// prematurely"), keeping what it had copied. Its length against what was
	// asked for is the only sign — and for a --split part, the difference between
	// a register that says "done" over half a part and one that fetches it again.
	if (direct && !result.interrupted) {
		const end = to ?? media.durationSec ?? null;
		const available = media.durationSec ? media.durationSec - (from ?? 0) : null;
		const asked = end != null ? end - (from ?? 0) : null;
		const expected = asked != null && available != null ? Math.min(asked, available) : asked;
		// A whole item is held to what a finished file is judged by later on: the
		// slack a cut is given would be half of a thirty-second clip. A hole in the
		// middle shows only in the file, whose timestamps ffmpeg closes up.
		const inFile = readMp4Tags(outputPath)?.durationSec;
		const written = inFile > 0 ? Math.min(result.seconds, inFile) : result.seconds;
		const whole = from == null && to == null;
		const inTheMiddle = to != null && media.durationSec > 0 && to <= media.durationSec - LISTED_TOO_LONG_SECONDS;
		const short = whole ? !holdsWholeItem(written, expected) : remuxFellShort(result.seconds, expected, { exact: inTheMiddle });
		// One Kick clip in 75 was listed as three minutes and is served as 44 s.
		const served = short && whole ? await servedSeconds(sourceUrl, signal) : null;
		if (served != null && served < expected && holdsWholeItem(written, served)) {
			warn(`${provider.label} lists this as ${formatDuration(expected)} but serves only ${formatDuration(served)}, which is all here.`);
		} else if (short) {
			rmSync(outputPath, { force: true });
			throw new UserFacingError(
				`ffmpeg wrote ${formatDuration(written)} of video out of ${formatDuration(expected)} asked for.`,
				`The connection to ${provider.label} most likely dropped part way. Run the same command again.`
			);
		}
	}

	// An earlier run got part of it in ranges and this one had to do without:
	// the partial is of no more use now that the video is saved.
	if (direct && inPieces && !result.interrupted && (await ownPartialBytes(partPath, owner))) await discardPartial(partPath);

	// A run for a quality with its sound apart may have been given up for this one.
	if (!isStream && !sound && inPieces && !result.interrupted && (await ownPartialBytes(soundPath, owner))) await discardPartial(soundPath);

	return { ...result, size };
}

/**
 * How long a playlist says its video is, for one ffmpeg reads by itself, or null
 * when the address is not a playlist or cannot be read to its end. Added up here
 * because Kick's clips are ranges of a few files, which getSegments refuses.
 */
async function servedSeconds(url, signal) {
	try {
		if (!/\.m3u8$/i.test(new URL(url).pathname)) return null;
		let playlist = await getText(url, { signal });
		// The list of qualities, or already the one of the pieces.
		if (playlist.includes('#EXT-X-STREAM-INF')) playlist = await getText((await getVariants(url))[0].url, { signal });
		if (!playlist.includes('#EXT-X-ENDLIST')) return null;
		const seconds = [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)].reduce((total, [, length]) => total + Number(length), 0);
		return seconds > 0 ? seconds : null;
	} catch {
		return null;
	}
}

/** Why a picture and sound in two files cannot be fetched, which has no other way. */
function notJoinable(unsuitable, path, { quality }, provider, { cutting = false } = {}) {
	if (unsuitable === 'taken') {
		return new UserFacingError(`${basename(path)} was not left by this download, so it is not touched.`, 'Move or delete it and run the same command again.');
	}
	if (cutting) return new UserFacingError(`${provider.label} does not serve ${quality} in a way it can be cut from.`, 'Take another --quality, or the whole video.');
	return new UserFacingError(`${provider.label} does not serve ${quality} in a way it can be joined from.`, 'Take another --quality.');
}

/** Size of a file in bytes, or 0 when there is none. */
function fileSize(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/**
 * Download a stream as several files instead of one.
 *
 * Assembling a part needs twice its size on disk, so a 22-hour stream at
 * 1080p60 — 87 GB — cannot be done in one piece on most machines. Taken in
 * ranges it can: finish a part, move it off the disk, carry on.
 *
 * Which parts are finished is read from the register, never from which files
 * are on disk, because moving the finished ones away is the entire point. The
 * register is the one file that must not be deleted along with them.
 *
 * The name asked for may hold another download already — another range, another
 * quality, parts whose register is gone — and then this one is numbered from
 * "<name> (2)" instead, see claimPartsName. Resolves `{ code, path }`, path being
 * the name the parts were numbered from.
 */
async function downloadInParts({ outputDir, outputName: requested, from, to, media, options, variant, provider, ...rest }) {
	// A --to past the end is the end: parts planned beyond it could never be saved.
	const openEnd = reachesEnd(media, to);
	const rangeTo = openEnd && media.durationSec > 0 ? media.durationSec : to;
	if (!rangeTo) {
		throw new UserFacingError(
			'--split needs to know how long the video is, and this one does not say.',
			'Give the range yourself with --from and --to.'
		);
	}
	const signatureTo = (end) =>
		registrySignature({
			provider: provider.key,
			id: media.id,
			quality: variant?.name,
			from: from ?? 0,
			to: end,
			mode: isChapterSplit(options.split) ? chapterSplitMode(options.chapters) : null,
		});
	const signature = signatureTo(rangeTo);
	const pastEnd = to > rangeTo ? signatureTo(to) : null;
	// Parts of a stream from when it was shorter are carried on also by a run with
	// a --to: it may be the same --to, given when the stream had not got there yet.
	const chapters = isChapterSplit(options.split) ? planChapterSplit({ chapters: media.chapters, from: from ?? 0, to: rangeTo, names: options.chapters }) : null;
	const claim = () => claimPartsName({ dir: outputDir, file: requested, signature, openEnd, grows: true, pastEnd, length: media.durationSec, chapters, onWait: info });

	let claimed = await claim();
	let lock = null;
	try {
		// The caller holds the lock on the plain name, which keeps out every run
		// asking for that name. A " (2)" can also be asked for by name, with
		// --output, so it gets a lock of its own — and is looked at again once the
		// lock is held, in case that other run has just been through.
		while (claimed.file !== requested) {
			lock = await acquireLock(join(outputDir, claimed.file), { onWait: info });
			const again = await claim();
			const settled = again.file === claimed.file;
			claimed = again;
			if (settled) break;
			await lock.release();
			lock = null;
		}

		if (claimed.file !== requested) {
			const stem = claimed.file.replace(/\.mp4$/i, '');
			const why = claimed.why ? `the plain name already has ${claimed.why}` : 'that is where this download was started';
			info(`Parts:   ${claimed.registry ? 'carrying on' : 'saved'} as "${stem} - part NN.mp4"; ${why}.`);
		}
		if (claimed.replaces != null) {
			info(`Parts:   an earlier plan under this name${claimed.replaces ? ` (${claimed.replaces})` : ''} had nothing saved from it, so this one takes its place.`);
		}
		const code = await downloadPlan({
			...rest,
			outputDir,
			outputName: claimed.file,
			registry: claimed.registry,
			grown: claimed.grown ?? false,
			changed: claimed.changed ?? false,
			longer: claimed.longer ?? false,
			signature,
			from,
			// A --to at the very end was asked for as it stands; one past it was cut
			// short by the video, which may yet get there.
			openEnd: to == null || to > rangeTo,
			rangeTo,
			media,
			options,
			variant,
			provider,
		});
		return { code, path: join(outputDir, claimed.file) };
	} finally {
		await lock?.release();
	}
}

function makeFolder(dir) {
	try {
		mkdirSync(dir, { recursive: true });
	} catch (error) {
		throw unusablePath(dir, error) ?? error;
	}
}

/** `dir`, or the nearest folder above it that is there already. */
function existingFolder(dir) {
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	return dir;
}

/** Whether a run that stops at `to` goes to the end of the item. */
function reachesEnd(media, to) {
	return to == null || (media.durationSec > 0 && to >= media.durationSec);
}

/**
 * Get a finished file out of the way of a part about to be written.
 *
 * The register says this part is still to come, so whatever has its name is not
 * it: a part of a plan that an earlier version replaced, or a video of its own
 * whose title ends in "- part 02". A file ffmpeg was cut off writing has no
 * index and cannot be played; that one is simply written over.
 */
function keepExistingFile(path) {
	if (!existsSync(path) || !readMp4Tags(path)) return;
	const kept = uniquePath(dirname(path), basename(path));
	renameSync(path, kept);
	warn(`A finished file was already named ${basename(path)}; it is kept as ${basename(kept)}.`);
}

/** The downloading itself, once it is settled which name the parts go under. */
async function downloadPlan({ isStream = true, sourceUrl, sound = null, renew = null, outputDir, outputName, registry, grown = false, changed = false, longer = false, signature, from, openEnd = false, rangeTo, media, options, variant, provider, onFetch = null, signal = null }) {
	const byChapter = isChapterSplit(options.split);
	const bytesPerSecond = variant?.bandwidth ? variant.bandwidth / 8 : null;
	// Worked out only when a plan by time is actually made or checked: a resumed
	// run follows its register, and --split auto on a disk that has filled up
	// since must not stop it before it can even say so.
	const parseRequested = (extraFreeBytes = 0) => {
		const free = freeSpaceBytes(outputDir);
		return parseSplit(options.split, {
			bytesPerSecond,
			freeBytes: free == null ? null : free + extraFreeBytes,
		});
	};

	const rangeFrom = from ?? 0;
	const registryFile = registryPath(join(outputDir, outputName));

	// Which item the register belongs to, so a second item that happens to have
	// the same name never takes it over (see claimName). Added to a register
	// written before the field existed the next time it is saved.
	const item = mediaKey(provider, media);
	if (registry && item && !registry.item) registry.item = item;
	// Before anything is fetched: stopped half way, the next run has to find it so.
	if (registry && changed && !grown) await saveRegistry(registryFile, registry);
	if (registry && longer) info(`The video has grown since this download was planned: carrying on to its new end, ${formatDuration(rangeTo)}.`);
	const again = registry?.parts.filter((part) => part.again && !part.done) ?? [];
	if (again.length > 0) {
		info(`Fetching ${again.map((part) => `part ${part.index}`).join(', ')} again: saved while the stream was running, and there is more of it now, or no telling.`);
	}
	if (registry && grown) {
		const before = registry;
		registry = extendPlan(before, { signature, to: rangeTo });
		info(extendNotice(before, registry));
		// The register first, as in a re-plan below; then the pieces of a part that
		// no longer has that name and range, which nothing would resume.
		await saveRegistry(registryFile, registry);
		for (const [i, part] of before.parts.entries()) {
			const name = registryPartFilename(outputName, before, part);
			const now = registry.parts[i];
			if (part.done || (now?.to === part.to && registryPartFilename(outputName, registry, now) === name)) continue;
			await discardWorkingFiles(join(outputDir, name));
		}
	}
	if (!registry) {
		const splitSeconds = byChapter ? null : parseRequested();
		registry = {
			version: 1,
			signature,
			...(item && { item }),
			// Up to wherever the video ends, rather than to an end that was asked
			// for: what lets it be carried on once the video has grown.
			...(openEnd && { openEnd }),
			quality: variant?.name ?? null,
			...(!byChapter && { split: options.split, splitSeconds }),
			parts: (byChapter
				? planChapterSplit({ chapters: media.chapters, from: rangeFrom, to: rangeTo, names: options.chapters })
				: planParts({ from: rangeFrom, to: rangeTo, splitSeconds })
			).map((part) => ({ ...part, done: false })),
		};
		await saveRegistry(registryFile, registry);
	} else if (options.replan && !registryComplete(registry)) {
		// Only ever on request. Re-cutting renumbers the parts still to come, and
		// a run that did so by itself — say, whenever the next part stopped fitting
		// — would rename files under a script that expects the names it saw last
		// time, and would answer a full disk with ever smaller parts instead of
		// stopping so the finished ones can be moved off it.
		const next = registry.parts.find((part) => !part.done);
		const nextPath = join(outputDir, registryPartFilename(outputName, registry, next));
		// The pieces of the part in progress are given back if that part changes,
		// so --split auto may count them as free.
		const partialBytes = fileSize(`${nextPath}.part`) + fileSize(soundPartOf(nextPath));
		const replanned = replanRemaining(registry, { splitSeconds: parseRequested(partialBytes), split: options.split });

		if (replanned.changed) {
			const first = replanned.registry.parts.find((part) => !part.done);
			const firstPath = join(outputDir, registryPartFilename(outputName, replanned.registry, first));
			info(replanNotice(registry, replanned.registry));
			registry = replanned.registry;
			// The register first: it is what the next run trusts. Pieces fetched for
			// a part that no longer exists under that name and range are then only
			// in the way — the same part, unchanged, keeps them and resumes.
			await saveRegistry(registryFile, registry);
			if (firstPath !== nextPath || first.to !== next.to) await discardWorkingFiles(nextPath);
		} else {
			info(`Nothing to re-cut: the parts still to come already follow --split ${options.split}.`);
		}
	} else if (!byChapter && !registryComplete(registry)) {
		// The register's plan wins over --split as given now. Said out loud, since
		// the two can differ without anyone having changed the command: auto
		// works it out from the free space of the moment.
		let requested = null;
		try {
			requested = parseRequested();
		} catch (error) {
			if (!(error instanceof UserFacingError)) throw error;
		}
		const notice = keptPlanNotice({ registry, requestedSeconds: requested, split: options.split, registryFile });
		if (notice) info(notice);
	}

	const total = registry.parts.length;

	// A finished run keeps its register, so running the same command again does
	// not quietly fetch the whole stream a second time — and a script driving the
	// tool can tell "finished" from "never started".
	if (registryComplete(registry)) {
		// A run killed right after its last part was saved never got to say so.
		if (!registry.complete) await saveRegistry(registryFile, { ...registry, complete: true });
		success(`All ${total} parts were already saved.`);
		info(`To download them again, delete ${registryFile} and any of its parts still beside it, then run the same command.`);
		return 0;
	}

	info(planHeadline(registry));
	process.stderr.write('\n');

	const stopped = (part) => {
		warn(`Stopped during part ${part.index} of ${total}.`);
		info('Run the same command again — it continues from where it stopped.');
		return 130;
	};

	for (const part of registry.parts) {
		if (part.done) continue;

		// Ctrl+C between parts, or before the first one got going. The register
		// already says which parts are finished, so there is nothing to save.
		if (signal?.aborted) return stopped(part);

		// The title comes from the register, so a resumed run names the remaining
		// parts exactly as the first run planned them.
		const name = registryPartFilename(outputName, registry, part);
		const partPath = join(outputDir, name);

		const estimate = estimateBytes(variant, part.to - part.from);
		const pieces = sound && estimate != null ? estimate + estimateBytes(variant, CUT_MARGIN_SECONDS) : estimate;
		const freeBytes = freeSpaceBytes(outputDir);
		const fetchedBytes =
			((await ownPartialBytes(`${partPath}.part`, item, { anyFormat: isStream })) ?? 0) +
			(sound ? ((await ownPartialBytes(soundPartOf(partPath), item)) ?? 0) : 0);

		// Checked before each part rather than once at the start: the disk fills
		// up as parts accumulate, and stopping cleanly here is the whole design.
		if (!hasRoomFor(pieces, freeBytes, fetchedBytes)) {
			warn(
				`Not enough space for part ${part.index} of ${total}: it needs about ${formatBytes(pieces * 2 - fetchedBytes)}${fetchedBytes > 0 ? ' more' : ''} while it runs, and ${formatBytes(freeBytes)} is free.`
			);
			info('Move the finished parts somewhere else, then run the same command again.');
			if (!byChapter) {
				info('Or cut the parts still to come smaller: run it with --replan and --split auto (or a smaller size).');
			}
			info(`What is done is remembered in ${registryFile} — keep that file.`);
			return 75;
		}

		requireFfmpeg();
		if (!isShortCopy(outputDir, outputName, registry, part, provider.webUrl(media))) keepExistingFile(partPath);

		const game = part.title ? `   ${part.title}` : '';
		info(`${c.bold(`Part ${part.index}/${total}`)}   ${formatDuration(part.from)} → ${formatDuration(part.to)}${game}`);

		const result = await fetchRange({
			isStream,
			sourceUrl,
			outputPath: partPath,
			// A picture and a sound in two files are cut on disk, so a part of them
			// resumes. ffmpeg cuts an ordinary file by seeking in it on the site.
			inPieces: Boolean(sound),
			sound,
			renew,
			from: part.from,
			to: part.to,
			media,
			options,
			estimate,
			quality: qualityName(variant),
			provider,
			part: part.index,
			parts: total,
			chapter: part.title ?? null,
			onFetch,
			signal,
		});

		if (result.interrupted) {
			// ffmpeg closes a file read straight from its address properly even when
			// stopped, so what is there plays and carries this part's tags. The next
			// run starts the part again and must not take it for someone's finished
			// file. A stream keeps its pieces in the .part file, which stays.
			if (!isStream) rmSync(partPath, { force: true });
			return stopped(part);
		}

		part.done = true;
		part.file = name;
		part.bytes = result.size;
		// A running stream lists itself a few seconds longer than the pieces it
		// has. Where this part really ends is where the next one has to start.
		if (result.endsAt < part.to) {
			part.savedTo = result.endsAt;
			part.listed = media.durationSec;
		}
		delete part.again;
		await saveRegistry(registryFile, registry);

		success(`Part ${part.index}/${total}: ${c.bold(name)} (${formatBytes(result.size)})`);
		process.stderr.write('\n');
	}

	registry.complete = true;
	await saveRegistry(registryFile, registry);
	success(`All ${total} parts saved in ${outputDir}`);
	return 0;
}

export async function run(argv) {
	const options = parseArgs(argv);

	if (options.help) {
		process.stdout.write(`${HELP_TEXT}\n`);
		return 0;
	}
	if (options.version) {
		process.stdout.write(`${readVersion()}\n`);
		return 0;
	}
	if (options.completion) {
		process.stdout.write(completionScript(options.completion));
		return 0;
	}

	if (options.batch || options.all) return runBatch(options);

	let targetInput = options.target;
	if (!targetInput) {
		if (!isInteractive()) {
			process.stdout.write(`${HELP_TEXT}\n`);
			return 1;
		}
		// One prompt, taking either form. A pasted link settles which site this
		// is, so asking that first would be a question most people never need.
		targetInput = await input({ message: 'Paste a link, or type a channel name' });
		if (!targetInput) return 130;
	}

	const provider = await resolveProvider({
		target: targetInput,
		provider: options.provider,
		env: process.env.ANY_DL_PROVIDER,
		// --yes means "ask me nothing", and there is no sensible default site to
		// fall back on, so an ambiguous name fails there exactly as it does with
		// no terminal at all. Picking one for the user would be the guess this
		// whole path exists to avoid.
		chooseSite: isInteractive() && !options.yes ? chooseSite : null,
	});
	if (provider === null) return 130; // the site picker was cancelled

	const target = provider.parseTarget(targetInput);
	if (options.live) return runLive(target, provider, options);
	// With --json nothing is downloaded either way, and programs may rely on it.
	if (options.list && !options.json && target.type !== 'channel') {
		throw new UserFacingError(
			'--list shows what a channel has, and this is a link to a single VOD or clip.',
			'Leave --list out to download it, or give the channel instead.'
		);
	}
	const { from, to } = parseTimeRange(options);

	const chosen = await resolveMedia(target, provider, options);

	if (chosen === LISTED) return 0;
	// `q` in the VOD or clip picker is a cancellation, as it is in the site and
	// quality pickers, so it exits 130 like them.
	if (chosen === null) return 130;

	return (await downloadMedia(chosen, provider, options, { from, to })).code;
}

/**
 * Everything from one chosen VOD or clip to a file on disk: qualities, the
 * name, the space check, the lock and the download. A single download calls it
 * once; --batch and --all call it per item.
 *
 * `batch` is null for a single download, whose behaviour this must not change.
 * In a batch it is `{ index, shouldStop }`, and two things differ: an item
 * whose file is already there is skipped rather than saved again under a
 * " (2)" name, and nothing is ever asked — the options arrive with `yes` set.
 *
 * Resolves `{ code, status, file, id }`: code is the exit code a single download
 * returns; status is saved, skipped, stopped, cancelled, no-space or done (for
 * --qualities and --json, which print rather than download).
 *
 * Exported so the interrupt test can drive it with a stand-in provider.
 */
export async function downloadMedia(chosen, provider, options, { from, to, batch = null }) {
	// What is already saved is judged against the stretch this run asks for.
	if (batch) batch = { ...batch, from, to };

	// Found, so the channel exists: Tab can offer it next time. Not on a site
	// without channel listings, where there would be nothing to do with the name.
	if (provider.channels !== false) rememberChannel(provider.key, chosen.channel);

	// Skipping as early as the name allows: a listing entry knows its channel,
	// date and title, and finding it already saved costs no request at all.
	// A name with {quality} in it has to wait for the playlist.
	if (batch && !templateUses(options.outputTemplate, 'quality')) {
		const existing = savedPath(chosen, provider, options, null, batch);
		if (existing) return skipped(existing, chosen);
	}

	// A listing entry may not carry a stream URL: on some sites getting one means
	// a signed request per entry, which is too much work to draw a menu. Filling
	// it in here means only the item actually picked is paid for.
	const media = provider.resolvePlayable ? await provider.resolvePlayable(chosen, { signal: batch?.signal ?? null, onWait: info }) : chosen;

	// In a batch, every progress line says which item it belongs to.
	if (batch && options.progress === 'json') {
		options = { ...options, progressFields: { item: batch.index, id: media.id ?? null } };
	}

	// Clips are plain MP4s; VODs go through an HLS master playlist.
	// A VOD's qualities come from its playlist. A clip's, where the site offers
	// more than one, are handed over by the provider — there is no playlist to
	// read, but from here on they are the same thing and take the same path.
	const ordinary = media.masterUrl ? await getVariants(media.masterUrl) : (media.variants ?? []);
	const variants = [...ordinary, ...(await optInVariants(media, provider, options, ordinary))];

	// One --chapter is a range, known only now that the chapters are. With
	// --split chapters the names pick parts instead, in downloadInParts. --json
	// describes the whole video and does not need it.
	let chapterTitle = null;
	if (options.chapters?.length && !isChapterSplit(options.split) && !options.json) {
		({ from, to, title: chapterTitle } = chapterRange(media.chapters, options.chapters[0], media.durationSec));
	}

	if (options.qualities) {
		if (variants.length === 0) {
			// A clip on a site that serves exactly one file. Others hand over a
			// list, and those take the branch below like any VOD.
			process.stdout.write('This clip is served in one size only.\n');
		} else {
			const seconds = (to ?? media.durationSec ?? 0) - (from ?? 0);
			for (const choice of qualityChoices(variants, seconds)) process.stdout.write(`${choice.name}\n`);
		}
		return done(0, 'done', null, media);
	}

	if (options.json) {
		const chosen = variants.length > 0 ? selectVariant(variants, options.quality ?? 'best') : null;
		process.stdout.write(
			`${JSON.stringify(
				mediaToJson(media, provider, {
					selectedQuality: chosen?.name ?? 'original',
					sourceUrl: chosen ? chosen.url : media.directUrl,
					soundUrl: chosen?.sound?.url,
					availableQualities: variants.map((v) => v.name),
				}),
				null,
				2
			)}\n`
		);
		return done(0, 'done', null, media);
	}

	if (media.durationSec && from != null && from >= media.durationSec) {
		throw new UserFacingError(
			`--from (${formatDuration(from)}) is past the end of the video (${formatDuration(media.durationSec)}).`
		);
	}

	// Planned once here only to fail early: a VOD with nothing to split by should
	// say so before the quality picker and the confirmation, not after them. In a
	// batch that makes it a failed item, and the batch moves on.
	if (isChapterSplit(options.split)) {
		planChapterSplit({ chapters: media.chapters, from: from ?? 0, to: to ?? media.durationSec ?? null, names: options.chapters });
	}

	const outputDir = outputDirFor(media, options);
	makeFolder(outputDir);

	// Relative to outputDir, and possibly with folders in it when a template
	// asks for them. A template using {quality} cannot be expanded until the
	// quality is chosen, so the name waits for the picker in that case.
	const nameFor = (variant) => nameOf(media, provider, options, variant);
	const nameWaitsForQuality = templateUses(options.outputTemplate, 'quality');
	let requestedName = nameWaitsForQuality ? null : nameFor(null);

	// The resolved item can name itself differently from its listing entry (a
	// title edited since, say), so the check is made again with what was fetched.
	if (batch && requestedName) {
		const existing = savedPath(media, provider, options, null, batch);
		if (existing) return skipped(existing, media);
	}

	let outputPath = requestedName ? uniquePath(outputDir, requestedName) : null;

	process.stderr.write('\n');
	info(`${c.bold(media.title)}`);
	info(`${describeMedia(media)}`);
	for (const line of chapterLines(media.chapters)) info(line);
	if (from != null || to != null) {
		const game = chapterTitle ? `   ${chapterTitle}` : '';
		info(`Range:   ${formatDuration(from ?? 0)} → ${to != null ? formatDuration(to) : 'end'}${game}`);
	}
	if (outputPath) info(`File:    ${outputPath}`);
	// A name that is taken and still not skipped: savedPath found another cut there.
	if (batch && outputPath && outputPath !== placeOutput(outputDir, requestedName).path && !options.split) {
		const what = from != null || to != null ? 'does not hold all of this range' : `holds only a part of this ${media.kind === 'clip' ? 'clip' : 'video'}`;
		info(`         (the file already under that name ${what})`);
	}
	process.stderr.write('\n');

	// How much video is actually being fetched — what the size estimates describe.
	const ends = media.durationSec > 0 ? Math.min(to ?? Infinity, media.durationSec) : (to ?? 0);
	const sliceSeconds = ends - (from ?? 0);
	// An --output with a folder of its own can be on another disk than --dir.
	const targetDir = requestedName ? existingFolder(placeOutput(outputDir, requestedName).dir) : outputDir;
	const freeBytes = freeSpaceBytes(targetDir);

	let variant = null;
	let pickedFromList = false;

	if (variants.length === 0) {
		// A clip served as a single file: nothing to choose.
	} else if (options.quality != null) {
		variant = selectVariant(variants, options.quality);
	} else if (variants.length === 1) {
		// Also nothing to choose, but worth saying which one it is — so it goes
		// through the same path rather than being treated as an unknown.
		[variant] = variants;
	} else if (options.yes || !isInteractive()) {
		variant = selectVariant(variants, 'best');
	} else {
		variant = await select({
			message: freeBytes != null ? `Select quality (${formatBytes(freeBytes)} free)` : 'Select quality',
			choices: qualityChoices(variants, sliceSeconds, freeBytes, media.masterUrl ? 2 : 1),
			pageSize: 8,
		});
		if (!variant) {
			warn('Cancelled.');
			return done(130, 'cancelled', null, media);
		}
		pickedFromList = true;
	}

	const instead = variants.length > 0 ? optInInstead(variants, options.quality, variant) : null;
	if (variant && namesCodec(options.quality) && variant.name.toLowerCase() !== options.quality.trim().toLowerCase()) {
		info(`This video has no ${options.quality.trim()}. Taking ${variant.name}${instead ? `; there is ${instead.name} as well, by that name` : ''}.`);
	} else if (instead) {
		info(`Taking ${variant.name}. ${largerSizeNote(instead)}`);
	}
	if (variant?.sound) {
		assertSameLength(variant.name, variant.seconds, variant.sound.seconds);
	}

	const sourceUrl = variant ? variant.url : media.directUrl;
	if (!sourceUrl) throw new UserFacingError('No downloadable stream URL found for this item.');

	// A stream is assembled from its pieces before being remuxed, so the pieces and
	// the finished MP4 briefly exist side by side. A clip is written straight out.
	const isStream = Boolean(media.masterUrl && variant);

	info(`Quality: ${c.bold(variant ? describeVariant(variant) : 'original (clip)')}`);
	if (nameWaitsForQuality) {
		requestedName = nameFor(variant);
		if (batch) {
			const existing = savedPath(media, provider, options, variant, batch);
			if (existing) return skipped(existing, media);
		}
		outputPath = uniquePath(outputDir, requestedName);
		info(`File:    ${outputPath}`);
	} else if (batch?.partIndex && variant) {
		// --split by size is a length only once the bitrate is known, so parts
		// without their register can be recognised here at the earliest.
		const existing = savedParts(media, provider, options, variant, batch);
		if (existing) return skipped(existing, media);
	}

	// Catches the case the picker cannot: an explicit --quality, or a clip whose
	// size was never estimated.
	const estimate = estimateBytes(variant, sliceSeconds);
	// Peak usage, not the final size: for a stream that is roughly twice, because
	// the pieces are still on disk while ffmpeg writes the MP4 beside them. Warning
	// against the final size alone is how a download fills a disk two thirds in.
	//
	// A whole video served as one file is fetched in ranges first, so that it can
	// be resumed, which takes the same. What an earlier run already fetched is on
	// the disk and no longer needs room. Where there is not enough for that but
	// there is for the MP4 alone, ffmpeg reads the file from its address instead:
	// better a download that cannot be resumed than none. A clip always goes that
	// way; it is over in seconds. Picture and sound in two files are always fetched
	// first, whole or cut: ffmpeg cannot join them from their addresses.
	const apart = Boolean(variant?.sound);
	const whole = from == null && to == null;
	const oneFile = !isStream && media.kind === 'vod' && !options.split && (whole || apart) && media.durationSec > 0;
	const resumable = oneFile || (isStream && !options.split);
	// From the very start of a stream is the whole of it, --from 0 or not.
	const range = rangeKey(isStream && !from && to == null ? {} : { from, to });
	const chooseWorking = () =>
		chooseWorkingFiles({
			outputPath,
			requestedPath: placeOutput(outputDir, requestedName).path,
			owner: mediaKey(provider, media),
			range,
			quality: qualityName(variant),
			onWait: info,
		});
	const found = resumable ? await chooseWorking() : null;
	const alreadyFetched = found
		? ((await ownPartialBytes(`${found.base}.part`, mediaKey(provider, media), { anyFormat: isStream })) ?? 0) +
			(apart ? ((await ownPartialBytes(soundPartOf(found.base), mediaKey(provider, media))) ?? 0) : 0)
		: 0;
	for (const other of found?.kept ?? []) info(keptNotice(other));
	const roomForPieces = estimate == null || freeBytes == null || estimate * 2 - alreadyFetched <= freeBytes;
	const inPieces = oneFile && (roomForPieces || alreadyFetched > 0 || apart);
	const margin = apart && !whole ? estimateBytes(variant, CUT_MARGIN_SECONDS) : 0;
	const peakBytes = estimate == null ? null : isStream || inPieces ? (estimate + margin) * 2 - alreadyFetched : estimate;
	// Not asked when splitting: the whole stream is expected not to fit — that is
	// the reason for splitting — and each part is checked against the free space
	// of the moment, just before it starts.
	const tooBig = !options.split && peakBytes != null && freeBytes != null && peakBytes > freeBytes;

	// Before anything is fetched, not once all of it is. A --split download asks
	// when a part is still to come: with none, there is nothing to run it for.
	if (!options.split) requireFfmpeg();

	if (tooBig) {
		if (alreadyFetched > 0) {
			warn(
				`This needs about ${formatBytes(peakBytes)} more while it runs — the rest of the video plus the MP4 made from it — but only ${formatBytes(freeBytes)} is free on ${targetDir}.`
			);
		} else if (isStream) {
			warn(
				`This needs about ${formatBytes(peakBytes)} while it runs — ${formatBytes(estimate)} of pieces plus the MP4 built from them — but only ${formatBytes(freeBytes)} is free on ${targetDir}.`
			);
		} else {
			warn(`This needs about ${formatBytes(peakBytes)} but only ${formatBytes(freeBytes)} is free on ${targetDir}.`);
		}

		if (options.yes || !isInteractive()) {
			throw new UserFacingError(
				'Not enough free disk space.',
				'Free some space, pick a lower quality with --quality, or shorten the range with --from/--to.'
			);
		}

		const proceed = await confirm({ message: 'Try anyway?', defaultValue: false });
		if (!proceed) {
			warn('Cancelled.');
			return done(130, 'cancelled', null, media);
		}
	} else if (!options.yes && !pickedFromList) {
		// Choosing from the list already was the confirmation.
		const proceed = await confirm({ message: 'Start download?', defaultValue: true });
		if (!proceed) {
			warn('Cancelled.');
			return done(130, 'cancelled', null, media);
		}
	}

	if (oneFile && !inPieces && !tooBig) {
		info(`There is room for the video but not for resuming it (about ${formatBytes(estimate * 2)}), so an interrupted download will start again.`);
	}

	// Ctrl+C while the item was still being looked up: in a batch nothing has
	// been written for it yet, so this is the clean place to stop.
	if (batch?.shouldStop()) return done(130, 'stopped', null, media);

	// One writer per download: the requested name, not the deduplicated path,
	// because two runs of the same command must land on the same lock.
	// A template may have put the file in folders of its own; they are made
	// here, once the download is certain to go ahead.
	//
	// The name was settled before the questions, which may have been on screen for
	// hours. Another run may have saved something under it since, so it is looked
	// at again now that nobody else can.
	let placed;
	let lock;
	for (;;) {
		placed = placeOutput(outputDir, requestedName);
		makeFolder(placed.dir);
		lock = await acquireLock(placed.path, { onWait: info });
		const name = nameFor(variant);
		if (name === requestedName) break;
		await lock.release();
		requestedName = name;
	}
	let freePath = uniquePath(outputDir, requestedName);
	// A " (2)" can also be asked for by name, with --output, so it takes a lock of
	// its own. A --split download sees to its names itself.
	while (!options.split && freePath !== placed.path) {
		let second;
		try {
			second = await acquireLock(freePath, { onWait: info });
		} catch (error) {
			await lock.release();
			throw error;
		}
		const first = lock;
		const again = uniquePath(outputDir, requestedName);
		if (again === freePath) {
			lock = { release: async () => (await second.release(), await first.release()) };
			break;
		}
		await second.release();
		freePath = again;
	}
	if (freePath !== outputPath) {
		if (batch) {
			const existing = savedPath(media, provider, options, variant, batch);
			if (existing) {
				await lock.release();
				return skipped(existing, media);
			}
		}
		outputPath = freePath;
		if (!options.split) info(`File:    ${outputPath} (another run has used the first name since)`);
	}

	// A batch only makes a note of Ctrl+C, and taking the lock can last a while.
	if (batch?.shouldStop()) {
		await lock.release();
		return done(130, 'stopped', null, media);
	}

	// From here to the end Ctrl+C asks the download to stop rather than ending
	// the process, wherever it lands: while a playlist is still being looked up,
	// between two parts, during the fetch or the remux. Each of those stops at
	// its own clean point and returns, so the message is always printed and the
	// lock always released. Without this, Node's default handler ended the
	// process outright whenever no narrower listener happened to be installed.
	const interrupt = new AbortController();
	const onSigint = () => interrupt.abort();
	process.on('SIGINT', onSigint);
	const larger = largerSizeQuestion(media, provider, options, variant);
	const sound = variant?.sound ? { ...variant.sound, quality: variant.name } : null;
	const renew = provider.resolvePlayable ? (which) => freshAddress(media, provider, variant, which) : null;
	try {
		// A stream, or a whole video served as one file (Facebook), which ffmpeg
		// cuts by seeking in it. A clip is never split, as before.
		if (options.split && (isStream || media.kind === 'vod')) {
			const { code, path } = await downloadInParts({
				isStream,
				sourceUrl,
				sound,
				renew,
				outputDir: placed.dir,
				outputName: placed.file,
				from,
				to,
				media,
				options,
				variant,
				provider,
				onFetch: larger?.ask,
				signal: interrupt.signal,
			});
			if (code === 0) await larger?.tell(interrupt.signal);
			const status = code === 0 ? 'saved' : code === 75 ? 'no-space' : 'stopped';
			return done(code, status, path, media);
		}

		// Looked at again now that the lock is held: another run may have been
		// through while this one was waiting for an answer.
		const working = found ? { ...(await chooseWorking()), range } : undefined;

		const result = await fetchRange({
			isStream,
			sourceUrl,
			outputPath,
			working,
			roomOrNot: tooBig,
			inPieces,
			sound,
			renew,
			from,
			to,
			media,
			options,
			estimate,
			quality: qualityName(variant),
			provider,
			onFetch: larger?.ask,
			signal: interrupt.signal,
		});

		if (result.interrupted) {
			if (result.partial) {
				// Kept deliberately, and named so it is obvious it is not the finished
				// file. Running the same command again picks up from here.
				const partialSize = result.partials.reduce((total, path) => total + fileSize(path), 0);
				if (partialSize === 0) {
					warn('Stopped before anything was downloaded.');
					return done(130, 'stopped', outputPath, media);
				}
				// Stopped while what an earlier run left was still being checked.
				if (result.seconds > 0) warn(`Stopped after ${formatDuration(result.seconds)} (${formatBytes(partialSize)}).`);
				else warn(`Stopped. What was downloaded before (${formatBytes(partialSize)}) is kept.`);
				info('Run the same command again to resume from here.');
				return done(130, 'stopped', outputPath, media);
			}

			// It plays, and carries the item's link, so a later batch could take it
			// for the item. The next run fetches it from the start either way.
			if (batch) {
				rmSync(outputPath, { force: true });
				warn('Stopped before this one was finished; it starts again next time.');
				return done(130, 'stopped', outputPath, media);
			}

			warn(`Stopped early. Partial file kept: ${outputPath} (${formatBytes(result.size)})`);
			return done(130, 'stopped', outputPath, media);
		}

		success(`Saved ${c.bold(outputPath)} (${formatBytes(result.size)})`);
		await larger?.tell(interrupt.signal);
		return done(0, 'saved', outputPath, media);
	} finally {
		larger?.drop();
		process.off('SIGINT', onSigint);
		await lock.release();
	}
}

/**
 * The address of the same file, looked up again. An address is signed and stops
 * working after a while, which a long download on a slow line can outlast. The
 * item is handed over without its addresses, as a listing entry comes, so the
 * site is asked rather than the old ones given back. `which` is 'sound' for the
 * second file of a quality that has its sound apart.
 */
async function freshAddress(media, provider, variant, which = 'picture') {
	const fresh = await provider.resolvePlayable({ ...media, masterUrl: null, directUrl: null, variants: null });
	if (!variant) return fresh.directUrl;
	if (variant.optIn) {
		const again = (await provider.moreQualities(fresh)).find((candidate) => candidate.name === variant.name);
		return (which === 'sound' ? again?.sound?.url : again?.url) ?? null;
	}
	// A size that could not be read this time leaves another name in the same
	// place. Whether it is the same file is checked before any of it is used.
	const place = media.variants?.findIndex((candidate) => candidate.name === variant.name) ?? -1;
	const same = fresh.variants?.length === media.variants?.length ? fresh.variants?.[place] : null;
	return (fresh.variants?.find((candidate) => candidate.name === variant.name) ?? same)?.url ?? null;
}

/**
 * The sizes a site has that must be asked for by name, when this run could end
 * up with one or should mention it: in the picker, in --qualities and --json, and
 * for a --quality the ordinary ones do not have. Anything else would be a request
 * per item for nothing.
 */
async function optInVariants(media, provider, options, ordinary) {
	if (!provider.moreQualities || ordinary.length === 0) return [];
	const asked = options.quality != null && asksForMore(ordinary, options.quality);
	if (!asked && !showsSizes(options)) return [];
	try {
		return await provider.moreQualities(media);
	} catch (err) {
		if (err?.name !== 'UserFacingError') throw err;
		const message = `${provider.label} did not say which larger sizes there are: ${err.message}`;
		// Asked for by name, another size would not do; the next run may find it.
		if (asked && namesCodec(options.quality)) throw new UserFacingError(message, 'Run the same command again, or pick another --quality.');
		warn(message);
		return [];
	}
}

/** Whether this run lists the sizes, or lets one be picked from a list. */
function showsSizes(options) {
	return Boolean(options.qualities || options.json || (options.quality == null && !options.yes && isInteractive()));
}

/**
 * For a run that takes a tiny best size without having seen a list: whether the
 * site has a larger one to be asked for by name. `ask()` sends the question once
 * the download begins, `tell()` says so once it is over, `drop()` gives up on it.
 * It never holds the download up, and no answer is no error. Null for any other run.
 */
function largerSizeQuestion(media, provider, options, variant) {
	const best = options.quality == null || BEST_WORDS.includes(options.quality.trim().toLowerCase());
	if (!provider.moreQualities || !best || showsSizes(options) || !(variant?.height < SMALL_PICTURE_HEIGHT)) return null;
	const controller = new AbortController();
	let answer = null;
	return {
		ask: () => {
			answer ??= (async () => provider.moreQualities(media, { signal: controller.signal }))().catch(() => []);
		},
		tell: async (signal) => {
			if (!answer) return;
			signal.addEventListener('abort', () => controller.abort(), { once: true });
			const found = (await Promise.race([answer, sleep(LARGER_SIZE_GRACE_MS, controller.signal)])) ?? [];
			// Ends the wait as well, which would otherwise keep the program running.
			controller.abort();
			const [tallest] = found.filter(({ height }) => height > variant.height).sort((a, b) => b.height - a.height);
			if (tallest) info(`This is ${variant.name}. ${largerSizeNote(tallest)}`);
		},
		drop: () => controller.abort(),
	};
}

function largerSizeNote({ name, codec }) {
	return `There is ${name} as well, but not every player shows ${codec.toUpperCase()} in an MP4; to get it, ask for it by name: --quality ${name}`;
}

/** Whether --quality is the full name of a size only taken by name, such as "1080p-vp9". */
function namesCodec(quality) {
	return /-(vp9|av1)$/i.test(String(quality ?? '').trim());
}

/** The working file for the sound, where it is fetched apart from the picture. */
function soundPartOf(outputPath) {
	return `${outputPath}.sound.part`;
}

/** Remove what was fetched for the MP4 at `path`, the sound included. */
async function discardWorkingFiles(path) {
	await Promise.all([discardPartial(`${path}.part`), discardPartial(soundPartOf(path))]);
}

/** Refuse a picture and a sound whose lengths, where known, do not belong together. */
function assertSameLength(quality, pictureSec, soundSec) {
	if (pictureSec == null || soundSec == null || lengthsMatch(pictureSec, soundSec)) return;
	throw new UserFacingError(
		`The picture of ${quality} is ${formatDuration(pictureSec)} long and its sound ${formatDuration(soundSec)}, so they were not joined.`,
		'Take another --quality: the ordinary ones have both in one file.'
	);
}

function done(code, status, file, media) {
	return { code, status, file, id: media?.id ?? null };
}

function skipped({ path, by, parts = null, register = null }, media) {
	if (parts) {
		const count = parts.length === 1 ? '1 part' : `${parts.length} parts`;
		info(`Already saved in ${count} in ${dirname(parts[0])} (recognised by the links in their metadata)`);
		return { ...done(0, 'skipped', path, media), skippedBy: by };
	}
	// A finished --split download is known by its register, the parts having
	// perhaps been moved away, so that is the file worth naming.
	if (register) info(`Already saved in parts, as recorded in ${register}`);
	else if (by === 'id') info(`Already saved as ${path} (recognised by the link in its metadata)`);
	else info(`Already saved: ${path}`);
	return { ...done(0, 'skipped', path, media), skippedBy: by };
}

function outputDirFor(media, options) {
	return resolveOutputDir({
		dir: options.dir,
		envDir: process.env.ANY_DL_DIR,
		channel: media.channel,
		perChannel: options.channelDir,
	});
}

/** What a quality is called, in {quality} and in the file's own tags. */
function qualityName(variant) {
	return variant ? variant.name : 'original';
}

/**
 * The name this item downloads under: the one its options ask for, unless
 * another item's files already hold that name (two streams with the same day
 * and title), in which case it carries the id as well — see claimName.
 */
function nameOf(media, provider, options, variant) {
	const name = outputName(media, {
		output: options.output,
		template: options.outputTemplate,
		provider: provider.key,
		quality: qualityName(variant),
	});
	return claimName(
		outputDirFor(media, options),
		name,
		{ key: mediaKey(provider, media), provider: provider.key, id: media.id },
		{ providers: PROVIDERS }
	);
}

/**
 * Where this item would be saved, if it already is. The name is the one a
 * download would ask for — the default is built from channel, date and title,
 * a template expands the same way — so a re-run finds exactly what the last
 * run wrote.
 *
 * Failing that, a batch looks for a file tagged with this item's link: one
 * renamed or moved since, or saved under a title the site has edited since; a
 * --split batch looks for a complete set of parts first (see savedParts).
 * Resolves `{ path, by }`, by being "name" or "id", or null.
 */
function savedPath(media, provider, options, variant, batch = null) {
	const { path, dir } = placeOutput(outputDirFor(media, options), nameOf(media, provider, options, variant));
	const key = mediaKey(provider, media);
	if (alreadySaved(path)) {
		// A --from/--to cut saved under the same name must not pass for the whole,
		// or for another cut. A name with the quality in it was never judged by the
		// length of a file that does not say what it holds, and still is not.
		const byLength = isWhole(batch) && Boolean(batch.idIndex || batch.partIndex) && !templateUses(options.outputTemplate, 'quality');
		const file = batch ? copyByName(path, key, wantedFile(media, options, variant, batch), { byLength, providers: PROVIDERS }) : path;
		if (file) return { path: file, by: 'name' };
	}
	if (options.split) {
		const base = savedInParts(path, wantedRange(media, provider, batch));
		if (base) return { path: base, by: 'name', register: registryPath(base) };
	}

	if (batch?.partIndex) return savedParts(media, provider, options, variant, batch);
	if (!batch?.idIndex) return null;
	if (!key) return null;
	const { root, depth } = searchRoot(options, dir);
	const found = batch.idIndex.find(root, depth, key, wantedFile(media, options, variant, batch));
	return found ? { path: found, by: 'id' } : null;
}

/**
 * The parts of an earlier --split run whose register is gone, when they are
 * certain to hold what this run wants. Their tags say which stretch each holds;
 * parts saved before that was written have to be the whole item cut the way this
 * run would cut it. Null whenever that cannot be told, or not yet: chapters are
 * known only once the item has been looked up, and a size is a length only once
 * the variant is chosen.
 */
function savedParts(media, provider, options, variant, batch) {
	const key = mediaKey(provider, media);
	if (!key || !(media.durationSec > 0)) return null;
	const wanted = wantedRange(media, provider, batch);
	const { path, dir } = placeOutput(outputDirFor(media, options), nameOf(media, provider, options, variant));
	// An unfinished register is resumed, whatever else is lying around.
	if (unfinishedInParts(path, wanted)) return null;

	const { root, depth } = searchRoot(options, dir);
	const wantedAsFile = wantedFile(media, options, variant, batch);
	const { quality } = wantedAsFile;
	const held = batch.partIndex.findPartsHolding(root, depth, key, { ...wanted, quality });
	if (held) return { path: held.base, by: 'id', parts: held.files };
	// Saved as one file by a run without --split: under its own name that has
	// always counted, so it does under another.
	const file = batch.partIndex.find(root, depth, key, wantedAsFile);
	if (file) return { path: file, by: 'id' };
	// Parts that do not say their stretch do not say their quality either.
	if (!isWhole(batch) || quality != null) return null;

	let plan = null;
	if (isChapterSplit(options.split)) {
		if (!media.chapters?.length) return null;
		plan = planChapterSplit({ chapters: media.chapters, from: 0, to: media.durationSec });
	} else if (options.split.trim().toLowerCase() !== 'auto') {
		let splitSeconds;
		try {
			splitSeconds = parseSplit(options.split, { bytesPerSecond: variant?.bandwidth ? variant.bandwidth / 8 : null });
		} catch (err) {
			if (err instanceof UserFacingError) return null;
			throw err;
		}
		plan = planParts({ from: 0, to: media.durationSec, splitSeconds });
	}

	const set = batch.partIndex.findParts(root, depth, key, { plan, durationSec: media.durationSec });
	return set ? { path: set.base, by: 'id', parts: set.files } : null;
}

/** Whether a batch wants whole items rather than a --from/--to range of each. */
function isWhole(batch) {
	return batch?.from == null && batch?.to == null;
}

/**
 * What a batch asks for of one item, as copyByName takes it. The quality only
 * matters when the names carry it: someone keeping one file per quality wants
 * each of them, while for anyone else the video is saved already.
 */
function wantedFile(media, options, variant, batch) {
	const quality = templateUses(options.outputTemplate, 'quality') ? qualityName(variant) : null;
	return { from: batch.from ?? null, to: batch.to ?? null, itemSec: media.durationSec ?? null, quality };
}

/** The same, as registerCovers takes it. */
function wantedRange(media, provider, batch) {
	const openEnd = reachesEnd(media, batch?.to ?? null);
	return { provider: provider.key, id: media.id, from: batch?.from ?? 0, to: openEnd ? media.durationSec : batch.to, openEnd, length: media.durationSec };
}

/** Where a batch looks for files by their tags, and how many folders down. */
function searchRoot(options, dir) {
	// Searched from the output directory the user chose, before --channel-dir
	// adds the channel's folder, and as deep as this item's own folder is — at
	// least one level, so a file moved into a channel folder, or out of one, is
	// found either way.
	let root = resolveOutputDir({ dir: options.dir, envDir: process.env.ANY_DL_DIR });
	let rel = relative(root, dir);
	if (rel.startsWith('..') || isAbsolute(rel)) {
		root = dir;
		rel = '';
	}
	return { root, depth: Math.max(1, rel.split(sep).filter(Boolean).length) };
}

/**
 * The links a batch works through: the lines of a --batch file, or every VOD of
 * a channel for --all. Each item is `{ label, target }` for a link still to be
 * looked up, or `{ label, media, provider }` for an entry already listed.
 */
async function batchItems(options) {
	if (options.batch) {
		const entries = readBatchList(options.batch);
		// A site named for the whole file, for lines that are a bare id: checked
		// once here, so a typo fails before the first item rather than on each.
		if (options.provider) await resolveProvider({ target: '', provider: options.provider, chooseSite: null });
		return entries.map((entry) => ({ label: `line ${entry.line}: ${entry.target}`, target: entry.target }));
	}

	if (!options.target) {
		throw new UserFacingError('--all needs a channel.', 'Example: any-dl twitch somechannel --all');
	}

	const provider = await resolveProvider({
		target: options.target,
		provider: options.provider,
		env: process.env.ANY_DL_PROVIDER,
		chooseSite: null,
	});
	const target = provider.parseTarget(options.target);
	if (target.type !== 'channel') {
		throw new UserFacingError(
			'--all needs a channel, and this is a link to a single item.',
			'Drop --all to download just this one, or give the channel name.'
		);
	}

	if (options.clips) return clipBatchItems(provider, target.channel, options);

	info(`Fetching VODs for ${c.bold(target.channel)}…`);
	const limits = [];
	const listed = await provider.getChannelVods(target.channel, { limit: Infinity, onLimit: (message) => limits.push(message) });
	const items = selectChannelItems(listed, { since: options.since, limit: options.limit });

	if (listed.length === 0) throw new UserFacingError(`No VODs found for channel "${target.channel}".`);
	rememberChannel(provider.key, target.channel);
	for (const message of limits) warn(message);
	if (items.length !== listed.length) {
		info(`${items.length} of the ${listed.length} VODs listed match --since/--limit.`);
	}

	return items.map((media) => ({
		label: `${formatDate(media.startTime).slice(0, 10)} ${media.title}`,
		media,
		provider,
	}));
}

/** --all --clips: the clips listChannelClips settles on, in its order. */
async function clipBatchItems(provider, channel, options) {
	const { items, listed, period } = await listChannelClips(provider, channel, options, options.limit);

	if (listed.length === 0) {
		info(`${provider.label} lists no clips for ${channel} (${PERIOD_WORDS[period]}).`);
		return [];
	}
	rememberChannel(provider.key, channel);
	if (items.length !== listed.length) {
		info(`${items.length} of the ${listed.length} clips listed match --min-views/--since/--limit.`);
	}

	return items.map((media) => ({
		label: `${formatDate(media.startTime).slice(0, 10)} ${media.title} (${media.views.toLocaleString('en-US')} views)`,
		media,
		provider,
	}));
}

/**
 * --batch and --all: the single-item path, once per item, without ever asking.
 *
 * A failed item is recorded and the next one started; the summary at the end
 * lists what failed and why, and the exit code is 1 if anything did. Ctrl+C
 * stops the whole batch: the item underway keeps its resume state exactly as a
 * single download does, and the ones after it are never started.
 */
async function runBatch(options) {
	const { from, to } = parseTimeRange(options);
	// Nothing in a batch may stop to ask: the quality defaults to the best, a
	// download that does not fit fails, and no picker is ever drawn.
	const itemOptions = { ...options, yes: true };
	const json = options.progress === 'json';
	// One scan of the output directory per run, made only once an item is not
	// found by name, and shared by every item after it. A --split run looks for
	// parts before whole files (see savedParts).
	const index = createIdIndex({ providers: PROVIDERS });
	const [idIndex, partIndex] = options.split ? [null, index] : [index, null];

	// Clip titles repeat, so in bulk a clip's name carries its id, or the second
	// "LOL" of an evening would be taken for the first and skipped. A template
	// given by the user is respected, with a word if it leaves the id out.
	if (options.all && options.clips) {
		if (!options.outputTemplate) itemOptions.outputTemplate = BULK_CLIP_TEMPLATE;
		else if (!templateUses(options.outputTemplate, 'id')) {
			warn('--output-template has no {id}: of clips with the same title and date, the first gets the name as it is and the others get their id added.');
		}
	}

	const items = await batchItems(options);
	if (items.length === 0) {
		info('Nothing to download.');
		return 0;
	}

	info(`${items.length} item${items.length === 1 ? '' : 's'} to download.`);
	if (options.quality == null) info('No --quality given, so each item is taken in the best quality it has.');

	let stopping = false;
	// For what an item may be waiting for before its download has begun.
	const interrupt = new AbortController();
	const onSigint = () => {
		stopping = true;
		interrupt.abort();
	};
	process.on('SIGINT', onSigint);

	const results = [];
	try {
		for (const [index, item] of items.entries()) {
			if (stopping) break;

			process.stderr.write('\n');
			info(`${c.bold(`[${index + 1}/${items.length}]`)} ${item.label}`);

			let outcome;
			try {
				let { provider, media } = item;
				if (!media) {
					provider = await resolveProvider({
						target: item.target,
						provider: options.provider,
						env: process.env.ANY_DL_PROVIDER,
						chooseSite: null,
					});
					media = await resolveMedia(provider.parseTarget(item.target), provider, { ...itemOptions, batch: true }, interrupt.signal);
				}
				const result = await downloadMedia(media, provider, itemOptions, {
					from,
					to,
					batch: { index: index + 1, shouldStop: () => stopping, signal: interrupt.signal, idIndex, partIndex },
				});

				if (result.status === 'stopped' || result.status === 'cancelled') {
					stopping = true;
					outcome = { label: item.label, status: 'stopped', file: result.file, id: result.id };
				} else if (result.status === 'no-space') {
					outcome = { label: item.label, status: 'failed', reason: 'not enough disk space for the next part', file: result.file, id: result.id };
				} else {
					outcome = { label: item.label, status: result.status, file: result.file, id: result.id, skippedBy: result.skippedBy ?? null };
				}
			} catch (err) {
				const interrupted = interrupt.signal.aborted && err?.name === 'AbortError';
				const reason = interrupted ? null : err?.name === 'UserFacingError' ? err.message : String(err?.message ?? err);
				if (interrupted) {
					warn('Stopped before the download began.');
				} else if (err?.name === 'UserFacingError') {
					error(reason);
					if (err.hint) process.stderr.write(`  ${c.gray(err.hint)}\n`);
				} else {
					// Not a message meant for the user: a bug, so the stack is worth seeing.
					error(reason);
					process.stderr.write(`${err?.stack ?? ''}\n`);
				}
				outcome = { label: item.label, status: stopping ? 'stopped' : 'failed', reason, id: item.media?.id ?? null };
			}

			results.push(outcome);
			if (json) {
				process.stdout.write(
					`${JSON.stringify({
						event: 'item',
						item: index + 1,
						total: items.length,
						id: outcome.id ?? null,
						status: outcome.status,
						file: outcome.file ?? null,
						reason: outcome.reason ?? null,
						skippedBy: outcome.skippedBy ?? null,
					})}\n`
				);
			}
		}
	} finally {
		process.off('SIGINT', onSigint);
	}

	const summary = summarizeBatch(results, { total: items.length, interrupted: stopping });
	process.stderr.write('\n');
	for (const line of summary.lines) {
		if (line.startsWith('  ')) process.stderr.write(`${line}\n`);
		else if (summary.exitCode === 0) success(line);
		else warn(line);
	}
	if (stopping) info('Run the same command again to carry on: saved items are skipped and the stopped one resumes.');
	return summary.exitCode;
}

// How often --wait asks whether the channel has gone live. Often enough that
// little of the start is lost — the playlist itself reaches back about half a
// minute — and rare enough to stay well clear of any rate limit.
const WAIT_INTERVAL_SECONDS = 60;
// A channel that is live but whose stream cannot be opened: every few seconds to
// begin with, since the broadcast is passing, then at the usual pace.
const SOON_SECONDS = 5;
const SOON_ATTEMPTS = 12;

/** "live since 2026-12-23 05:44 · ROB RUN · 14,187 watching" */
function describeLive(media) {
	const parts = [`live since ${formatDate(media.startTime)}`];
	if (media.category) parts.push(media.category);
	if (media.views) parts.push(`${media.views.toLocaleString('en-US')} watching`);
	return parts.join(' · ');
}

/**
 * The channel's current broadcast. Without --wait an offline channel is an
 * error; with it, the channel is asked again every minute until it goes live,
 * or until Ctrl+C, which resolves null.
 *
 * Resolves `{ media, archive, variants }`. The playlist is read here because it
 * is part of the waiting: one that cannot be read just as the channel goes live
 * is asked for again, soon at first, rather than ending a wait of hours.
 * Exported for tests.
 */
export async function waitForLive(provider, channel, options, { wait = sleep } = {}) {
	const open = async (media, signal = null) => {
		const archive = options.fromStart ? await findLiveArchive(provider, media, { wait, signal }) : null;
		if (signal?.aborted) return null;
		return { media, archive, variants: archive ?? (await getVariants(media.masterUrl, { signal })) };
	};
	let refused = 0;
	const notYet = (err) => {
		if (!options.wait || !(err instanceof UserFacingError)) throw err;
		refused += 1;
		warn(`${channel} is live, but its stream could not be opened yet (${err.message.replace(/\.$/, '')}).`);
	};

	info(`Checking whether ${c.bold(channel)} is live on ${provider.label}…`);
	// The first answer is allowed to fail loudly: an unknown channel should say
	// so now, not after an evening of waiting for it.
	const media = await provider.getLive(channel);
	if (media) {
		try {
			return await open(media);
		} catch (err) {
			notYet(err);
		}
	}

	if (!options.wait) {
		throw new UserFacingError(
			`${channel} is not live on ${provider.label} right now.`,
			`Use -l to list its VODs, or add --wait to start recording as soon as it goes live.`
		);
	}

	if (!media) info(`Not live yet. Checking every ${WAIT_INTERVAL_SECONDS} s until it is — Ctrl+C to give up.`);

	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	try {
		for (;;) {
			const seconds = refused > 0 && refused <= SOON_ATTEMPTS ? SOON_SECONDS : WAIT_INTERVAL_SECONDS;
			if (options.progress === 'json') {
				process.stdout.write(`${JSON.stringify({ event: 'waiting', provider: provider.key, channel, nextCheckSec: seconds })}\n`);
			}
			await wait(seconds * 1000, controller.signal);
			if (controller.signal.aborted) return null;

			let live = null;
			try {
				live = await provider.getLive(channel, { signal: controller.signal });
				if (!live) refused = 0;
			} catch (err) {
				if (controller.signal.aborted) return null;
				// A failed check is not a reason to give up hours of waiting: the
				// network drops, a site has a bad minute. The next round tries again.
				if (!(err instanceof UserFacingError)) throw err;
				warn(`Could not check (${err.message.replace(/\.$/, '')}); trying again.`);
			}
			if (!live) continue;
			try {
				const opened = await open(live, controller.signal);
				return controller.signal.aborted ? null : opened;
			} catch (err) {
				if (controller.signal.aborted) return null;
				notYet(err);
			}
		}
	} finally {
		process.off('SIGINT', stop);
		process.off('SIGTERM', stop);
	}
}

/**
 * Where a recording goes: the requested name, or the first " (2)", " (3)" … that
 * is free. A partial recording of this same broadcast at this quality is not in
 * the way — it is carried on, which is what running the command again after a
 * crash or a lost connection should do. Any other partial is left alone.
 */
async function liveOutputPath(path, media, variant, fromStart) {
	const ext = extname(path);
	const stem = path.slice(0, path.length - ext.length);
	for (let counter = 1; ; counter += 1) {
		const candidate = counter === 1 ? path : `${stem} (${counter})${ext}`;
		if (existsSync(candidate)) continue;
		const partial = `${candidate}.part`;
		if (!existsSync(partial)) return { path: candidate, append: false };
		if (await partialBelongs(partial, { broadcast: media.id, quality: variant.name, fromStart })) return { path: candidate, append: true };
	}
}

// A broadcast this young may simply have no recording yet: Twitch's was seen to
// appear about fifteen seconds in, and --wait can notice a start sooner.
const ARCHIVE_EXPECTED_WITHIN_SECONDS = 120;
const ARCHIVE_RETRY_SECONDS = 10;
const ARCHIVE_ATTEMPTS = 3;
// The age above comes from two clocks, the site's and this computer's. One that
// runs behind would keep any broadcast young, so the asking is counted as well.
const ARCHIVE_MOST_ATTEMPTS = ARCHIVE_EXPECTED_WITHIN_SECONDS / ARCHIVE_RETRY_SECONDS;

/**
 * --from-start: the qualities of the recording the site is making of this
 * broadcast, or null when there is none to read. That is not an error. The
 * broadcast is passing meanwhile, so recording it from now on, and saying so,
 * serves better than a refusal, above all with --wait and nobody watching.
 * `signal` ends the looking, with null. Exported for tests.
 */
export async function findLiveArchive(provider, media, { wait = sleep, signal = null } = {}) {
	let why = '';
	for (let attempt = 1; ; attempt += 1) {
		let worthAsking = (Date.now() - Date.parse(media.startTime ?? '')) / 1000 < ARCHIVE_EXPECTED_WITHIN_SECONDS;
		try {
			const masterUrl = await provider.getLiveArchive?.(media, { onWait: info, signal });
			if (masterUrl) return await getVariants(masterUrl, { signal });
			why = 'the site offers none, as when a channel keeps no VODs';
		} catch (err) {
			if (signal?.aborted) return null;
			if (!(err instanceof UserFacingError)) throw err;
			why = err.message.replace(/\.$/, '');
			if (![403, 404].includes(err.status)) worthAsking ||= attempt < ARCHIVE_ATTEMPTS;
		}
		if (!worthAsking || attempt >= ARCHIVE_MOST_ATTEMPTS) break;
		await wait(ARCHIVE_RETRY_SECONDS * 1000, signal);
		if (signal?.aborted) return null;
	}
	warn(`No recording of this broadcast to start from (${why}).`);
	info('Recording from now on instead.');
	return null;
}

/** The variant of a fresh master playlist that matches the one being recorded. */
function sameVariant(variants, variant) {
	return variants.find((candidate) => candidate.name === variant.name) ?? selectVariant(variants, String(variant.height ?? 'best'));
}

/**
 * Progress for a recording: a single line on a terminal, a line a minute in a
 * log, and NDJSON for a program. The JSON lines have the shape of a download's,
 * with what cannot be known left null — there is no total, so no ratio — and
 * `live: true` plus what was left out added.
 */
function makeLiveReporter(mode) {
	if (mode === 'none') return { onProgress: undefined, onEvent: () => {}, done: () => {} };

	if (mode === 'json') {
		const emit = (object) => process.stdout.write(`${JSON.stringify(object)}\n`);
		return {
			onProgress: (stats) =>
				emit({
					event: 'progress',
					seconds: Number(stats.seconds.toFixed(3)),
					totalSeconds: null,
					bytes: stats.bytes,
					estimatedBytes: null,
					ratio: null,
					speed: Number(stats.speed.toFixed(3)),
					live: true,
					advertSeconds: Number(stats.advertSeconds.toFixed(3)),
					missedSeconds: Number(stats.missedSeconds.toFixed(3)),
				}),
			onEvent: (event) => {
				if (event.type === 'advert-end') emit({ event: 'advert', seconds: Number(event.seconds.toFixed(3)) });
				if (event.type === 'missed') emit({ event: 'missed', seconds: Number(event.seconds.toFixed(3)), reason: event.why });
			},
			done: () => {},
		};
	}

	const describe = (event) => {
		if (event.type === 'advert-start') return 'Advert running — leaving it out.';
		if (event.type === 'advert-end') return `Back to the broadcast after ${formatDuration(event.seconds)} of adverts.`;
		if (event.type === 'missed') {
			if (event.why === 'lost') {
				return `About ${formatDuration(event.seconds)} recorded earlier is no longer in the file, as after a power cut, and is missing from the recording.`;
			}
			return event.why === 'failed'
				? `A piece of ${event.seconds.toFixed(1)} s could not be fetched and is missing from the recording.`
				: `${formatDuration(event.seconds)} of the broadcast passed before it could be fetched and is missing from the recording.`;
		}
		if (event.type === 'caught-up') return `Caught up with the broadcast at ${formatDuration(event.seconds)}; recording on as it goes.`;
		if (event.type === 'reopened') return 'The playlist stopped answering; picked the stream up again.';
		return null;
	};

	if (!process.stderr.isTTY) {
		let lastLogged = 0;
		return {
			onProgress: (stats) => {
				if (stats.seconds - lastLogged < 60) return;
				lastLogged = stats.seconds;
				info(`Recording: ${formatDuration(stats.seconds)} · ${formatBytes(stats.bytes)}`);
			},
			onEvent: (event) => {
				const message = describe(event);
				if (message) (event.type === 'missed' ? warn : info)(message);
			},
			done: () => {},
		};
	}

	const out = process.stderr;
	let painted = false;
	let lastBytes = 0;
	let lastSampleAt = Date.now();
	let rate = 0;
	let last = null;

	const clear = () => {
		if (!painted) return;
		readline.cursorTo(out, 0);
		readline.clearLine(out, 0);
		painted = false;
	};
	const paint = () => {
		if (!last) return;
		clear();
		out.write(formatLiveProgress({ ...last, rate, width: out.columns || 80 })[0]);
		painted = true;
	};

	return {
		onProgress: (stats) => {
			const now = Date.now();
			const elapsed = (now - lastSampleAt) / 1000;
			if (elapsed >= 1 && stats.bytes >= lastBytes) {
				const sample = (stats.bytes - lastBytes) / elapsed;
				// Segments arrive in bursts every few seconds, so this is smoothed
				// harder than a download's rate.
				rate = rate === 0 ? sample : rate * 0.8 + sample * 0.2;
				lastBytes = stats.bytes;
				lastSampleAt = now;
			}
			last = stats;
			paint();
		},
		onEvent: (event) => {
			const message = describe(event);
			if (!message) return;
			clear();
			(event.type === 'missed' ? warn : info)(message);
			paint();
		},
		done: clear,
	};
}

/**
 * --live: record a channel's current broadcast until it ends or Ctrl+C, then
 * remux the recording into an MP4. Either way of stopping saves the file, so
 * both exit 0; running out of disk saves it too, and exits 75 like --split.
 */
async function runLive(target, provider, options) {
	if (target.type !== 'channel') {
		throw new UserFacingError(
			'--live records a channel, and this is a link to a single VOD or clip.',
			'Give the channel instead, e.g. any-dl twitch somechannel --live.'
		);
	}
	if (!provider.getLive) {
		throw new UserFacingError(`Recording live streams is not supported on ${provider.label} yet.`);
	}

	// Before the wait and the recording, not after hours of either.
	if (!options.json && !options.qualities) requireFfmpeg();
	const found = await waitForLive(provider, target.channel, options);
	if (!found) {
		warn('Stopped waiting.');
		return 130;
	}
	const { media, archive, variants } = found;
	rememberChannel(provider.key, media.channel);

	if (options.qualities) {
		for (const choice of qualityChoices(variants, 0)) process.stdout.write(`${choice.name}\n`);
		return 0;
	}

	if (options.json) {
		const chosen = selectVariant(variants, options.quality ?? 'best');
		process.stdout.write(
			`${JSON.stringify(
				mediaToJson(media, provider, {
					selectedQuality: chosen.name,
					sourceUrl: chosen.url,
					availableQualities: variants.map((v) => v.name),
				}),
				null,
				2
			)}\n`
		);
		return 0;
	}

	const outputDir = outputDirFor(media, options);
	makeFolder(outputDir);

	process.stderr.write('\n');
	info(c.bold(media.title));
	info(describeLive(media));
	process.stderr.write('\n');

	// Nothing is asked once --wait is in play: the channel may go live hours after
	// the command was typed, with nobody at the keyboard to answer.
	const unattended = options.yes || options.wait || !isInteractive();
	let variant;
	let pickedFromList = false;
	if (options.quality != null) variant = selectVariant(variants, options.quality);
	else if (variants.length === 1 || unattended) variant = selectVariant(variants, 'best');
	else {
		variant = await select({ message: 'Select quality', choices: qualityChoices(variants, 0), pageSize: 8 });
		if (!variant) {
			warn('Cancelled.');
			return 130;
		}
		pickedFromList = true;
	}
	info(`Quality: ${c.bold(describeVariant(variant))}`);

	const requestedName = nameOf(media, provider, options, variant);
	const placed = placeOutput(outputDir, requestedName);
	makeFolder(placed.dir);
	const place = () => liveOutputPath(placed.path, media, variant, Boolean(archive));
	let { path: outputPath, append } = await place();
	info(`File:    ${outputPath}`);
	if (append) info('A partial recording of this broadcast is there already; carrying it on.');
	if (archive) describeBacklog(media, variant, placed.dir);

	if (!unattended && !pickedFromList) {
		const proceed = await confirm({ message: 'Start recording?', defaultValue: true });
		if (!proceed) {
			warn('Cancelled.');
			return 130;
		}
	}

	let lock = await acquireLock(placed.path, { onWait: info });
	// As for a download: another run may have used the name while a question was
	// on screen.
	const settled = await place();
	if (settled.path !== outputPath) info(`File:    ${settled.path} (another run has used the first name since)`);
	({ path: outputPath, append } = settled);
	// A " (2)" can also be asked for by name, so it gets a lock of its own.
	while (outputPath !== placed.path) {
		let second;
		try {
			second = await acquireLock(outputPath, { onWait: info });
		} catch (error) {
			await lock.release();
			throw error;
		}
		const again = await place();
		if (again.path === outputPath) {
			const first = lock;
			append = again.append;
			lock = { release: async () => (await second.release(), await first.release()) };
			break;
		}
		await second.release();
		({ path: outputPath, append } = again);
		info(`File:    ${outputPath} (another run has used the earlier name since)`);
	}

	// As for a download: from here until the lock is released, Ctrl+C asks the
	// recording to stop rather than ending the process, wherever it lands — so
	// what was recorded is always combined and the lock always released. SIGTERM
	// is taken the same way, being what a program driving this sends to stop it.
	const interrupt = new AbortController();
	const stop = () => interrupt.abort();
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	try {
		return await recordAndSave({ media, provider, options, variant, outputPath, append, fromStart: Boolean(archive), signal: interrupt.signal });
	} finally {
		process.off('SIGINT', stop);
		process.off('SIGTERM', stop);
		await lock.release();
	}
}

/** What --from-start is about to fetch before it is level with the broadcast. */
function describeBacklog(media, variant, dir) {
	const elapsed = (Date.now() - Date.parse(media.startTime ?? '')) / 1000;
	if (!(elapsed > 0)) return;
	const bytes = estimateBytes(variant, elapsed);
	info(`From the start: ${formatDuration(elapsed)} broadcast so far${bytes ? `, about ${formatBytes(bytes)}` : ''}`);
	const free = freeSpaceBytes(dir);
	// The pieces and the MP4 made from them are on the disk together at the end.
	if (bytes && free != null && free < bytes * 2) {
		warn(`That needs about ${formatBytes(bytes * 2)} while it is combined, and ${formatBytes(free)} is free. Recording stops, and saves, before the disk fills up.`);
	}
}

async function recordAndSave({ media, provider, options, variant, outputPath, append, fromStart, signal }) {
	const partPath = `${outputPath}.part`;
	info('Recording — Ctrl+C stops it and saves what has been recorded.');
	process.stderr.write('\n');

	const reporter = makeLiveReporter(options.progress);

	let result;
	try {
		result = await recordLive({
			playlistUrl: variant.url,
			reopen: async () => {
				const again = await provider.getLive(media.channel, { signal });
				if (!again || String(again.id) !== String(media.id)) return null;
				if (fromStart) {
					const masterUrl = await provider.getLiveArchive(again, { signal, onWait: info });
					return masterUrl ? sameVariant(await getVariants(masterUrl, { signal }), variant).url : variant.url;
				}
				return sameVariant(await getVariants(again.masterUrl, { signal }), variant).url;
			},
			target: partPath,
			broadcast: media.id,
			quality: variant.name,
			append,
			fromStart,
			concurrency: options.connections,
			signal,
			onProgress: reporter.onProgress,
			onEvent: reporter.onEvent,
			freeBytes: () => freeSpaceBytes(dirname(outputPath)),
		});
	} finally {
		reporter.done();
	}

	const why = {
		ended: 'The stream has ended.',
		interrupted: 'Stopped.',
		stalled: 'Nothing has arrived for five minutes although the channel still shows as live; stopping.',
		unreachable: `Neither the stream nor the site has answered for fifteen minutes; stopping and saving what was recorded. ${fromStart ? 'The VOD should hold the rest once the network is back.' : 'Running the same command while the stream is still live records the rest.'}`,
		disk: 'The disk is nearly full; stopping while there is still room to write the MP4.',
		format: `The stream changed format part way through, which one file cannot hold. What came before is saved; run the same command again${fromStart ? ' without --from-start' : ''} to record the rest into a second file.`,
	}[result.reason];
	(result.reason === 'ended' || result.reason === 'interrupted' ? info : warn)(why);

	if (result.behindSeconds >= 60) {
		warn(`This was still catching up: about ${formatDuration(result.behindSeconds)} already broadcast is not in the recording.`);
	}

	if (result.seconds < MINIMUM_USEFUL_SECONDS) {
		await discardLivePartial(partPath);
		if (result.reason === 'interrupted') {
			info('Nothing had been recorded yet, so there is no file.');
			return 130;
		}
		throw new UserFacingError('Nothing was recorded.', 'The stream may have ended just as recording began.');
	}

	info(`Combining ${formatDuration(result.seconds)} of recording…`);
	const combining = makeProgressReporter({
		mode: options.progress,
		totalSeconds: result.seconds,
		estimatedBytes: result.bytes,
		event: 'combining',
		label: 'Combining',
	});
	const remuxed = await download({
		url: partPath,
		output: outputPath,
		// What was recorded, so combining shows a ratio and an ETA.
		durationSec: result.seconds,
		faststart: options.faststart,
		metadata: fileMetadata({ ...media, webUrl: provider.webUrl(media) }),
		onProgress: combining.onProgress,
	});
	combining.done();

	const keptHint = `The recording is kept in ${partPath} — it plays as it is, and running the same command while the stream is still live carries it on.`;
	if (remuxed.interrupted) {
		rmSync(outputPath, { force: true });
		warn('Stopped while combining.');
		info(keptHint);
		return 130;
	}
	if (remuxFellShort(remuxed.seconds, result.seconds)) {
		rmSync(outputPath, { force: true });
		throw new UserFacingError(
			`Combining produced ${formatDuration(remuxed.seconds)} of video out of ${formatDuration(result.seconds)} recorded.`,
			keptHint
		);
	}

	await discardLivePartial(partPath);
	success(`Saved ${c.bold(outputPath)} (${formatBytes(fileSize(outputPath))}, ${formatDuration(remuxed.seconds || result.seconds)})`);
	if (result.advertSeconds > 0) info(`Left out ${formatDuration(result.advertSeconds)} of adverts.`);
	if (result.missedSeconds > 0) {
		warn(`About ${formatDuration(result.missedSeconds)} of the broadcast is missing: it passed while it could not be fetched.`);
	}
	// Saved, but cut short by something other than the broadcast ending: a
	// caller (the panel, a script) can tell the recording is incomplete.
	return result.reason === 'disk' || result.reason === 'unreachable' ? 75 : 0;
}
