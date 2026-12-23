import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { HELP_TEXT, parseArgs } from './args.js';
import { completionScript } from './completion.js';
import { chaptersInRange } from './chapters.js';
import { listingToJson, mediaToJson } from './contract.js';
import { discardPartial, downloadSegments } from './downloader.js';
import { download, fileMetadata, remuxFellShort } from './ffmpeg.js';
import { describeVariant, estimateBytes, getVariants, selectVariant } from './hls.js';
import { acquireLock } from './lock.js';
import { getSegments, selectSegmentRange } from './segments.js';
import {
	hasRoomFor,
	loadRegistry,
	isChapterSplit,
	parseSplit,
	partFilename,
	planChapterParts,
	planParts,
	registryPath,
	registrySignature,
	registryComplete,
	saveRegistry,
} from './parts.js';
import { confirm, input, isInteractive, select } from './prompt.js';
import { resolveProvider } from './providers/index.js';
import {
	c,
	formatBytes,
	formatDate,
	formatDuration,
	formatProgress,
	info,
	success,
	warn,
} from './ui.js';
import {
	freeSpaceBytes,
	parseTimecode,
	resolveOutputDir,
	uniquePath,
	UserFacingError,
} from './util.js';
import { outputName, placeOutput, templateUses } from './naming.js';

// Below this, ffmpeg wrote a container header and nothing else.
const MINIMUM_USEFUL_SECONDS = 0.1;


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
		const needed = bytes == null ? null : bytes * peakMultiplier;
		if (needed != null && freeBytes != null && needed > freeBytes) columns.push(' — not enough space');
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

/** Resolve the CLI target into a single VOD/clip, prompting when needed. */
async function resolveMedia(target, provider, options) {
	if (target.type === 'video') return provider.getVideo(target.id, { channel: target.channel });
	if (target.type === 'clip') return provider.getClip(target.id);

	// The picker can swap between a channel's VODs and its clips, which means
	// fetching the other list rather than making the user rerun the command.
	let clips = options.clips;

	for (;;) {
		const label = clips ? 'clips' : 'VODs';
		info(`Fetching ${label} for ${c.bold(target.channel)}…`);

		const items = clips
			? await provider.getChannelClips(target.channel, { limit: options.limit })
			: await provider.getChannelVods(target.channel, { limit: options.limit });

		if (items.length === 0) {
			// Only a fresh run has nothing to fall back to. Having switched, the
			// list we came from is known to have had something in it.
			if (clips === options.clips) {
				throw new UserFacingError(`No ${label} found for channel "${target.channel}".`);
			}
			warn(`This channel has no ${label}.`);
			clips = !clips;
			continue;
		}

		if (options.list) {
			if (options.json) {
				// Same shape as a single --json result, minus the stream URL, which
				// would mean fetching every playlist just to list them.
				process.stdout.write(`${JSON.stringify(listingToJson(items, provider), null, 2)}\n`);
				return null;
			}

			for (const [index, item] of items.entries()) {
				process.stdout.write(
					`${String(index + 1).padStart(2)}. ${item.title}\n    ${describeMedia(item)}\n    ${provider.webUrl(item)}\n`
				);
			}
			return null;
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
	const from = options.from == null ? null : parseTimecode(options.from);
	const to = options.to == null ? null : parseTimecode(options.to);

	if (options.from != null && from == null) throw new UserFacingError(`--from is not a valid timecode: ${options.from}`);
	if (options.to != null && to == null) throw new UserFacingError(`--to is not a valid timecode: ${options.to}`);
	if (from != null && to != null && to <= from) throw new UserFacingError('--to must be later than --from.');

	return { from, to };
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
function makeProgressReporter({ mode, totalSeconds, estimatedBytes, event = 'progress', label = null }) {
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

	return {
		onProgress: (stats) => {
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

			// Once underway, extrapolating from what has actually arrived beats the
			// playlist's advertised bitrate, which is a peak figure.
			const projected = stats.ratio > 0.02 && stats.bytes > 0 ? stats.bytes / stats.ratio : estimatedBytes;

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
	from,
	to,
	sliceSeconds,
	connections,
	faststart,
	reporter,
	progressMode,
	estimatedBytes,
	metadata,
	chapters,
}) {
	const { segments, totalSeconds, init } = await getSegments(playlistUrl);
	const { segments: wanted, leadingSeconds } = selectSegmentRange(segments, { from, to });
	const partPath = `${outputPath}.part`;

	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.on('SIGINT', onSigint);

	let fetched;
	try {
		fetched = await downloadSegments({
			segments: wanted,
			target: partPath,
			init,
			totalSeconds,
			concurrency: connections,
			onProgress: reporter.onProgress,
			signal: controller.signal,
		});
	} finally {
		process.off('SIGINT', onSigint);
	}

	reporter.done();

	if (fetched.interrupted) {
		return { interrupted: true, seconds: fetched.seconds, partial: partPath, completed: fetched.completed };
	}

	info(`Combining ${fetched.completed} parts…`);

	// Its own reporter, counting from zero: this pass reads the whole range again,
	// and on a 26 GB file it is minutes of apparently nothing happening. Reusing
	// the fetch reporter would make the bar jump backwards instead.
	const combining = makeProgressReporter({
		mode: progressMode,
		totalSeconds: sliceSeconds > 0 ? sliceSeconds : fetched.seconds || null,
		estimatedBytes,
		event: 'combining',
		label: 'Combining',
	});

	// Trimming happens here, against a local file, so it costs a seek rather than
	// a walk through the stream. Only the first segment needs it: the fetch
	// already stopped at the right place.
	const result = await download({
		url: partPath,
		output: outputPath,
		from: leadingSeconds > 0 ? leadingSeconds : null,
		to: sliceSeconds > 0 && (from != null || to != null) ? leadingSeconds + sliceSeconds : null,
		faststart,
		metadata,
		chapters,
		onProgress: combining.onProgress,
	});

	combining.done();

	// ffmpeg exits 0 on a short read, so what it wrote is measured against what
	// it was given. A second run truncating the pieces mid-remux has exactly this
	// shape, and its only symptom was a file half an hour shorter than the range
	// it claimed to hold — recorded as finished, with nothing in the output to
	// suggest otherwise. The lock makes that case rare; this makes it visible.
	const available = Math.max(0, fetched.seconds - leadingSeconds);
	const expected = (from != null || to != null) && sliceSeconds > 0 ? Math.min(sliceSeconds, available) : available;

	if (remuxFellShort(result.seconds, expected)) {
		// The pieces stay: they are a valid prefix, so the next run carries on from
		// where this one got to instead of fetching the range again.
		rmSync(outputPath, { force: true });
		throw new UserFacingError(
			`Combining produced ${formatDuration(result.seconds)} of video out of ${formatDuration(expected)} of segments.`,
			'The pieces are kept, so running the same command again finishes the job. If another copy of this download is running, stop that first.'
		);
	}

	await discardPartial(partPath);
	return { ...result, seconds: result.seconds || fetched.seconds };
}

/**
 * Fetch one range into one file, and report what came of it.
 *
 * Pulled out of run() so --split can call it once per part: everything from the
 * progress display to the empty-file check is identical whether a download is
 * one file or the ninth of eighteen.
 */
async function fetchRange({
	isStream,
	sourceUrl,
	outputPath,
	from,
	to,
	media,
	options,
	estimate,
	provider,
	part = null,
	parts = null,
	chapter = null,
}) {
	const metadata = fileMetadata({ ...media, webUrl: provider.webUrl(media), part, parts, chapter });
	const sliceSeconds = (to ?? media.durationSec ?? 0) - (from ?? 0);
	// Measured against the whole VOD; the file starts at `from`, so they move with
	// it, and a part keeps only the ones that fall inside it.
	const chapters = chaptersInRange(media.chapters, { from, to });

	const reporter = makeProgressReporter({
		mode: options.progress,
		totalSeconds: sliceSeconds > 0 ? sliceSeconds : null,
		estimatedBytes: estimate,
	});

	// A stream is a playlist of segments, and fetching them here rather than
	// leaving it to ffmpeg is what allows an interrupted download to be resumed
	// and a single failed piece to be retried.
	//
	// Keyed on the master playlist, not on having picked a variant: a Twitch clip
	// has variants too, but each one is a finished MP4 rather than a playlist, so
	// it goes straight to ffmpeg as before.
	const result = isStream
		? await downloadStream({
				playlistUrl: sourceUrl,
				outputPath,
				from,
				to,
				sliceSeconds,
				connections: options.connections,
				faststart: options.faststart,
				reporter,
				progressMode: options.progress,
				estimatedBytes: estimate,
				metadata,
				chapters,
			})
		: await download({
				url: sourceUrl,
				output: outputPath,
				durationSec: media.durationSec,
				from,
				to,
				faststart: options.faststart,
				metadata,
				chapters,
				onProgress: reporter.onProgress,
			});

	reporter.done();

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

	return { ...result, size };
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
 */
async function downloadInParts({ sourceUrl, outputDir, outputName, from, to, media, options, variant, provider }) {
	const byChapter = isChapterSplit(options.split);
	const bytesPerSecond = variant?.bandwidth ? variant.bandwidth / 8 : null;
	const splitSeconds = byChapter
		? null
		: parseSplit(options.split, {
				bytesPerSecond,
				freeBytes: freeSpaceBytes(outputDir),
			});

	const rangeFrom = from ?? 0;
	const rangeTo = to ?? media.durationSec;
	if (!rangeTo) {
		throw new UserFacingError(
			'--split needs to know how long the video is, and this one does not say.',
			'Give the range yourself with --from and --to.'
		);
	}

	const registryFile = registryPath(join(outputDir, outputName));
	const signature = registrySignature({
		provider: provider.key,
		id: media.id,
		quality: variant?.name,
		from: rangeFrom,
		to: rangeTo,
		mode: byChapter ? 'chapters' : null,
	});

	let registry = await loadRegistry(registryFile, signature);
	if (!registry) {
		registry = {
			version: 1,
			signature,
			quality: variant?.name ?? null,
			parts: (byChapter
				? planChapterParts({ chapters: media.chapters, from: rangeFrom, to: rangeTo })
				: planParts({ from: rangeFrom, to: rangeTo, splitSeconds })
			).map((part) => ({ ...part, done: false })),
		};
		await saveRegistry(registryFile, registry);
	}

	const total = registry.parts.length;
	const finished = registry.parts.filter((part) => part.done).length;

	// A finished run keeps its register, so running the same command again does
	// not quietly fetch the whole stream a second time — and a script driving the
	// tool can tell "finished" from "never started".
	if (registryComplete(registry)) {
		success(`All ${total} parts were already saved.`);
		info(`To download them again, delete ${registryFile} and run the same command.`);
		return 0;
	}

	const shape = byChapter ? ', one per chapter' : ` of about ${formatDuration(splitSeconds)}`;
	info(finished > 0 ? `${total} parts${shape}, ${finished} already done.` : `Splitting into ${total} parts${shape}.`);
	process.stderr.write('\n');

	for (const part of registry.parts) {
		if (part.done) continue;

		const estimate = estimateBytes(variant, part.to - part.from);
		const freeBytes = freeSpaceBytes(outputDir);

		// Checked before each part rather than once at the start: the disk fills
		// up as parts accumulate, and stopping cleanly here is the whole design.
		if (!hasRoomFor(estimate, freeBytes)) {
			warn(
				`Not enough space for part ${part.index} of ${total}: it needs about ${formatBytes(estimate * 2)} while it runs, and ${formatBytes(freeBytes)} is free.`
			);
			info('Move the finished parts somewhere else, then run the same command again.');
			info(`What is done is remembered in ${registryFile} — keep that file.`);
			return 75;
		}

		// The title comes from the register, so a resumed run names the remaining
		// parts exactly as the first run planned them.
		const name = partFilename(outputName, part.index, total, part.title);
		const partPath = join(outputDir, name);

		const game = part.title ? `   ${part.title}` : '';
		info(`${c.bold(`Part ${part.index}/${total}`)}   ${formatDuration(part.from)} → ${formatDuration(part.to)}${game}`);

		const result = await fetchRange({
			isStream: true,
			sourceUrl,
			outputPath: partPath,
			from: part.from,
			to: part.to,
			media,
			options,
			estimate,
			provider,
			part: part.index,
			parts: total,
			chapter: part.title ?? null,
		});

		if (result.interrupted) {
			warn(`Stopped during part ${part.index} of ${total}.`);
			info('Run the same command again — it continues from where it stopped.');
			return 130;
		}

		part.done = true;
		part.file = name;
		part.bytes = result.size;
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
	const { from, to } = parseTimeRange(options);

	const chosen = await resolveMedia(target, provider, options);

	if (chosen === null) return 0; // --list, or the picker was cancelled

	// A listing entry may not carry a stream URL: on some sites getting one means
	// a signed request per entry, which is too much work to draw a menu. Filling
	// it in here means only the item actually picked is paid for.
	const media = provider.resolvePlayable ? await provider.resolvePlayable(chosen) : chosen;

	// Clips are plain MP4s; VODs go through an HLS master playlist.
	// A VOD's qualities come from its playlist. A clip's, where the site offers
	// more than one, are handed over by the provider — there is no playlist to
	// read, but from here on they are the same thing and take the same path.
	const variants = media.masterUrl ? await getVariants(media.masterUrl) : (media.variants ?? []);

	if (options.qualities) {
		if (variants.length === 0) {
			// A clip on a site that serves exactly one file. Others hand over a
			// list, and those take the branch below like any VOD.
			process.stdout.write('This clip is served in one size only.\n');
		} else {
			const seconds = (parseTimecode(options.to) ?? media.durationSec ?? 0) - (parseTimecode(options.from) ?? 0);
			for (const choice of qualityChoices(variants, seconds)) process.stdout.write(`${choice.name}\n`);
		}
		return 0;
	}

	if (options.json) {
		const chosen = variants.length > 0 ? selectVariant(variants, options.quality ?? 'best') : null;
		process.stdout.write(
			`${JSON.stringify(
				mediaToJson(media, provider, {
					selectedQuality: chosen?.name ?? 'original',
					sourceUrl: chosen ? chosen.url : media.directUrl,
					availableQualities: variants.map((v) => v.name),
				}),
				null,
				2
			)}\n`
		);
		return 0;
	}

	if (media.durationSec && from != null && from >= media.durationSec) {
		throw new UserFacingError(
			`--from (${formatDuration(from)}) is past the end of the video (${formatDuration(media.durationSec)}).`
		);
	}

	// Planned once here only to fail early: a VOD with nothing to split by should
	// say so before the quality picker and the confirmation, not after them.
	if (isChapterSplit(options.split)) {
		planChapterParts({ chapters: media.chapters, from: from ?? 0, to: to ?? media.durationSec ?? null });
	}

	const outputDir = resolveOutputDir({
		dir: options.dir,
		envDir: process.env.ANY_DL_DIR,
		channel: media.channel,
		perChannel: options.channelDir,
	});
	mkdirSync(outputDir, { recursive: true });

	// Relative to outputDir, and possibly with folders in it when a template
	// asks for them. A template using {quality} cannot be expanded until the
	// quality is chosen, so the name waits for the picker in that case.
	const nameFor = (variant) =>
		outputName(media, {
			output: options.output,
			template: options.outputTemplate,
			provider: provider.key,
			quality: variant ? variant.name : 'original',
		});
	const nameWaitsForQuality = templateUses(options.outputTemplate, 'quality');
	let requestedName = nameWaitsForQuality ? null : nameFor(null);
	let outputPath = requestedName ? uniquePath(outputDir, requestedName) : null;

	process.stderr.write('\n');
	info(`${c.bold(media.title)}`);
	info(`${describeMedia(media)}`);
	for (const line of chapterLines(media.chapters)) info(line);
	if (from != null || to != null) {
		info(`Range:   ${formatDuration(from ?? 0)} → ${to != null ? formatDuration(to) : 'end'}`);
	}
	if (outputPath) info(`File:    ${outputPath}`);
	process.stderr.write('\n');

	// How much video is actually being fetched — what the size estimates describe.
	const sliceSeconds = (to ?? media.durationSec ?? 0) - (from ?? 0);
	const freeBytes = freeSpaceBytes(outputDir);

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
			return 130;
		}
		pickedFromList = true;
	}

	const sourceUrl = variant ? variant.url : media.directUrl;
	if (!sourceUrl) throw new UserFacingError('No downloadable stream URL found for this item.');

	// A stream is assembled from its pieces before being remuxed, so the pieces and
	// the finished MP4 briefly exist side by side. A clip is written straight out.
	const isStream = Boolean(media.masterUrl && variant);

	info(`Quality: ${c.bold(variant ? describeVariant(variant) : 'original (clip)')}`);
	if (nameWaitsForQuality) {
		requestedName = nameFor(variant);
		outputPath = uniquePath(outputDir, requestedName);
		info(`File:    ${outputPath}`);
	}

	// Catches the case the picker cannot: an explicit --quality, or a clip whose
	// size was never estimated.
	const estimate = estimateBytes(variant, sliceSeconds);
	// Peak usage, not the final size: for a stream that is roughly twice, because
	// the pieces are still on disk while ffmpeg writes the MP4 beside them. Warning
	// against the final size alone is how a download fills a disk two thirds in.
	const peakBytes = estimate == null ? null : isStream ? estimate * 2 : estimate;
	// Not asked when splitting: the whole stream is expected not to fit — that is
	// the reason for splitting — and each part is checked against the free space
	// of the moment, just before it starts.
	const tooBig = !options.split && peakBytes != null && freeBytes != null && peakBytes > freeBytes;

	if (tooBig) {
		warn(
			isStream
				? `This needs about ${formatBytes(peakBytes)} while it runs — ${formatBytes(estimate)} of pieces plus the MP4 built from them — but only ${formatBytes(freeBytes)} is free on ${outputDir}.`
				: `This needs about ${formatBytes(peakBytes)} but only ${formatBytes(freeBytes)} is free on ${outputDir}.`
		);

		if (options.yes || !isInteractive()) {
			throw new UserFacingError(
				'Not enough free disk space.',
				'Free some space, pick a lower quality with --quality, or shorten the range with --from/--to.'
			);
		}

		const proceed = await confirm({ message: 'Try anyway?', defaultValue: false });
		if (!proceed) {
			warn('Cancelled.');
			return 130;
		}
	} else if (!options.yes && !pickedFromList) {
		// Choosing from the list already was the confirmation.
		const proceed = await confirm({ message: 'Start download?', defaultValue: true });
		if (!proceed) {
			warn('Cancelled.');
			return 130;
		}
	}

	// One writer per download: the requested name, not the deduplicated path,
	// because two runs of the same command must land on the same lock.
	// A template may have put the file in folders of its own; they are made
	// here, once the download is certain to go ahead.
	const placed = placeOutput(outputDir, requestedName);
	mkdirSync(placed.dir, { recursive: true });
	const lock = await acquireLock(placed.path);
	try {
		if (options.split && isStream) {
			return await downloadInParts({
				sourceUrl,
				outputDir: placed.dir,
				outputName: placed.file,
				from,
				to,
				media,
				options,
				variant,
				provider,
			});
		}

		const result = await fetchRange({
			isStream,
			sourceUrl,
			outputPath,
			from,
			to,
			media,
			options,
			estimate,
			provider,
		});

		if (result.interrupted) {
			if (result.partial) {
				// Kept deliberately, and named so it is obvious it is not the finished
				// file. Running the same command again picks up from here.
				const partialSize = statSync(result.partial).size;
				warn(`Stopped after ${formatDuration(result.seconds)} (${formatBytes(partialSize)}).`);
				info('Run the same command again to resume from here.');
				return 130;
			}

			warn(`Stopped early. Partial file kept: ${outputPath} (${formatBytes(result.size)})`);
			return 130;
		}

		success(`Saved ${c.bold(outputPath)} (${formatBytes(result.size)})`);
		return 0;
	} finally {
		await lock.release();
	}
}
