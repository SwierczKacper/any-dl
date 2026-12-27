import { getBytes, getPage } from '../http.js';
import { fragmentedHeader } from '../join.js';
import { walkBoxes } from '../mp4tags.js';
import { plainTitle, UserFacingError } from '../util.js';

/**
 * Facebook videos and reels, read from the video's own page.
 *
 * A public video's page, fetched by a visitor who is not logged in, carries the
 * same data its player starts from: a few dozen `<script type="application/json">`
 * blocks, and somewhere among them the video, with two finished MP4 files
 * (`browser_native_hd_url`, `browser_native_sd_url`) that hold picture and sound
 * together. Those are what is downloaded, so there is nothing to join and no
 * playlist: a whole video is fetched in ranges (single-file.js), and ffmpeg
 * seeks in the file on the site for --from/--to/--split.
 *
 * Those are H.264 in nearly every case, typically 720p and 360p or less. Larger
 * sizes exist only as VP9 or AV1, which an MP4 can hold but fewer players show,
 * so they are looked up only when someone could want them (moreQualities) and
 * taken only when asked for by name. The page says what it thinks the visitor's
 * browser can play: asked with the bare user-agent below it lists nothing but
 * H.264, asked as Firefox it lists VP9 or AV1 instead. They come either as one
 * finished file or as picture and sound apart in a DASH manifest.
 *
 * Measured December 2026 with no account: uploaded videos and reels open, old
 * or new, short or hours long. Recorded live broadcasts mostly do not — the page
 * then holds nothing about the video at all, exactly as for a private or deleted
 * one, so the two cannot be told apart and are refused with one message. A
 * page's list of videos is not shown to a visitor who is not logged in either,
 * so there are no channel listings.
 *
 * The page is asked for with a bare "Mozilla/5.0" user-agent and a browser's
 * navigation headers. A full Chrome user-agent without those headers is
 * sometimes answered with 400, and one with them gains nothing.
 */

export const key = 'facebook';
export const label = 'Facebook';

/**
 * A bare name means nothing here, since there are no channel listings, so the
 * site picker does not offer Facebook for one.
 */
export const channels = false;

const PAGE_HEADERS = {
	'User-Agent': 'Mozilla/5.0',
	Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
	'Accept-Language': 'en-US,en;q=0.9',
	'Sec-Fetch-Dest': 'document',
	'Sec-Fetch-Mode': 'navigate',
	'Sec-Fetch-Site': 'none',
	'Sec-Fetch-User': '?1',
	'Upgrade-Insecure-Requests': '1',
};

// What gets the VP9 and AV1 sizes listed. The ordinary files are never taken
// from this page: for some older videos it names a VP9 one in place of H.264.
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0';

// Enough of an MP4's beginning to hold its `moov` box when the file is laid out
// for streaming, which Facebook's are: the track sizes and the codec are there.
const PROBE_BYTES = 64 * 1024;

// Facebook video ids are long numbers; page and user ids look the same, which is
// why only a number in a video position of a link is taken as a video.
const VIDEO_ID = /^\d{5,25}$/;

const NOT_SHOWN = 'Facebook does not show this video to a visitor who is not logged in.';
const NOT_SHOWN_HINT =
	'It may be private, removed, limited to some countries or ages, or a recorded live broadcast, which Facebook mostly keeps behind a login. This tool uses no account; if the link opens in a private browser window, please report it.';

const NO_LISTINGS = "Facebook does not show a page's videos to a visitor who is not logged in, so there is nothing to list.";
const NO_LISTINGS_HINT = 'Pass the link of a video or reel instead: facebook.com/<page>/videos/<id>, facebook.com/reel/<id> or a share link.';

export function matchUrl(url) {
	return /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i.test(url.hostname);
}

export function webUrl(media) {
	return `https://www.facebook.com/watch/?v=${media.id}`;
}

export function parseTarget(input) {
	const raw = String(input ?? '').trim();
	if (!raw) throw new UserFacingError('No link given.');

	if (/^https?:\/\//i.test(raw)) return parseUrl(raw);
	if (VIDEO_ID.test(raw)) return { type: 'video', id: raw };

	// Kept as a channel so the refusal can say why, rather than "not a link".
	return { type: 'channel', channel: raw.replace(/^@/, '') };
}

function parseUrl(rawUrl) {
	let url;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new UserFacingError(`Not a valid URL: ${rawUrl}`);
	}
	if (!matchUrl(url)) throw new UserFacingError(`Not a Facebook link: ${rawUrl}`);

	// A short or share link names nothing by itself; where it redirects to does.
	// It is carried as the id and opened by getVideo.
	if (/(^|\.)fb\.watch$/i.test(url.hostname)) return { type: 'video', id: url.href };

	const segments = url.pathname.split('/').filter(Boolean);
	const first = segments[0]?.toLowerCase();

	if (first === 'share') return { type: 'video', id: url.href };

	// The embed player: the video's own link is in its query.
	if (first === 'plugins') {
		const href = url.searchParams.get('href');
		if (href) return parseUrl(href);
	}

	// watch/?v=, watch/live/?v=, video.php?v=, and the m. site's equivalents.
	const v = url.searchParams.get('v') ?? url.searchParams.get('video_id');
	if (v && VIDEO_ID.test(v)) return { type: 'video', id: v };

	// /reel/<id>, /reels/<id>, /<page>/videos/<id>, /<page>/videos/<slug>/<id>,
	// /videos/<id>, /watch/<id>: the id is the first number after the marker.
	const marker = segments.findIndex((segment) => /^(reels?|videos?|watch)$/i.test(segment));
	if (marker !== -1) {
		const id = segments.slice(marker + 1).find((segment) => VIDEO_ID.test(segment));
		if (id) return { type: 'video', id };
	}

	if (first === 'story.php' || first === 'permalink.php' || segments.includes('posts')) {
		throw new UserFacingError(
			'That is a link to a post, not to a video.',
			"Open the video itself and copy its link (it has /videos/, /reel/ or watch?v= in it), or use the post's Share > Copy link."
		);
	}

	// facebook.com/<page>, and its tabs.
	if (segments.length >= 1 && segments.length <= 2 && !/\.php$/i.test(segments[0])) {
		return { type: 'channel', channel: segments[0] };
	}

	throw new UserFacingError(`Could not tell what this link points at: ${rawUrl}`);
}

// --- Reading a video's page ----------------------------------------------------

/** Every `<script type="application/json">` block that parses, as objects. */
export function pageJsonBlocks(html) {
	// Found with indexOf rather than /<script …>([\s\S]*?)<\/script>/g, which
	// from every opening tag without a closing one read to the end of the page:
	// quadratic, and the page is the site's to shape.
	const text = String(html);
	const blocks = [];
	let from = 0;
	for (;;) {
		const start = text.indexOf('<script type="application/json"', from);
		if (start === -1) break;
		const open = text.indexOf('>', start);
		if (open === -1) break;
		const close = text.indexOf('</script>', open);
		if (close === -1) break;
		try {
			blocks.push(JSON.parse(text.slice(open + 1, close)));
		} catch {
			// One malformed block is no reason to give up on the rest.
		}
		from = close + '</script>'.length;
	}
	return blocks;
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What the page says about one video, gathered from wherever it says it.
 *
 * The page describes the video in several places — the post, the player, the
 * reel viewer — each with some of the fields, and describes related videos in
 * exactly the same shapes. So everything is keyed on the id: objects whose `id`
 * is this video's are merged, first value wins; the owner's name is looked up
 * by the owner's id; the time and the view count come from objects tied to the
 * video by id. Exported so it can be tested against recorded pages.
 */
export function videoFromPage(html, id) {
	const blocks = pageJsonBlocks(html);
	const video = {};
	const byId = new Map();
	let viewCount = null;
	let storyTime = null;

	const visit = (node) => {
		if (Array.isArray(node)) {
			let contains = false;
			for (const item of node) contains = visit(item) || contains;
			return contains;
		}
		if (!isObject(node)) return false;

		let contains = node.id === id || node.videoId === id || node.video_id === id;
		if (node.id === id) {
			for (const [field, value] of Object.entries(node)) {
				if (video[field] == null && value != null) video[field] = value;
			}
		}
		if (typeof node.id === 'string' && typeof node.name === 'string' && !byId.has(node.id)) byId.set(node.id, node.name);
		if (node.associated_video?.id === id && Number.isFinite(node.video_view_count) && viewCount == null) {
			viewCount = node.video_view_count;
		}

		for (const value of Object.values(node)) {
			if (value !== null && typeof value === 'object') contains = visit(value) || contains;
		}

		// The innermost story around the video, not the related ones beside it.
		if (contains && storyTime == null && Number.isFinite(node.creation_time)) storyTime = node.creation_time;
		return contains;
	};
	for (const block of blocks) visit(block);

	if (Object.keys(video).length === 0) return null;

	const owner = isObject(video.owner) ? video.owner : {};
	const ownerName = owner.name ?? owner.owner_as_page?.name ?? byId.get(owner.id) ?? null;

	const seconds = Number(video.length_in_second) || (Number(video.playable_duration_in_ms) || 0) / 1000 || null;
	const time = Number(video.publish_time) || Number(video.creation_time) || storyTime || null;

	return {
		id,
		title: video.title?.text ?? null,
		ownerName,
		startTime: time ? new Date(time * 1000).toISOString() : null,
		durationSec: seconds ? Math.round(seconds) : null,
		views: viewCount ?? (Number(video.play_count) || null),
		width: Number(video.width) || null,
		height: Number(video.height) || null,
		manifest: typeof video.dash_manifest_xml_string === 'string' ? video.dash_manifest_xml_string : null,
		silent: video.audio_availability === 'UNAVAILABLE',
		spherical: video.is_spherical === true,
		isLive: video.is_live_streaming === true || video.broadcast_status === 'LIVE',
		sources: [
			video.browser_native_hd_url ?? video.playable_url_quality_hd ?? video.hd_src ?? null,
			video.browser_native_sd_url ?? video.playable_url ?? video.sd_src ?? null,
		].filter(Boolean),
	};
}

/** A `<meta property|name="…" content="…">` value, entities decoded. */
export function metaContent(html, name) {
	const pattern = new RegExp(`<meta (?:property|name)="${name.replace(/[.:]/g, '\\$&')}" content="([^"]*)"`);
	const match = String(html).match(pattern);
	return match ? decodeEntities(match[1]) : null;
}

// A reference past the last code point is what browsers show as U+FFFD; passed
// to fromCodePoint as it is, it threw and ended the run with a stack trace.
function codePoint(value) {
	return Number.isInteger(value) && value <= 0x10ffff ? String.fromCodePoint(value) : '\uFFFD';
}

function decodeEntities(text) {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => codePoint(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec) => codePoint(Number(dec)))
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');
}

/**
 * A title for a video that has none of its own, which is most of them: a
 * Facebook video is a post, and the post's text is what people would call it.
 * Its first line, from the page's description; the og:title carries the same
 * text between "1M views · 18K reactions |" and "| <page>", neither of which
 * is part of a name.
 */
/**
 * The og:title without its "1M views · 18K reactions |" head and "| <page>"
 * tail. Done by finding the bars rather than with one regex per end: the page
 * sets this text, and /\s*\|[^|]*$/ on a long run of spaces, or the head
 * pattern on a long text with no bar, is quadratic in its length.
 */
function ogTitleText(text) {
	if (text == null) return text;
	let clean = text;
	const firstBar = clean.indexOf('|');
	if (firstBar !== -1 && /\b(views?|reactions?|shares?|comments?)\b/i.test(clean.slice(0, firstBar))) {
		clean = clean.slice(firstBar + 1).trimStart();
	}
	const lastBar = clean.lastIndexOf('|');
	return lastBar === -1 ? clean : clean.slice(0, lastBar).trimEnd();
}

export function titleFrom(found, html) {
	const candidates = [
		found?.title,
		metaContent(html, 'og:description'),
		metaContent(html, 'twitter:description'),
		ogTitleText(metaContent(html, 'og:title')),
	];
	for (const candidate of candidates) {
		const line = String(candidate ?? '')
			.split(/\r?\n/)
			.map(plainTitle)
			.find(Boolean);
		if (line && !/^facebook$/i.test(line)) return line;
	}
	return null;
}

// --- Sizes ---------------------------------------------------------------------

/**
 * The picture's size and codec, from the start of an MP4.
 *
 * Walks moov → trak → tkhd (the display size, 16.16 fixed point) and
 * mdia → minf → stbl → stsd (the codec's four-letter code). Only reads what the
 * buffer holds: a file whose moov comes after the media, or a truncated one,
 * just gives less. Exported so it can be tested on recorded headers.
 */
export function mp4VideoInfo(buffer) {
	const info = { width: null, height: null, codec: null };
	const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
	const walk = (start, end) =>
		walkBoxes(buffer, start, end, (type, bodyStart, bodyEnd) => {
			if (containers.has(type)) return walk(bodyStart, bodyEnd);
			if (type === 'tkhd' && bodyEnd - bodyStart >= 84) {
				const width = buffer.readUInt32BE(bodyEnd - 8) / 65536;
				const height = buffer.readUInt32BE(bodyEnd - 4) / 65536;
				if (width > 0 && height > 0 && width * height > (info.width ?? 0) * (info.height ?? 0)) {
					info.width = Math.round(width);
					info.height = Math.round(height);
				}
			}
			if (type === 'stsd' && bodyEnd - bodyStart >= 16) {
				const code = buffer.toString('latin1', bodyStart + 12, bodyStart + 16);
				if (/^(avc[13]|hvc1|hev1|vp09|av01)$/.test(code)) info.codec = code;
			}
		});
	try {
		walk(0, buffer.length);
	} catch {
		// A box that runs past the buffer: keep whatever was found before it.
	}
	return info;
}

const CODEC_NAMES = { avc1: 'h264', avc3: 'h264', hvc1: 'h265', hev1: 'h265', vp09: 'vp9', av01: 'av1' };

/** The width Facebook encoded into the address, as a fallback for a failed probe. */
function widthFromUrl(url) {
	try {
		const efg = new URL(url).searchParams.get('efg');
		const tag = JSON.parse(Buffer.from(efg, 'base64').toString('utf8')).vencode_tag ?? '';
		const width = Number(tag.match(/\.C3\.(\d+)\./)?.[1]);
		return width || null;
	} catch {
		return null;
	}
}

function bitrateFromUrl(url) {
	try {
		return Number(new URL(url).searchParams.get('bitrate')) || 0;
	} catch {
		return 0;
	}
}

/**
 * The quality list, in the shape the picker already understands.
 *
 * Named by the picture's shorter side, as the sites name them, so a vertical
 * 720x1280 reel is "720p". A file that is not H.264 says so in its name
 * ("480p-vp9"): it plays almost everywhere, but not in every player an MP4
 * usually does, and choosing it should be a decision. Tallest first, H.264
 * ahead of anything else at the same size. Exported for the tests.
 */
export function variantsFrom(sources, probes = [], aspect = null) {
	const variants = [];
	sources.forEach((url, index) => {
		const probe = probes[index] ?? {};
		let { width, height } = probe;
		if (!width || !height) {
			width = widthFromUrl(url);
			height = width && aspect ? Math.round(width / aspect) : null;
		}
		const short = width && height ? Math.min(width, height) : null;
		const codec = probe.codec ? CODEC_NAMES[probe.codec] ?? probe.codec : null;
		const base = short ? `${short}p` : index === 0 ? 'hd' : 'sd';
		const name = codec && codec !== 'h264' ? `${base}-${codec}` : base;
		if (variants.some((variant) => variant.name === name)) return;
		// `height` is what --quality 720 is matched against, so it holds the side
		// the name is made from. A vertical picture then has no honest width to
		// show beside it, and shows none rather than "720x720".
		const vertical = width && height && height > width;
		variants.push({
			name,
			width: vertical ? null : width ?? null,
			height: short,
			codec,
			frameRate: null,
			bandwidth: bitrateFromUrl(url),
			url,
		});
	});
	const rank = (variant) => (variant.codec && variant.codec !== 'h264' ? 1 : 0);
	return variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || rank(a) - rank(b));
}

/** The size of the picture, its codec, and for a fragmented file its length; the whole file's size as `bytes`. */
async function probe(url, signal = null) {
	let bytes = null;
	try {
		const head = await getBytes(url, PROBE_BYTES, {
			headers: { 'User-Agent': 'Mozilla/5.0' },
			timeout: 15_000,
			signal,
			onResponse: (response) => {
				bytes = Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]) || null;
			},
		});
		return { ...mp4VideoInfo(head), seconds: fragmentedHeader(head).seconds, bytes };
	} catch {
		return {};
	}
}

// --- Larger sizes --------------------------------------------------------------

/** The attributes and address of every `<Representation>` in a DASH manifest. */
function representations(xml) {
	return String(xml)
		.split('<Representation ')
		.slice(1)
		.map((text) => {
			const open = text.indexOf('>');
			const attributes = {};
			for (const [, name, value] of text.slice(0, Math.max(open, 0)).matchAll(/([A-Za-z]+)="([^"]*)"/g)) attributes[name] = value;
			const from = text.indexOf('<BaseURL>');
			const to = text.indexOf('</BaseURL>');
			return { ...attributes, url: from !== -1 && to > from ? decodeEntities(text.slice(from + '<BaseURL>'.length, to).trim()) : null };
		})
		.filter(({ url }) => url);
}

/**
 * The VP9 and AV1 sizes in a manifest that are taller than `above`, tallest
 * first, each with the sound that goes with it.
 *
 * Named by the real size of the picture. Facebook's own labels are not that: an
 * AV1 reel lists five "360p" to "720p" that are all 720x1280 at different
 * bitrates. Of those only the best is kept. H.264 is left out: the only taller
 * ones seen were the projections of a 360-degree video.
 *
 * A manifest with no sound is believed only when the page says that the video has
 * none (`silent`); otherwise there is nothing to offer that would not come out
 * mute. Exported for the tests.
 */
export function largerFromManifest(xml, { above = 0, silent = false } = {}) {
	const listed = representations(xml);
	const bitrate = ({ bandwidth }) => Number(bandwidth) || 0;
	const byBitrate = (a, b) => bitrate(b) - bitrate(a);
	// mp4a.40.42 is xHE-AAC, which hardly anything outside a phone plays.
	const sounds = listed.filter(({ codecs }) => /^mp4a\.40\./.test(codecs ?? '')).sort(byBitrate);
	const sound = sounds.find(({ codecs }) => codecs !== 'mp4a.40.42') ?? sounds[0] ?? null;
	if (!sound && !silent) return [];

	const variants = [];
	for (const picture of listed.sort(byBitrate)) {
		const code = /^(vp09|vp9|av01)/.exec(picture.codecs ?? '')?.[1];
		const width = Number(picture.width);
		const height = Number(picture.height);
		const short = Math.min(width, height);
		if (!code || !(short > above)) continue;
		const codec = code === 'av01' ? 'av1' : 'vp9';
		const name = `${short}p-${codec}`;
		if (variants.some((variant) => variant.name === name)) continue;
		variants.push({
			name,
			width: height > width ? null : width,
			height: short,
			codec,
			frameRate: null,
			bandwidth: bitrate(picture) + (sound ? bitrate(sound) : 0),
			url: picture.url,
			optIn: true,
			sound: sound ? { url: sound.url } : null,
		});
	}
	return variants.sort((a, b) => b.height - a.height);
}

const pathOf = (url) => {
	try {
		return new URL(url).pathname;
	} catch {
		return url;
	}
};

/**
 * The sizes above the ordinary ones, all of them `optIn`: VP9 or AV1, taken only
 * when asked for by name. A second request for the page, so it is left to the
 * caller to ask only when the answer can matter.
 *
 * Facebook serves some as a finished file with sound and some as two; of the
 * same size the finished one is preferred, as it needs no joining.
 */
export async function moreQualities(media, { signal = null } = {}) {
	const page = await getPage(webUrl(media), { headers: { ...PAGE_HEADERS, 'User-Agent': BROWSER_USER_AGENT }, signal });
	const found = videoFromPage(page.text, media.id);
	// The page showed the video a moment ago, so this is a page to log in or the
	// like, not a video without larger sizes.
	if (!found) throw new UserFacingError('the page came without the video this time.');
	// A 360-degree video is served as projections that only its own player unfolds.
	if (found.spherical || !(media.durationSec > 0)) return [];

	const above = Math.max(0, ...(media.variants ?? []).map(({ height }) => height ?? 0));
	const known = new Set((media.variants ?? []).map(({ url }) => pathOf(url)));
	const files = found.sources.filter((url) => !known.has(pathOf(url)));
	const whole = variantsFrom(files, await Promise.all(files.map((url) => probe(url, signal))))
		.filter(({ codec, height }) => (codec === 'vp9' || codec === 'av1') && height > above)
		.map((variant) => ({ ...variant, optIn: true }));

	const apart = largerFromManifest(found.manifest ?? '', { above, silent: found.silent }).filter(({ name }) => !whole.some((variant) => variant.name === name));
	if (apart.length > 0) {
		// The manifest gives the VP9 sizes their peak bitrate, more than twice the
		// average. The size of the files is what the space check needs.
		const sound = apart[0].sound ? await probe(apart[0].sound.url, signal) : null;
		const pictures = await Promise.all(apart.map(({ url }) => probe(url, signal)));
		apart.forEach((variant, i) => {
			const { bytes, seconds } = pictures[i];
			if (bytes && (!sound || sound.bytes)) variant.bandwidth = Math.round(((bytes + (sound?.bytes ?? 0)) * 8) / media.durationSec);
			variant.seconds = seconds ?? null;
			if (sound) variant.sound = { ...variant.sound, seconds: sound.seconds ?? null };
		});
	}
	return [...whole, ...apart].sort((a, b) => b.height - a.height);
}

// --- The provider interface ----------------------------------------------------

/** Where a link ended up, as a video id, or null when it did not end on one. */
function idFromLanding(landedUrl) {
	let url;
	try {
		url = new URL(landedUrl);
	} catch {
		return null;
	}
	// Sent to the login page, the address it wanted is still in `next`.
	const next = url.searchParams.get('next');
	if (/\/login/.test(url.pathname) && next) return idFromLanding(next);
	try {
		const target = parseUrl(url.href);
		return target.type === 'video' && VIDEO_ID.test(target.id) ? target.id : null;
	} catch {
		return null;
	}
}

/**
 * The item built from a fetched page, or a refusal. Split from getVideo so the
 * whole decision can be tested on recorded pages without the network.
 */
export function mediaFromPage(html, id) {
	const found = videoFromPage(html, id);
	if (!found) throw new UserFacingError(NOT_SHOWN, NOT_SHOWN_HINT);
	if (found.isLive) {
		throw new UserFacingError(
			'This Facebook video is a live broadcast still under way.',
			'Recording Facebook live streams is not supported; once it has ended, its recording may be downloadable.'
		);
	}
	if (found.sources.length === 0) throw new UserFacingError(NOT_SHOWN, NOT_SHOWN_HINT);

	return {
		kind: 'vod',
		id,
		title: titleFrom(found, html) || `Facebook video ${id}`,
		channel: found.ownerName || 'facebook',
		startTime: found.startTime,
		durationSec: found.durationSec,
		views: found.views ?? 0,
		category: null,
		masterUrl: null,
		directUrl: found.sources[0],
		variants: null,
		sources: found.sources,
		aspect: found.width && found.height ? found.width / found.height : null,
	};
}

/**
 * One video, by id or by a share link. A share link (fb.watch, /share/v/,
 * /share/r/) is opened and its id read off where it lands; when that is the
 * video's page, as it is for a reel, the page it landed on is used as is.
 */
export async function getVideo(idOrLink) {
	let id = String(idOrLink);
	let page;

	if (!VIDEO_ID.test(id)) {
		page = await getPage(id, { headers: PAGE_HEADERS });
		const landed = idFromLanding(page.url);
		if (!landed) {
			throw new UserFacingError(
				'Facebook would not say which video this share link points at without logging in.',
				'Open it in a browser and copy the address of the video itself (it has /videos/, /reel/ or watch?v= in it).'
			);
		}
		id = landed;
		if (/\/login/.test(new URL(page.url).pathname)) page = null;
	}

	if (!page) page = await getPage(webUrl({ id }), { headers: PAGE_HEADERS });
	if (/\/login/.test(new URL(page.url).pathname)) throw new UserFacingError(NOT_SHOWN, NOT_SHOWN_HINT);

	const media = mediaFromPage(page.text, id);
	const probes = await Promise.all(media.sources.map((url) => probe(url)));
	const variants = variantsFrom(media.sources, probes, media.aspect);
	const { sources, aspect, ...rest } = media;
	return { ...rest, directUrl: variants[0]?.url ?? rest.directUrl, variants };
}

/** Facebook has no clips of its own; a reel is a video. */
export async function getClip(id) {
	return getVideo(id);
}

export async function getChannelVods() {
	throw new UserFacingError(NO_LISTINGS, NO_LISTINGS_HINT);
}

export async function getChannelClips() {
	throw new UserFacingError(NO_LISTINGS, NO_LISTINGS_HINT);
}

/** An item from getVideo is complete; anything else is fetched again. */
export async function resolvePlayable(media) {
	if (media.variants?.length || media.directUrl) return media;
	return getVideo(media.id);
}
