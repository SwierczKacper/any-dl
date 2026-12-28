import { clipPagingDone } from '../batch.js';
import { fetchJson, findChrome } from '../browser.js';
import { retryAfterMs, sleep } from '../downloader.js';
import { getVariants } from '../hls.js';
import { getJson, getText, mayPass, postJson, whyRefused } from '../http.js';
import { isUuid, parseTimestamp, plainTitle, UserFacingError, uuidV7Timestamp } from '../util.js';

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
	if (media.kind === 'live') return `https://kick.com/${media.channel}`;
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

	// https://kick.com/<channel>  |  one of its tabs
	if (segments.length === 1 || (segments.length === 2 && /^(?:videos|clips|about)$/i.test(segments[1]))) {
		return { type: 'channel', channel: segments[0] };
	}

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

/** The media URIs in a playlist, in order, each resolved against where it came from. */
function* uris(playlist, base) {
	for (const line of playlist.split('\n')) {
		const uri = line.trim();
		if (uri && !uri.startsWith('#')) yield new URL(uri, base).href;
	}
}

/**
 * Find the IVS recording by reading the proxy's own playlists: its segment URLs
 * point straight into it, except those of adverts, which often come first. Costs
 * two small requests, and only for VODs whose playback answer carries no
 * thumbnail — in late December 2026 that became all of them. If the shape ever
 * changes, the proxy URL itself is still playable — just with whatever the
 * proxy inserts.
 *
 * That is only for playlists that were read and lead nowhere else. One that could
 * not be read is asked for again, and then it is an error: going on with the
 * proxy would put its adverts in the file, and throw away what an earlier run had
 * fetched of the recording itself.
 */
async function ivsMasterFromProxy(vodUrl, { wait = sleep, signal = null } = {}) {
	if (!vodUrl) return null;
	// web.kick.com refuses a Chrome user-agent from a client whose TLS does not
	// look like Chrome, which Node's does not.
	const options = { headers: { 'User-Agent': WEB_HEADERS['User-Agent'] }, signal };
	const read = async (url) => {
		for (let attempt = 0; ; attempt += 1) {
			try {
				return await getText(url, options);
			} catch (err) {
				if (signal?.aborted || attempt >= PLAYLIST_WAITS_MS.length) throw err;
				await wait(PLAYLIST_WAITS_MS[attempt], signal);
				signal?.throwIfAborted();
			}
		}
	};
	const [variant] = uris(await read(vodUrl), vodUrl);
	if (!variant) return vodUrl;
	for (const segment of uris(await read(variant), variant)) {
		const master = ivsMasterFromSegment(segment);
		if (master) return master;
	}
	return vodUrl;
}

// How long to wait before asking for a playlist again.
const PLAYLIST_WAITS_MS = [1_000, 4_000];

async function playableMaster(playback, waiting) {
	return masterUrlFromPlayback(playback) ?? (await ivsMasterFromProxy(playback?.playback_url?.vod, waiting));
}

/**
 * A time as Kick gives it, in the one form `--json` promises. Kick writes the
 * same moment as `2026-08-07T17:28:32+00:00` or as `2026-08-07 17:28:32`, and the
 * second reads as local time to anyone who is not told it is UTC.
 */
function utcTime(value) {
	return parseTimestamp(value)?.toISOString().replace('.000Z', 'Z') ?? null;
}

// How a refused playback request is waited out, and how long that may take in
// all. Kick was seen refusing most of them with a 403 while several channels
// were being read at once, and serving the same VODs again minutes later.
const REFUSAL_WAITS_MS = [5_000, 20_000];
const REFUSAL_WAIT_LIMIT_MS = 60_000;
// Once one item has been through all of that, the ones after it only look
// whether it is over, until one is served. A refusal that lasts then costs every item of a long
// batch a couple of seconds, not half a minute.
const LATER_REFUSAL_WAITS_MS = [2_000];
const LATER_REFUSAL_WAIT_LIMIT_MS = 5_000;

/**
 * A way to make requests that waits and asks again when Kick answers 403 or
 * 429, and remembers for the ones after it when waiting did not help.
 *
 * A Retry-After longer than the planned wait is honoured, as long as all the
 * waiting for one request stays within the limit; asked for more than that, it
 * gives up at once, since asking earlier is known to be no use. `onWait` is
 * told of each wait, and `signal` ends one, throwing its reason.
 *
 * Made by a function so that each test gets a memory, and a clock, of its own.
 */
export function createRefusalRetry({ wait = sleep } = {}) {
	let lasting = false;

	return async function ask(request, { signal = null, onWait = null } = {}) {
		const [waits, limit] = lasting ? [LATER_REFUSAL_WAITS_MS, LATER_REFUSAL_WAIT_LIMIT_MS] : [REFUSAL_WAITS_MS, REFUSAL_WAIT_LIMIT_MS];
		let waited = 0;
		for (let attempt = 0; ; attempt += 1) {
			try {
				const answer = await request();
				// Served again, so whatever it was is over.
				lasting = false;
				return answer;
			} catch (err) {
				if (err.status !== 403 && err.status !== 429) throw err;
				const asked = retryAfterMs(err.retryAfter) ?? 0;
				const delay = Math.max(waits[attempt] ?? 0, asked);
				if (attempt >= waits.length || waited + delay > limit) {
					lasting = true;
					const refusal = new UserFacingError(
						`Kick keeps refusing the playback request (HTTP ${err.status}${asked > 0 ? `, asking to wait ${Math.ceil(asked / 1000)} s` : ''}).`,
						'It has done so for some minutes at a time and then stopped: wait a while and run the same command again. A VOD refused every time may not be open to everyone.'
					);
					refusal.status = err.status;
					refusal.retryAfter = err.retryAfter;
					throw refusal;
				}
				onWait?.(`Kick refused the playback request (HTTP ${err.status}); asking again in ${Math.ceil(delay / 1000)} s.`);
				await wait(delay, signal);
				signal?.throwIfAborted();
				waited += delay;
			}
		}
	};
}

// One for the whole run: every item of a batch shares what was learned.
const askForPlayback = createRefusalRetry();

async function requestPlayback(id, channel, { signal = null, onWait = null, ask = askForPlayback } = {}) {
	const request = () =>
		postJson(`${WEB_API}/stream/${encodeURIComponent(id)}/playback`, playbackRequestBody(id, channel), {
			headers: { ...WEB_HEADERS, 'Content-Type': 'application/json' },
			signal,
		});
	try {
		return await ask(request, { signal, onWait });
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

/**
 * A running broadcast's playlist claims to be finished, so only this tells that
 * there will be more of it. The playback answer has `dvr` for as long as it runs.
 */
const isRunning = (playback, entry = null) => entry?.is_live === true || Boolean(playback?.playback_url?.dvr);

/** Shape a web API listing entry into the provider's common object. */
export function normalizeVod(entry, channelName) {
	return {
		kind: 'vod',
		id: entry.id,
		title: plainTitle(entry.title) || 'Untitled stream',
		channel: entry.channel?.slug || channelName || 'kick',
		startTime: utcTime(entry.start_time),
		durationSec: Number(entry.duration) > 0 ? Number(entry.duration) : null,
		views: Number(entry.viewer_count) || 0,
		category: entry.category?.name || null,
		masterUrl: null,
	};
}

/** Kick's numeric channel id, which the web API wants in place of the slug. */
async function channelId(channel, { signal } = {}) {
	let data;
	try {
		data = await kickApi(`/v2/channels/${encodeURIComponent(channel)}`, { signal });
	} catch (err) {
		if (err.status !== 404) throw err;
	}
	if (!data?.id) {
		throw new UserFacingError(`Channel "${channel}" not found on Kick.`, 'Check the spelling — the channel name is what appears in the URL.');
	}
	return data.id;
}

async function listVods(id, { signal } = {}) {
	const data = await getJson(`${WEB_API}/channels/${id}/videos`, { headers: WEB_HEADERS, signal });
	return listingOf(data?.data, 'VODs');
}

/**
 * The list out of an answer, empty or not. Anything that is not a list means
 * Kick changed the answer, which must not pass for a channel with nothing on it:
 * `--list --json` reports that as a plain empty listing.
 */
function listingOf(list, what) {
	if (Array.isArray(list)) return list;
	throw new UserFacingError(
		`Kick answered, but not with a list of ${what}.`,
		'Kick may have changed its site. Check for a newer version of any-dl.'
	);
}

export async function getVideo(id, { channel, ...waiting } = {}) {
	const playback = await requestPlayback(id, channel, waiting);
	const masterUrl = await playableMaster(playback, waiting);
	if (!masterUrl) throw new UserFacingError(`VOD ${id} has no playable source.`);

	const session = playback.video_session ?? {};
	const slug = channel || session.video_series;

	// The playback answer has the title and length but not the start time or the
	// view count; the channel listing has both, so use it when it can be had.
	let listed;
	if (session.creator_id) {
		listed = (await listVods(session.creator_id).catch(() => [])).find((entry) => entry.id === id);
	}
	const running = isRunning(playback, listed) && { running: true };
	if (listed) return { ...normalizeVod(listed, slug), masterUrl, ...running };

	// A Kick VOD id is a UUIDv7 whose timestamp is the stream's start time.
	const startedAt = uuidV7Timestamp(id);
	return {
		kind: 'vod',
		id,
		title: plainTitle(session.video_title) || 'Untitled stream',
		channel: slug || 'kick',
		startTime: startedAt ? startedAt.toISOString() : null,
		durationSec: Number(session.video_duration) > 0 ? Number(session.video_duration) : null,
		views: 0,
		category: null,
		masterUrl,
		...running,
	};
}

/**
 * A listing carries no stream URL; only the item actually chosen pays for one.
 *
 * A clip is the exception: its listing entry already has a playlist. What it
 * lacks is the choice of sizes, when that playlist is a master — read here, so
 * only the clip being downloaded costs the request.
 */
export async function resolvePlayable(media, waiting = {}) {
	if (media.masterUrl || media.variants?.length) return media;
	if (media.kind === 'clip') return clipWithVariants(media.directUrl ? media : await getClip(media.id));
	const playback = await requestPlayback(media.id, media.channel, waiting);
	const masterUrl = await playableMaster(playback, waiting);
	if (!masterUrl) throw new UserFacingError(`VOD ${media.id} has no playable source.`);
	return { ...media, masterUrl, ...(isRunning(playback) && { running: true }) };
}

export async function getChannelVods(channel, { limit = 20 } = {}) {
	const entries = await listVods(await channelId(channel));
	return entries
		.filter((entry) => entry.id && !entry.is_live)
		.slice(0, limit)
		.map((entry) => normalizeVod(entry, channel));
}

/**
 * What Kick's clip listing can do: both orders, the usual period buckets, and
 * paging through to the end. Read by planClipListing in batch.js.
 */
export const clipListing = { label, sorts: ['views', 'date'], periods: ['day', 'week', 'month', 'all'], cap: null };

// The listing's own names for the periods happen to match ours, except "all".
const CLIP_PERIOD = { day: 'day', week: 'week', month: 'month', all: 'all' };

// A pause between pages, and longer ones when Kick answers 429. Paging a
// channel's week of clips at full speed was refused after roughly a hundred
// requests ("Request blocked by security policy"); it lets up after a minute.
const PAGE_PAUSE_MS = 400;
const RATE_LIMIT_WAITS_MS = [5_000, 20_000, 60_000];

/**
 * Follow the listing's cursor until the end, or until nothing further can
 * qualify (see clipPagingDone). Pulled out of getChannelClips with the request
 * passed in, so the paging, the stopping and the rate-limit handling can be
 * tested without Kick.
 *
 * Kick pages are uneven — a page may come back with fewer clips than usual, or
 * none at all, and still carry a cursor — so only a missing cursor ends it.
 */
export async function pageClips({
	fetchPage,
	sort = 'views',
	minViews = 0,
	since = null,
	limit = null,
	onProgress = null,
	onLimit = null,
	wait = sleep,
	pauseMs = PAGE_PAUSE_MS,
	rateLimitWaits = RATE_LIMIT_WAITS_MS,
}) {
	const collected = [];
	const seen = new Set();
	const cursors = new Set();
	let cursor = null;
	let pages = 0;

	for (;;) {
		let page;
		for (let attempt = 0; ; attempt += 1) {
			try {
				page = await fetchPage(cursor);
				break;
			} catch (error) {
				if (!mayPass(error) || (error.status !== 429 && collected.length === 0)) throw error;
				if (attempt < rateLimitWaits.length) {
					await wait(rateLimitWaits[attempt]);
					continue;
				}
				if (collected.length === 0) {
					throw new UserFacingError(
						'Kick is refusing to list clips right now (HTTP 429, too many requests).',
						'Wait a few minutes and run the same command again.'
					);
				}
				onLimit?.(
					`Kick stopped answering after ${pages} pages (${whyRefused(error)}): ${collected.length} clips were listed and the rest were not reached. Running the same command later skips what is saved.`
				);
				return collected;
			}
		}

		pages += 1;
		for (const clip of page.clips) {
			if (seen.has(clip.id)) continue;
			seen.add(clip.id);
			collected.push(clip);
		}
		onProgress?.({ pages, clips: collected.length });

		// A cursor handed out before leads to the same pages for ever.
		cursor = cursors.has(page.cursor) ? null : page.cursor;
		cursors.add(cursor);
		if (!cursor || clipPagingDone(collected, { sort, minViews, since, limit })) return collected;
		await wait(pauseMs);
	}
}

/**
 * A channel's clips, from the web API: no browser, either order, any of the
 * period buckets, every page. The numeric channel id it is keyed on comes from
 * kick.com/api, which Cloudflare may refuse (see kickApi).
 *
 * The old kick.com/api/v2 listing still answers, but since December 2026 it
 * returns empty pages for recent clips when sorted by date, cursor and all.
 */
export async function getChannelClips(
	channel,
	{ limit = 20, sort = 'views', period = 'all', minViews = 0, since = null, onProgress = null, onLimit = null } = {}
) {
	const id = await channelId(channel);

	const fetchPage = async (cursor) => {
		const url = new URL(`${WEB_API}/channels/${id}/clips`);
		url.searchParams.set('sort', sort === 'date' ? 'date' : 'views');
		url.searchParams.set('time', CLIP_PERIOD[period] ?? 'all');
		if (cursor) url.searchParams.set('cursor', cursor);
		const data = await getJson(url.href, { headers: WEB_HEADERS });
		return {
			clips: listingOf(data?.data?.clips, 'clips').map((clip) => normalizeClip(clip, channel)),
			cursor: data?.data?.cursor || null,
		};
	};

	return pageClips({ fetchPage, sort, minViews, since, limit: limit === Infinity ? null : limit, onProgress, onLimit });
}

/**
 * One shape for a clip, from either API. The web API names the view count
 * views_count and the playlist playback_url; the old one says views and
 * clip_url.
 *
 * The playlist is never treated as a VOD's master, even when it is one: a
 * clip's segments are byte ranges of a single file, which the segment
 * downloader refuses and ffmpeg reads without trouble. So a clip goes to
 * ffmpeg whole, as it always has.
 */
export function normalizeClip(clip, channelName) {
	return {
		kind: 'clip',
		id: clip.id,
		title: plainTitle(clip.title) || 'Untitled clip',
		channel: channelName || clip.channel?.slug || 'kick',
		startTime: utcTime(clip.created_at),
		durationSec: Number(clip.duration) || null,
		views: Number(clip.views_count ?? clip.views ?? clip.view_count) || 0,
		category: clip.category?.name || null,
		directUrl: clip.playback_url || clip.clip_url || clip.video_url || null,
		masterUrl: null,
	};
}

/** Shape the channel's livestream answer into the common object, `kind: 'live'`. */
export function normalizeLive(live, channel) {
	return {
		kind: 'live',
		id: String(live.id),
		title: plainTitle(live.session_title) || 'Untitled stream',
		channel,
		startTime: utcTime(live.created_at),
		durationSec: null,
		views: Number(live.viewers) || 0,
		category: live.category?.name || null,
		masterUrl: live.playback_url || null,
	};
}

/**
 * Read `kick.com/api` without a browser when Cloudflare allows it, and with one
 * when it does not.
 *
 * Seen in December 2026: a plain request whose user-agent does not claim to be
 * Chrome is answered — the same TLS-fingerprint rule as web.kick.com. How many
 * in a row varies: one day a handful were let through before a 429 ("Request
 * blocked by security policy"), on another thirty in thirty seconds all were.
 * So the cheap path is tried first and Chrome is kept for when it is refused.
 *
 * Without a Chrome to fall back on, what Kick said is reported rather than a
 * missing browser: the request usually works, so waiting is the likelier cure.
 *
 * The browser half is a parameter so the choice can be tested without one.
 */
export async function kickApi(path, { viaBrowser = fetchJson, chromePath = findChrome, signal } = {}) {
	try {
		return await getJson(`${API_BASE}${path}`, { headers: { 'User-Agent': WEB_HEADERS['User-Agent'] }, timeout: 15_000, signal });
	} catch (err) {
		if (err.status === 404 || signal?.aborted) throw err;
		if (err.status != null && err.status !== 403 && err.status !== 429) throw err;
		if (!chromePath()) {
			if (err.status == null) throw err;
			const refusal = new UserFacingError(
				`Kick refused the request (HTTP ${err.status}).`,
				'Wait a minute and run the same command again. With Chrome or Chromium installed, any-dl asks through it when this happens.'
			);
			refusal.status = err.status;
			refusal.retryAfter = err.retryAfter;
			throw refusal;
		}
	}
	return viaBrowser(`${API_BASE}${path}`);
}

/**
 * What a channel is broadcasting right now, or null when it is not live.
 *
 * `kick.com/api/v2/channels/<slug>/livestream` answers `{ data: null }` for a
 * channel that is offline and, when it is live, the broadcast with its
 * `playback_url`: the IVS master playlist itself, which anyone may read, with
 * no ad-insertion proxy in front of it. web.kick.com has no equivalent that
 * takes a slug — its playback endpoint wants the broadcast's own id, which is
 * what this would have to look up first.
 */
export async function getLive(channel, { signal } = {}) {
	let body;
	try {
		body = await kickApi(`/v2/channels/${encodeURIComponent(channel)}/livestream`, { signal });
	} catch (err) {
		if (err.status === 404 || /not found/i.test(err.message)) {
			throw new UserFacingError(`Channel "${channel}" not found on Kick.`, 'Check the spelling — the channel name is what appears in the URL.');
		}
		throw err;
	}

	const live = body?.data;
	if (!live) return null;
	if (!live.playback_url) {
		throw new UserFacingError(`Kick says "${channel}" is live but gives no stream to play.`, 'Please report the channel.');
	}
	return normalizeLive(live, channel);
}

const SAME_BROADCAST_MS = 5 * 60_000;

/**
 * The recording Kick is making of the broadcast `media` (from getLive), as a
 * master playlist, or null when there is none. For --live --from-start.
 *
 * The playback answer carries it as `dvr` while the broadcast runs: the same
 * IVS recording that becomes the VOD, reaching back to a few seconds before the
 * start time Kick shows. Its `byte-range-variant.m3u8` lists gain five
 * two-second pieces every ten seconds and say `#EXT-X-ENDLIST` once it is over.
 * The `playlist.m3u8` beside them would need no byte ranges, but moves only
 * every thirty seconds and claims `#EXT-X-ENDLIST` the whole time, so its end
 * cannot be told from its middle.
 *
 * Playback wants the broadcast's UUID, which the livestream answer lacks; the
 * channel's video list has it, on the entry marked as live. The two start times
 * are seconds apart; an entry hours older is the broadcast before this one, not
 * yet marked as over.
 */
export async function getLiveArchive(media, waiting = {}) {
	const startedAt = parseTimestamp(media.startTime)?.getTime();
	const running = (await listVods(await channelId(media.channel, waiting), waiting)).find((entry) => {
		if (!entry.id || !entry.is_live) return false;
		const listedAt = parseTimestamp(entry.start_time)?.getTime();
		return !startedAt || !listedAt || Math.abs(listedAt - startedAt) < SAME_BROADCAST_MS;
	});
	if (!running) return null;
	return (await requestPlayback(running.id, media.channel, waiting))?.playback_url?.dvr || null;
}

/**
 * Clips made since late 2026 come as a master playlist, which also lists
 * subtitle tracks; older ones as a single variant playlist. A master is read
 * into the same variants a Twitch clip has, so the picker and --quality work
 * and ffmpeg is handed one video playlist rather than a master whose subtitle
 * tracks an MP4 cannot take as they are.
 */
async function clipWithVariants(clip) {
	if (!/\/master\.m3u8(?:\?|$)/.test(clip.directUrl ?? '')) return clip;
	return { ...clip, variants: await getVariants(clip.directUrl) };
}

/**
 * A single clip. The web API first, which needs no browser and knows the clips
 * made since December 2026 that the old endpoint answers with nothing but a
 * message; the old one as the fallback, in case the web API is the one that
 * changes next.
 */
export async function getClip(id) {
	let unanswered = null;
	try {
		const data = await getJson(`${WEB_API}/clips/${encodeURIComponent(id)}`, { headers: WEB_HEADERS });
		if (data?.data?.playback_url) return normalizeClip(data.data, data.data.channel?.slug);
	} catch (err) {
		// The old endpoint says plainly when there is no clip, but it knows only the
		// older ones.
		if (err.status !== 404) unanswered = err;
	}

	let data;
	try {
		data = await kickApi(`/v2/clips/${encodeURIComponent(id)}`);
	} catch (err) {
		if (err.status !== 404) throw err;
	}
	const clip = data?.clip ?? data;

	if (!clip || (!clip.clip_url && !clip.video_url)) {
		if (unanswered) throw unanswered;
		throw new UserFacingError(`Clip ${id} has no downloadable video.`, 'It may have been deleted, or the id is mistyped.');
	}

	return normalizeClip(clip, clip.channel?.slug);
}
