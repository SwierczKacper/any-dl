/**
 * End-to-end check against the real sites.
 *
 * Everything in test/ is offline, which means a change on a site's side — an API
 * move, a Cloudflare policy change, a new id scheme — would go unnoticed until a
 * user hit it. This exercises the whole path once per site: read the API,
 * resolve a VOD, parse its playlist (or take the files a site hands over), and
 * copy a few seconds with ffmpeg.
 *
 * Deliberately small: it takes ~12 seconds of the *lowest* quality (a few
 * hundred KB), from whichever channel answers first, and deletes it immediately.
 * Not wired into pull requests — see .github/workflows/live-smoke.yml.
 *
 * Every site is attempted even after one fails, because "Twitch is fine, Kick
 * is not" is the useful answer and stopping at the first failure hides it.
 *
 * Run locally with:  npm run smoke
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { download } from '../src/ffmpeg.js';
import { getVariants, selectVariant } from '../src/hls.js';
import * as facebook from '../src/providers/facebook.js';
import * as kick from '../src/providers/kick.js';
import * as twitch from '../src/providers/twitch.js';
import { formatBytes, formatDuration } from '../src/ui.js';

// VODs get pruned, so no fixed id can be relied on. These are simply large,
// long-running channels likely to have something recent; the first one that
// answers wins. Swap them freely — nothing depends on any particular channel.
const SITES = [
	// Kick's answers differ between channels: with adverts in front of a VOD, the
	// way to its recording was once broken while channels without them were fine.
	{ provider: kick, channels: ['xqc', 'trainwreckstv', 'adinross', 'roshtein', 'xmerghani'], everyVodOf: ['trainwreckstv', 'xqc', 'konvy'] },
	{ provider: twitch, channels: ['xqc', 'kaicenat', 'jynxzi', 'ibai', 'ewroon'] },
	// Facebook lists nothing to a visitor who is not logged in, so these are
	// videos rather than channels: long-standing uploads of large public pages.
	{ provider: facebook, videos: ['350516239033939', '612827576607505'] },
];

const SLICE_START = 60;
const SLICE_SECONDS = 12;
// Needs enough runway that the slice sits comfortably inside the stream.
const MINIMUM_VOD_SECONDS = 300;

function log(message) {
	process.stdout.write(`${message}\n`);
}

async function findUsableVideo({ provider, videos }) {
	for (const id of videos) {
		try {
			log(`· checking ${id}…`);
			const video = await provider.getVideo(id);
			if (video.variants?.length && (video.durationSec ?? 0) > SLICE_START + SLICE_SECONDS) return video;
			log(`  ${id}: no playable source, or too short`);
		} catch (error) {
			log(`  ${id} unavailable: ${error.message}`);
		}
	}
	return null;
}

async function findUsableVod({ provider, channels, videos }) {
	if (videos) return findUsableVideo({ provider, videos });
	for (const channel of channels) {
		try {
			log(`· checking ${channel}…`);
			const vods = await provider.getChannelVods(channel, { limit: 5 });
			const candidate = vods.find((vod) => (vod.durationSec ?? 0) > MINIMUM_VOD_SECONDS);
			if (!candidate) {
				log(`  no VOD long enough on ${channel}`);
				continue;
			}

			// A listing entry may carry no stream URL — that is the point of the
			// hook, and exercising it here is exactly what this check is for.
			const usable = provider.resolvePlayable ? await provider.resolvePlayable(candidate) : candidate;
			if (usable.masterUrl) return usable;

			log(`  ${channel}: no playable source`);
		} catch (error) {
			// One dead channel must not fail the run — that is what the list is for.
			log(`  ${channel} unavailable: ${error.message}`);
		}
	}
	return null;
}

/** The playlists of a few VODs on each of these channels, all of which have to open. */
async function checkEveryVod({ provider, everyVodOf = [] }) {
	const broken = [];
	let opened = 0;
	for (const channel of everyVodOf) {
		let vods;
		try {
			vods = await provider.getChannelVods(channel, { limit: 3 });
		} catch (error) {
			log(`  ${channel} unavailable: ${error.message}`);
			continue;
		}
		for (const vod of vods.filter(({ durationSec }) => durationSec > 0)) {
			try {
				await getVariants((await provider.resolvePlayable(vod)).masterUrl);
				opened += 1;
			} catch (error) {
				broken.push(`${channel}/${vod.id}: ${error.message}`);
			}
		}
	}
	if (broken.length > 0) throw new Error(`${broken.length} of ${broken.length + opened} VODs could not be opened: ${broken.join('; ')}`);
	if (opened > 0) log(`✓ ${opened} more VODs open`);
}

async function checkSite(site) {
	log(`\n── ${site.provider.label} ──`);

	const vod = await findUsableVod(site);
	if (!vod) {
		throw new Error(`None of these returned a usable VOD: ${(site.channels ?? site.videos).join(', ')}`);
	}

	log(`✓ API reachable — ${vod.channel}: "${vod.title}" (${formatDuration(vod.durationSec)})`);

	// A site that serves finished files hands its qualities over directly.
	const variants = vod.masterUrl ? await getVariants(vod.masterUrl) : vod.variants;
	log(`✓ playlist parsed — ${variants.length} qualities: ${variants.map((v) => v.name).join(', ')}`);

	await checkEveryVod(site);

	// Lowest quality on purpose: this is a liveness check, not a download.
	const variant = selectVariant(variants, 'worst');
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-smoke-'));
	const output = join(dir, 'smoke.mp4');

	try {
		const result = await download({
			url: variant.url,
			output,
			durationSec: vod.durationSec,
			from: SLICE_START,
			to: SLICE_START + SLICE_SECONDS,
		});

		if (result.seconds < SLICE_SECONDS * 0.5) {
			throw new Error(`ffmpeg wrote only ${result.seconds.toFixed(2)}s — expected about ${SLICE_SECONDS}s`);
		}

		log(`✓ downloaded ${result.seconds.toFixed(1)}s of ${variant.name} (${formatBytes(statSync(output).size)})`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

log('Live smoke test');

const failures = [];

for (const site of SITES) {
	try {
		await checkSite(site);
	} catch (error) {
		failures.push({ label: site.provider.label, error });
		log(`✗ ${site.provider.label}: ${error.message}`);
		if (error.hint) log(`  ${error.hint}`);
	}
}

if (failures.length > 0) {
	process.stderr.write(`\n✗ Live smoke test failed for: ${failures.map((f) => f.label).join(', ')}\n`);
	process.exitCode = 1;
} else {
	log('\nAll good — the full path still works on every site.');
}
