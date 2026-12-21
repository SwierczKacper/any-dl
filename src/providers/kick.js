import { fetchJson } from '../browser.js';
import { getJson, getText, postJson } from '../http.js';
import { isUuid, UserFacingError, uuidV7Timestamp } from '../util.js';

const API_BASE = 'https://kick.com/api';

/** Identifies this provider in `--json` output and in error messages. */
export const key = 'kick';
export const label = 'Kick';

/**
 * Whether a link belongs to this provider. Only URLs are decided here: a bare
 * channel name looks the same on every site, so there is nothing for a provider
 * to recognise and the registry asks the user instead.
 */
export function matchUrl(url) {
	return /(^|\.)kick\.com$/i.test(url.hostname);
}

/** The page a human would open for this item — the listing prints it. */
export function webUrl(media) {
	if (media.kind === 'clip') return `https://kick.com/${media.channel}?clip=${media.id}`;
	return `https://kick.com/${media.channel}/videos/${media.id}`;
}

/**
 * Work out what the user gave us: a VOD link, a clip link, a bare UUID,
 * or just a channel name.
 */
export function parseTarget(input) {
	const raw = String(input ?? '').trim();
	if (!raw) throw new UserFacingError('No channel or link given.');

	if (/^https?:\/\//i.test(raw)) return parseUrl(raw);
	if (isUuid(raw)) return { type: 'video', id: raw };
	if (/^clip_/i.test(raw)) return { type: 'clip', id: raw };

	const channel = raw.replace(/^@/, '');
	if (!/^[\w.-]+$/.test(channel)) {
		throw new UserFacingError(`"${raw}" is neither a valid Kick link nor a channel name.`);
	}
	return { type: 'channel', channel };
}

function parseUrl(rawUrl) {
	let url;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new UserFacingError(`Not a valid URL: ${rawUrl}`);
	}

	if (!/(^|\.)kick\.com$/i.test(url.hostname)) {
		throw new UserFacingError(`Not a kick.com link: ${rawUrl}`);
	}

	// https://kick.com/<channel>?clip=clip_XXXX
	const clipQuery = url.searchParams.get('clip');
	if (clipQuery) return { type: 'clip', id: clipQuery };

	const segments = url.pathname.split('/').filter(Boolean);

	// https://kick.com/video/<uuid>  |  https://kick.com/<channel>/videos/<uuid>
	const videoIndex = segments.findIndex((segment) => segment === 'video' || segment === 'videos');
	if (videoIndex !== -1 && segments[videoIndex + 1]) {
		return {
			type: 'video',
			id: segments[videoIndex + 1],
			channel: videoIndex > 0 ? segments[0] : undefined,
		};
	}

	// https://kick.com/<channel>/clips/<clip_id>
	const clipIndex = segments.findIndex((segment) => segment === 'clips' || segment === 'clip');
	if (clipIndex !== -1 && segments[clipIndex + 1]) {
		return { type: 'clip', id: segments[clipIndex + 1], channel: segments[0] };
	}

	if (segments.length === 1) return { type: 'channel', channel: segments[0] };

	throw new UserFacingError(`Could not tell what this link points at: ${rawUrl}`);
}

/**
 * Kick's web API. Unlike `kick.com/api`, it answers an ordinary request — no
 * browser needed — provided it carries the header the site's own front end
 * sends.
 */
const WEB_API = 'https://web.kick.com/api/v1';
// The user-agent is deliberately not a browser's. Cloudflare in front of this
// host checks that a client claiming to be Chrome also negotiates TLS like
// Chrome, and Node's does not — a Chrome user-agent from Node gets a 403, while
// an honest generic one is let through.
const WEB_HEADERS = { 'x-app-platform': 'web', 'User-Agent': 'Mozilla/5.0' };

/**
 * The body the Kick player posts to ask for a VOD's playback URLs. Every field
 * here is one the endpoint insists on: drop one and it answers 400. The values
 * describe a player with no ad SDKs, which is what we are.
 */
export function playbackRequestBody(id, channel) {
	return {
		video_player: {
			player: {
				player_name: 'web',
				player_version: 'web',
				player_software: 'IVS Player',
				player_software_version: '1.56.2',
			},
			mux_sdk: { sdk_available: false },
			pal_sdk: { sdk_available: false, nonce: '' },
			datazoom_sdk: { sdk_available: false, datazoom_sdk_version: '', om_sdk_version: '' },
			google_ads_sdk: { sdk_available: false },
			ima_sdk: { sdk_available: false },
		},
		video_session: {
			page_type: 'video',
			player_remote_played: false,
			enable_sampling: false,
			url_path: channel ? `${channel}/videos/${id}` : `videos/${id}`,
			autoplay_behaviour: 'click',
			play_muted: false,
			viewer_connection_type: '',
		},
		user_session: {
			session_id: '',
			player_device_id: 'unknown',
			browser_lang: 'en',
			non_personalised_ads: true,
			gdpr: 0,
		},
	};
}

/**
 * The plain IVS master playlist behind a playback answer, when the answer says
 * where it is.
 *
 * The answer's `vod` URL goes through an ad-insertion proxy whose playlists
 * expire with the session. Its `thumbnail` URL, though, points into the same
 * IVS recording as the old `source` field did — `…/media/thumbnails/…` sits
 * next to `…/media/hls/master.m3u8` — and that playlist is the untouched
 * recording, served to anyone. Some VODs come back with no thumbnail at all;
 * for those this returns null and `ivsMasterFromProxy` reads the proxy instead.
 */
export function masterUrlFromPlayback(playback) {
	const urls = playback?.playback_url ?? {};
	const match = /^(https:\/\/[^?#]+\/media\/)thumbnails\//.exec(urls.thumbnail ?? '');
	return match ? `${match[1]}hls/master.m3u8` : null;
}

/** `…/media/hls/<quality>/<n>.ts` → `…/media/hls/master.m3u8`, or null. */
export function ivsMasterFromSegment(segmentUrl) {
	const match = /^(https:\/\/[^?#]+\/media\/hls\/)[^/?#]+\/[^/?#]+\.ts(?:[?#]|$)/.exec(segmentUrl ?? '');
	return match ? `${match[1]}master.m3u8` : null;
}

/** The first media URI in a playlist, resolved against where it came from. */
function firstUri(playlist, base) {
	const line = playlist.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
	return line ? new URL(line, base).href : null;
}

/**
 * Find the IVS recording by reading the proxy's own playlists: its segment URLs
 * point straight into it. Costs two small requests, and only for VODs whose
 * playback answer carries no thumbnail. If the shape ever changes, the proxy
 * URL itself is still playable — just with whatever the proxy inserts.
 */
async function ivsMasterFromProxy(vodUrl) {
	if (!vodUrl) return null;
	try {
		// web.kick.com refuses a Chrome user-agent from a client whose TLS does not
		// look like Chrome, which Node's does not.
		const options = { headers: { 'User-Agent': WEB_HEADERS['User-Agent'] } };
		const variant = firstUri(await getText(vodUrl, options), vodUrl);
		if (!variant) return vodUrl;
		const segment = firstUri(await getText(variant, options), variant);
		return ivsMasterFromSegment(segment) ?? vodUrl;
	} catch {
		return vodUrl;
	}
}

async function playableMaster(playback) {
	return masterUrlFromPlayback(playback) ?? (await ivsMasterFromProxy(playback?.playback_url?.vod));
}

async function requestPlayback(id, channel) {
	try {
		return await postJson(`${WEB_API}/stream/${encodeURIComponent(id)}/playback`, playbackRequestBody(id, channel), {
			headers: { ...WEB_HEADERS, 'Content-Type': 'application/json' },
		});
	} catch (err) {
		if (err.status === 400 || err.status === 404) {
			throw new UserFacingError(
				`VOD ${id} was not found on Kick.`,
				'It may be private or deleted, or it expired — Kick keeps VODs for about 30 days.'
			);
		}
		throw err;
	}
}

/** Shape a web API listing entry into the provider's common object. */
export function normalizeVod(entry, channelName) {
	return {
		kind: 'vod',
		id: entry.id,
		title: entry.title?.trim() || 'Untitled stream',
		channel: entry.channel?.slug || channelName || 'kick',
		startTime: entry.start_time || null,
		durationSec: Number(entry.duration) > 0 ? Number(entry.duration) : null,
		views: Number(entry.viewer_count) || 0,
		category: entry.category?.name || null,
		masterUrl: null,
	};
}

/** Kick's numeric channel id, which the web API wants in place of the slug. */
async function channelId(channel) {
	const data = await fetchJson(`${API_BASE}/v2/channels/${encodeURIComponent(channel)}`);
	if (!data?.id) throw new UserFacingError(`Channel "${channel}" not found on Kick.`);
	return data.id;
}

async function listVods(id) {
	const data = await getJson(`${WEB_API}/channels/${id}/videos`, { headers: WEB_HEADERS });
	return Array.isArray(data?.data) ? data.data : [];
}

export async function getVideo(id, { channel } = {}) {
	const playback = await requestPlayback(id, channel);
	const masterUrl = await playableMaster(playback);
	if (!masterUrl) throw new UserFacingError(`VOD ${id} has no playable source.`);

	const session = playback.video_session ?? {};
	const slug = channel || session.video_series;

	// The playback answer has the title and length but not the start time or the
	// view count; the channel listing has both, so use it when it can be had.
	let listed;
	if (session.creator_id) {
		listed = (await listVods(session.creator_id).catch(() => [])).find((entry) => entry.id === id);
	}
	if (listed) return { ...normalizeVod(listed, slug), masterUrl };

	// A Kick VOD id is a UUIDv7 whose timestamp is the stream's start time.
	const startedAt = uuidV7Timestamp(id);
	return {
		kind: 'vod',
		id,
		title: session.video_title?.trim() || 'Untitled stream',
		channel: slug || 'kick',
		startTime: startedAt ? startedAt.toISOString() : null,
		durationSec: Number(session.video_duration) > 0 ? Number(session.video_duration) : null,
		views: 0,
		category: null,
		masterUrl,
	};
}

/** A listing carries no stream URL; only the item actually chosen pays for one. */
export async function resolvePlayable(media) {
	if (media.masterUrl) return media;
	const masterUrl = await playableMaster(await requestPlayback(media.id, media.channel));
	if (!masterUrl) throw new UserFacingError(`VOD ${media.id} has no playable source.`);
	return { ...media, masterUrl };
}

export async function getChannelVods(channel, { limit = 20 } = {}) {
	const entries = await listVods(await channelId(channel));
	return entries
		.filter((entry) => entry.id && !entry.is_live)
		.slice(0, limit)
		.map((entry) => normalizeVod(entry, channel));
}

export async function getChannelClips(channel, { limit = 20 } = {}) {
	const data = await fetchJson(
		`${API_BASE}/v2/channels/${encodeURIComponent(channel)}/clips?cursor=0&sort=date&time=all`
	);

	const clips = data?.clips ?? data;
	if (!Array.isArray(clips)) {
		throw new UserFacingError(`Channel "${channel}" not found, or it has no clips.`);
	}

	return clips.slice(0, limit).map((clip) => normalizeClip(clip, channel));
}

function normalizeClip(clip, channelName) {
	return {
		kind: 'clip',
		id: clip.id,
		title: clip.title?.trim() || 'Untitled clip',
		channel: channelName || clip.channel?.slug || 'kick',
		startTime: clip.created_at || null,
		durationSec: Number(clip.duration) || null,
		views: Number(clip.views) || 0,
		category: clip.category?.name || null,
		// Clips are served as a plain MP4 — no HLS master involved.
		directUrl: clip.clip_url || clip.video_url || null,
		masterUrl: null,
	};
}

export async function getClip(id) {
	const data = await fetchJson(`${API_BASE}/v2/clips/${encodeURIComponent(id)}`);
	const clip = data?.clip ?? data;

	if (!clip || (!clip.clip_url && !clip.video_url)) {
		throw new UserFacingError(`Clip ${id} has no downloadable video.`);
	}

	return normalizeClip(clip, clip.channel?.slug);
}
