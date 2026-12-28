import { getText } from './http.js';
import { UserFacingError } from './util.js';

/**
 * Split on the commas that are not inside quotes, in one pass. The regex this
 * replaces looked ahead to the end of the line from every comma, which made a
 * line of 40,000 commas take four seconds — and the playlist is the CDN's.
 */
function splitOutsideQuotes(line) {
	const pieces = [];
	let quoted = false;
	let start = 0;
	for (let i = 0; i < line.length; i += 1) {
		if (line[i] === '"') quoted = !quoted;
		else if (line[i] === ',' && !quoted) {
			pieces.push(line.slice(start, i));
			start = i + 1;
		}
	}
	pieces.push(line.slice(start));
	return pieces;
}

export function parseAttributes(line) {
	const attributes = {};
	for (const pair of splitOutsideQuotes(line)) {
		const eq = pair.indexOf('=');
		if (eq === -1) continue;
		attributes[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim().replace(/^"|"$/g, '');
	}
	return attributes;
}

/**
 * Turn a master playlist into a list of quality variants, best first.
 */
export function parseMasterPlaylist(text, masterUrl) {
	const lines = text.split(/\r?\n/);
	const variants = [];

	for (let i = 0; i < lines.length; i += 1) {
		if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;

		const uri = lines.slice(i + 1).find((line) => line.trim() && !line.startsWith('#'));
		if (!uri) continue;

		const attributes = parseAttributes(lines[i].slice('#EXT-X-STREAM-INF:'.length));
		const [width, height] = (attributes.RESOLUTION ?? '').split('x').map(Number);
		const frameRate = Math.round(Number(attributes['FRAME-RATE'])) || null;

		variants.push({
			// Named from the resolution rather than from VIDEO, which is a group id
			// and only looks like a quality on some sites. Twitch calls its source
			// rendition "chunked", so trusting that id would put "chunked" in the
			// picker and make --quality 1080p60 miss the very variant it names.
			name: height ? `${height}p${frameRate ?? ''}` : attributes.VIDEO || `variant-${variants.length + 1}`,
			width: width || null,
			height: height || null,
			frameRate,
			bandwidth: Number(attributes.BANDWIDTH) || 0,
			url: new URL(uri.trim(), masterUrl).href,
		});
	}

	if (variants.length === 0) {
		throw new UserFacingError('The master playlist contained no video variants.');
	}

	return variants.sort((a, b) => b.bandwidth - a.bandwidth || (b.height ?? 0) - (a.height ?? 0));
}

export async function getVariants(masterUrl, { signal } = {}) {
	const text = await getText(masterUrl, {
		signal,
		hint: 'The video may have been pruned, made private, or restricted to subscribers.',
	});
	return parseMasterPlaylist(text, masterUrl);
}

/** Words --quality accepts besides a variant name; the first of each is the documented one. */
export const BEST_WORDS = ['best', 'source', 'max'];
export const WORST_WORDS = ['worst', 'min'];

/**
 * The renditions both sites encode, best first. The real list always comes from
 * the playlist; this one exists only so shell completion has names to offer
 * without a request per Tab press. Kick skips 720p30, Twitch has all of them.
 */
export const TYPICAL_VARIANTS = ['1080p60', '720p60', '720p30', '480p30', '360p30', '160p30'];

/**
 * Resolve a --quality value against the available variants.
 * Accepts "best", "worst", an exact name ("1080p60"), or a height ("720", "720p").
 *
 * Some Kick channels also list the sound on its own ("audio_only"). It is the
 * smallest of all, but nobody asking for the worst quality or for a small
 * picture means none at all, so it is only ever taken by its name.
 *
 * The same goes for a variant marked `optIn` (Facebook's VP9 and AV1 sizes): it
 * plays in fewer places than an MP4 is expected to, so neither "best" nor a
 * height leads to it.
 */
export function selectVariant(variants, quality = 'best') {
	const wanted = String(quality).trim().toLowerCase();

	const ordinary = variants.filter((variant) => !variant.optIn);
	const offered = ordinary.length > 0 ? ordinary : variants;
	if (!wanted || BEST_WORDS.includes(wanted)) return offered[0];
	const withPicture = offered.filter((variant) => variant.height);
	const candidates = withPicture.length > 0 ? withPicture : offered;
	if (WORST_WORDS.includes(wanted)) return candidates[candidates.length - 1];

	const exact = variants.find((variant) => variant.name.toLowerCase() === wanted);
	if (exact) return exact;

	const heightMatch = wanted.match(/^(\d{3,4})p?/);
	if (heightMatch) {
		const height = Number(heightMatch[1]);
		const sameHeight = offered.filter((variant) => variant.height === height);
		if (sameHeight.length > 0) return sameHeight[0];

		// Fall back to the closest quality that does not exceed what was asked for.
		const belowOrEqual = candidates.find((variant) => (variant.height ?? 0) <= height);
		if (belowOrEqual) return belowOrEqual;
	}

	throw new UserFacingError(
		`Quality "${quality}" is not available.`,
		`Available: ${variants.map((variant) => variant.name).join(', ')}`
	);
}

/**
 * Whether --quality asks for more than `variants` have: a height above all of
 * them, or a name that is no height at all. Only then is it worth asking the site
 * for its opt-in variants, which are all larger than these.
 */
export function asksForMore(variants, quality) {
	const wanted = String(quality ?? 'best').trim().toLowerCase();
	if (!wanted || BEST_WORDS.includes(wanted) || WORST_WORDS.includes(wanted)) return false;
	if (variants.some((variant) => variant.name.toLowerCase() === wanted)) return false;
	const height = Number(wanted.match(/^(\d{3,4})p?/)?.[1]);
	return !(height <= Math.max(0, ...variants.map((variant) => variant.height ?? 0)));
}

/**
 * The opt-in variant someone asking for `quality` may have meant when they got
 * the smaller `chosen` instead: the tallest one not above the height they named.
 */
export function optInInstead(variants, quality, chosen) {
	const height = Number(String(quality ?? '').trim().match(/^(\d{3,4})p?/i)?.[1]);
	if (!height || !chosen || chosen.optIn) return null;
	const meant = variants.filter((variant) => variant.optIn && variant.height > (chosen.height ?? 0) && variant.height <= height);
	return meant.sort((a, b) => b.height - a.height)[0] ?? null;
}

/**
 * "1080p60 (1920x1080, 8.66 Mbps)" — dropping whichever parts are unknown.
 *
 * A clip's sizes arrive as a bare height with no width and no bitrate, and
 * "1080p (unknown, unknown bitrate)" says less than "1080p" does.
 */
export function describeVariant(variant) {
	const detail = [
		variant.width && variant.height ? `${variant.width}x${variant.height}` : null,
		variant.bandwidth ? `${(variant.bandwidth / 1_000_000).toFixed(2)} Mbps` : null,
	].filter(Boolean);

	return detail.length > 0 ? `${variant.name} (${detail.join(', ')})` : variant.name;
}

/**
 * Rough size of `seconds` of this variant, in bytes.
 *
 * BANDWIDTH in a master playlist is the variant's *peak* rate, so this comes out
 * a few per cent high — the safe direction for a number whose job is to warn
 * someone before they fill a disk. Null when there is nothing to go on.
 */
export function estimateBytes(variant, seconds) {
	if (!variant?.bandwidth || !Number.isFinite(seconds) || seconds <= 0) return null;
	return (variant.bandwidth * seconds) / 8;
}
