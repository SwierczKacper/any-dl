import { PERIOD_MS, selectClips } from '../batch.js';
import { mayPass, postJson, whyRefused } from '../http.js';
import { plainTitle, UserFacingError } from '../util.js';

/**
 * Twitch, read through the same GraphQL API its own web player uses.
 *
 * Unlike Kick there is no Cloudflare to get past, so this needs no browser —
 * an ordinary request with the player's public client id is enough.
 *
 * The queries below are written out in full rather than sent as persisted
 * queries (an operation name plus a hash of a query Twitch already knows).
 * Hashes are what most tools use and they are the usual reason those tools
 * break: Twitch rotates them whenever the schema moves, and every client
 * pinned to the old hash starts getting "PersistedQueryNotFound" on the same
 * afternoon. Sending the query itself costs one larger request and keeps
 * working across those changes.
 */

const GQL_ENDPOINT = 'https://gql.twitch.tv/gql';

// The web player's own client id. It is not a secret and not tied to an
// account: it ships in the page and every browser opening twitch.tv sends it.
const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

const USHER_VOD = 'https://usher.ttvnw.net/vod';
const USHER_LIVE = 'https://usher.ttvnw.net/api/channel/hls';

// Twitch logins are letters, digits and underscores, and cannot be long. A clip
// slug is built from words and may carry a suffix after a hyphen, so anything
// longer than a login could be, or containing a hyphen, is not a channel.
const LOGIN = /^[A-Za-z0-9_]{1,25}$/;

// Twitch's own pages live at the same level as channels, so they read as
// perfectly good logins. Not exhaustive — it does not need to be, since an
// unknown login fails clearly anyway — just the ones somebody might paste.
const RESERVED_PATHS = new Set(['directory', 'settings', 'subscriptions', 'downloads', 'drops', 'wallet', 'store', 'popout', 'moderator', 'videos']);

export const key = 'twitch';
export const label = 'Twitch';

export function matchUrl(url) {
	return /(^|\.)twitch\.tv$/i.test(url.hostname);
}

export function webUrl(media) {
	if (media.kind === 'clip') return `https://www.twitch.tv/${media.channel}/clip/${media.id}`;
	if (media.kind === 'live') return `https://www.twitch.tv/${media.channel}`;
	return `https://www.twitch.tv/videos/${media.id}`;
}

/** Video ids appear both bare and prefixed, as in player links: v2832871456. */
function normalizeVideoId(raw) {
	const id = String(raw).replace(/^v(?=\d)/i, '');
	return /^\d+$/.test(id) ? id : null;
}

export function parseTarget(input) {
	const raw = String(input ?? '').trim();
	if (!raw) throw new UserFacingError('No channel or link given.');

	if (/^https?:\/\//i.test(raw)) return parseUrl(raw);

	const videoId = normalizeVideoId(raw);
	if (videoId) return { type: 'video', id: videoId };

	const channel = raw.replace(/^@/, '');
	if (LOGIN.test(channel)) return { type: 'channel', channel: channel.toLowerCase() };

	// Too long or too punctuated to be a login. A clip slug is the only other
	// bare form Twitch has, and it looks exactly like this.
	if (/^[A-Za-z0-9_-]+$/.test(channel)) return { type: 'clip', id: channel };

	throw new UserFacingError(`"${raw}" is neither a valid Twitch link nor a channel name.`);
}

function parseUrl(rawUrl) {
	let url;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new UserFacingError(`Not a valid URL: ${rawUrl}`);
	}

	if (!matchUrl(url)) throw new UserFacingError(`Not a twitch.tv link: ${rawUrl}`);

	const segments = url.pathname.split('/').filter(Boolean);

	// https://clips.twitch.tv/<slug>  |  .../embed?clip=<slug>
	const clipQuery = url.searchParams.get('clip');
	if (clipQuery) return { type: 'clip', id: clipQuery };

	// https://player.twitch.tv/?video=v123456789
	const videoQuery = url.searchParams.get('video');
	if (videoQuery) {
		const id = normalizeVideoId(videoQuery);
		if (id) return { type: 'video', id };
	}

	if (/^clips\./i.test(url.hostname)) {
		const slug = segments.at(-1);
		if (slug && slug !== 'embed') return { type: 'clip', id: slug };
	}

	// https://www.twitch.tv/<channel>/clip/<slug>
	const clipIndex = segments.indexOf('clip');
	if (clipIndex !== -1 && segments[clipIndex + 1]) {
		return { type: 'clip', id: segments[clipIndex + 1], channel: segments[0] };
	}

	// https://www.twitch.tv/videos/<id>  |  https://www.twitch.tv/<channel>/v/<id>
	const videoIndex = segments.findIndex((segment) => segment === 'videos' || segment === 'video' || segment === 'v');
	if (videoIndex !== -1 && segments[videoIndex + 1]) {
		const id = normalizeVideoId(segments[videoIndex + 1]);
		// "/<channel>/videos" is the channel's video tab, not a video.
		if (id) return { type: 'video', id };
	}

	// https://www.twitch.tv/<channel>, and its tabs: /videos, /clips, /about…
	// A channel link is a login and at most one tab; anything deeper is one of
	// Twitch's own pages, which happen to sit at the same level as channels.
	if (segments.length <= 2 && segments[0] && LOGIN.test(segments[0]) && !RESERVED_PATHS.has(segments[0].toLowerCase())) {
		return { type: 'channel', channel: segments[0].toLowerCase() };
	}

	throw new UserFacingError(`Could not tell what this link points at: ${rawUrl}`);
}

async function gql(query, variables, { signal } = {}) {
	const body = await postJson(
		GQL_ENDPOINT,
		{ query, variables },
		{ headers: { 'Client-ID': CLIENT_ID }, signal }
	);

	const failure = body?.errors?.[0]?.message;
	if (failure) throw new UserFacingError(`Twitch rejected the request: ${failure}`);

	return body?.data ?? {};
}

const MEDIA_FIELDS = `id title lengthSeconds publishedAt viewCount owner { login } game { name }`;

const TOKEN_PARAMS = `params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }`;

/**
 * For a live stream the token is asked for as Twitch's pop-out player does. An
 * anonymous viewer of the channel page usually gets a preroll advert in place
 * of the first half minute; one of the pop-out player was given none, on the
 * same channels at the same time, with the same qualities. Adverts later on
 * are still possible, and live.js leaves them out as before.
 */
const LIVE_TOKEN_PARAMS = TOKEN_PARAMS.replace('"site"', '"popout"');

function normalizeVod(video, channelFallback) {
	return {
		kind: 'vod',
		id: video.id,
		title: plainTitle(video.title) || 'Untitled stream',
		channel: video.owner?.login || channelFallback || 'twitch',
		startTime: video.publishedAt || null,
		durationSec: Number(video.lengthSeconds) || null,
		views: Number(video.viewCount) || 0,
		category: video.game?.name || null,
		masterUrl: null,
	};
}

/**
 * Turn a playback token into a master playlist URL: usher's VOD endpoint and a
 * video id, or its channel endpoint and a login for a live broadcast. `what`
 * names the thing in error messages.
 *
 * The token is a JSON document that says what the bearer may watch, and the
 * signature proves Twitch issued it; usher checks the pair and answers with the
 * playlist. Reading the document first lets a refusal be explained here, where
 * the reason is still available, rather than surfacing later as a bare 403 from
 * a CDN.
 */
function usherUrl(base, name, what, token) {
	if (!token?.value || !token?.signature) {
		throw new UserFacingError(
			`Twitch would not issue a playback token for ${what}.`,
			'It may be private, deleted, or available only to subscribers.'
		);
	}

	let claims = {};
	try {
		claims = JSON.parse(token.value);
	} catch {
		// Opaque to us but still valid to usher — pass it along unread.
	}

	if (claims?.authorization?.forbidden) {
		throw new UserFacingError(
			`Twitch will not play ${what}: ${claims.authorization.reason || 'access denied'}`,
			'Subscriber-only videos cannot be downloaded without an account, which this tool does not use.'
		);
	}

	const query = new URLSearchParams({
		allow_source: 'true',
		// Deliberately not allow_audio_only: it adds a soundtrack-shaped entry to
		// the quality picker that nobody scrolling for 1080p is looking for.
		platform: 'web',
		player: 'twitchweb',
		supported_codecs: 'av1,h265,h264',
		playlist_include_framerate: 'true',
		sig: token.signature,
		token: token.value,
	});

	return `${base}/${encodeURIComponent(name)}.m3u8?${query}`;
}

function masterUrlFor(videoId, token) {
	return usherUrl(USHER_VOD, videoId, `video ${videoId}`, token);
}

/**
 * Turn the player's chapter markers into `{ title, startSec, durationSec }`.
 *
 * A VOD that stayed on one game has no markers at all, which is what Twitch's
 * own player shows for it too, so that is an empty list rather than one chapter
 * spanning the lot. The last marker of a broadcast often comes with a duration
 * of zero — it runs until the end — so a missing length is taken from the next
 * marker, or from the end of the video.
 *
 * Exported so the shape can be tested without a live VOD.
 */
export function chaptersFromMoments(moments, lengthSeconds) {
	const markers = (moments?.edges ?? [])
		.map((edge) => edge?.node)
		.filter((node) => node && Number.isFinite(Number(node.positionMilliseconds)))
		.sort((a, b) => Number(a.positionMilliseconds) - Number(b.positionMilliseconds));

	const videoEnd = Number(lengthSeconds) || null;

	return markers
		.map((node, index) => {
			const startSec = Number(node.positionMilliseconds) / 1000;
			const next = markers[index + 1];
			const end = next ? Number(next.positionMilliseconds) / 1000 : videoEnd;
			const given = Number(node.durationMilliseconds) / 1000;
			let durationSec = given > 0 ? given : end != null ? end - startSec : 0;
			if (videoEnd != null) durationSec = Math.min(durationSec, videoEnd - startSec);

			return {
				title: plainTitle(node.details?.game?.displayName || node.description || node.details?.game?.name) || 'Untitled',
				startSec,
				durationSec,
			};
		})
		.filter((chapter) => chapter.durationSec > 0);
}

/**
 * Asked for separately, and allowed to fail. Chapters are a nicety: a VOD whose
 * markers Twitch cannot produce ("server error" is what an ill-formed moments
 * request gets) must still download, so this never takes the download down with
 * it. It runs alongside the main request and costs no extra wait.
 */
async function getChapters(id) {
	try {
		const data = await gql(
			`query ($id: ID!) {
				video(id: $id) {
					lengthSeconds
					moments(momentRequestType: VIDEO_CHAPTER_MARKERS, types: [GAME_CHANGE]) {
						edges {
							node {
								positionMilliseconds durationMilliseconds description
								details { ... on GameChangeMomentDetails { game { name displayName } } }
							}
						}
					}
				}
			}`,
			{ id }
		);
		return chaptersFromMoments(data.video?.moments, data.video?.lengthSeconds);
	} catch {
		return [];
	}
}

export async function getVideo(id) {
	const [data, chapters] = await Promise.all([
		gql(
			`query ($id: ID!) {
				video(id: $id) { ${MEDIA_FIELDS} }
				videoPlaybackAccessToken(id: $id, ${TOKEN_PARAMS}) { value signature }
			}`,
			{ id }
		),
		getChapters(id),
	]);

	if (!data.video) {
		throw new UserFacingError(
			`Twitch has no video ${id}.`,
			'It may have been deleted, or expired — Twitch keeps VODs for a limited time.'
		);
	}

	return {
		...normalizeVod(data.video),
		masterUrl: masterUrlFor(id, data.videoPlaybackAccessToken),
		chapters,
	};
}

function normalizeClip(clip, channelFallback) {
	return {
		kind: 'clip',
		id: clip.slug,
		title: plainTitle(clip.title) || 'Untitled clip',
		channel: clip.broadcaster?.login || channelFallback || 'twitch',
		startTime: clip.createdAt || null,
		durationSec: Number(clip.durationSeconds) || null,
		views: Number(clip.viewCount) || 0,
		category: clip.game?.name || null,
		// Filled in by getClip: a listing does not pay for a token per entry.
		directUrl: null,
		masterUrl: null,
		variants: null,
	};
}

/**
 * A clip's sizes, in the shape the quality picker already understands.
 *
 * Twitch gives a height as a string and sometimes a frame rate; there is no
 * width and no bitrate, so those stay null and everything downstream has to
 * cope with not knowing them. Sorted tallest first, which is the order the
 * picker and `--quality best` both assume.
 *
 * Exported so the naming and ordering can be tested without a live clip.
 */
export function clipVariants(clip) {
	const token = clip.playbackAccessToken;

	return (clip.videoQualities ?? [])
		.filter((quality) => quality?.sourceURL)
		.map((quality) => {
			const height = Number(quality.quality) || null;
			const frameRate = Math.round(Number(quality.frameRate)) || null;

			// The CDN still wants the signed token, even for a plain MP4.
			const url = new URL(quality.sourceURL);
			if (token?.signature) {
				url.searchParams.set('sig', token.signature);
				url.searchParams.set('token', token.value);
			}

			return {
				name: height ? `${height}p${frameRate ?? ''}` : 'original',
				width: null,
				height,
				frameRate,
				bandwidth: 0,
				url: url.href,
			};
		})
		.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
}

export async function getClip(slug) {
	const data = await gql(
		`query ($slug: ID!) {
			clip(slug: $slug) {
				slug title durationSeconds createdAt viewCount
				broadcaster { login }
				game { name }
				videoQualities { quality sourceURL }
				playbackAccessToken(${TOKEN_PARAMS}) { value signature }
			}
		}`,
		{ slug }
	);

	const clip = data.clip;
	if (!clip) throw new UserFacingError(`Twitch has no clip "${slug}".`);

	const variants = clipVariants(clip);
	if (variants.length === 0) throw new UserFacingError(`Clip "${slug}" has no downloadable video.`);

	return { ...normalizeClip(clip), variants };
}

/**
 * A listing entry carries no stream URL, because getting one means asking for a
 * signed token per entry — twenty requests to draw a menu. This fills that in
 * for the single item that was actually chosen.
 */
export async function resolvePlayable(media) {
	if (media.masterUrl || media.directUrl || media.variants?.length) return media;
	return media.kind === 'clip' ? getClip(media.id) : getVideo(media.id);
}

/**
 * Twitch caps a page at 100, and only the first page of any listing can be
 * had: asking for the next one, with the cursor the first page hands out, is
 * answered with "failed integrity check". An integrity token fetched from
 * gql.twitch.tv/integrity without the web player's bot check does not pass it
 * either. So every listing here is made of first pages, asked for in ways that
 * each reach different items.
 */
const PAGE_CAP = 100;

function pageSize(limit) {
	return Math.max(1, Math.min(Number(limit) || 20, PAGE_CAP));
}

function edgesOf(connection, channel, what) {
	if (!connection) {
		throw new UserFacingError(`Twitch has no channel "${channel}".`, `Check the spelling — a login is what appears in the URL.`);
	}
	// No list at all is not the same as an empty one, which `--list --json` reports
	// as a channel with nothing on it.
	const edges = connection[what]?.edges;
	if (!Array.isArray(edges)) {
		throw new UserFacingError(
			`Twitch answered, but not with a list of ${what === 'videos' ? 'VODs' : what}.`,
			'Twitch may have changed its site. Check for a newer version of any-dl.'
		);
	}
	return edges.map((edge) => edge.node).filter(Boolean);
}

async function vodPage(channel, sort, first) {
	const data = await gql(
		`query ($login: String!, $first: Int!, $sort: VideoSort!) {
			user(login: $login) {
				videos(first: $first, type: ARCHIVE, sort: $sort) {
					totalCount
					pageInfo { hasNextPage }
					edges { node { ${MEDIA_FIELDS} } }
				}
			}
		}`,
		{ login: channel, first, sort }
	);
	return {
		vods: edgesOf(data.user, channel, 'videos').map((video) => normalizeVod(video, channel)),
		more: Boolean(data.user.videos?.pageInfo?.hasNextPage),
		total: Number(data.user.videos?.totalCount) || null,
	};
}

/**
 * Exported for testing: the newest page and the oldest page made into one
 * listing, newest first. When the two meet, that is the whole channel; when
 * they do not, the VODs between them are out of reach and `gap` says where.
 */
export function joinVodPages(newest, oldest) {
	const byId = new Map(newest.vods.map((vod) => [vod.id, vod]));
	const met = oldest.vods.some((vod) => byId.has(vod.id));
	for (const vod of oldest.vods) if (!byId.has(vod.id)) byId.set(vod.id, vod);

	const time = (vod) => Date.parse(vod.startTime ?? '') || 0;
	const vods = [...byId.values()].sort((a, b) => time(b) - time(a));
	// Pages that meet end to end share nothing, yet leave nothing out either.
	// totalCount never runs below what the listing returns, so once that many
	// VODs are in hand there is no middle to be missing.
	const whole = Boolean(newest.total) && vods.length >= newest.total;
	if (met || whole || !oldest.vods.length) return { vods, gap: null };

	return {
		vods,
		gap: {
			after: oldest.vods.at(-1).startTime,
			before: newest.vods.at(-1).startTime,
			// totalCount runs a few above what the listing ever returns.
			missing: newest.total ? Math.max(0, newest.total - vods.length) : null,
		},
	};
}

/**
 * A channel's VODs, newest first. Up to 100 is one request. Beyond that the
 * oldest 100 are asked for too (sort: TIME_ASC answers as a first page does):
 * a channel with up to 200 is then listed whole, and for a larger one the
 * stretch in the middle is said out loud through `onLimit`.
 */
export async function getChannelVods(channel, { limit = 20, onLimit = null } = {}) {
	const wanted = limit == null || limit === Infinity ? Infinity : Math.max(1, Number(limit) || 20);
	const newest = await vodPage(channel, 'TIME', pageSize(wanted));
	if (wanted <= PAGE_CAP || !newest.more) return newest.vods;

	const { vods, gap } = joinVodPages(newest, await vodPage(channel, 'TIME_ASC', PAGE_CAP));
	if (gap) {
		const count = gap.missing ? `about ${gap.missing.toLocaleString('en-US')} VODs` : 'the VODs';
		onLimit?.(
			`Twitch lists only a channel's newest and oldest ${PAGE_CAP} VODs; ${count} between ${String(gap.after).slice(0, 10)} and ${String(gap.before).slice(0, 10)} cannot be reached.`
		);
	}
	return vods.slice(0, wanted);
}

/**
 * What Twitch's clip listing can do, read by planClipListing in batch.js.
 *
 * Twitch itself sorts clips by views only — CREATED_AT_DESC and _ASC are
 * answered with "service error" — and only its first page can be had. But
 * the listing takes a time window (criteria.startAt/endAt), and a window's
 * first page is the 100 most viewed of that window. Narrowing windows until
 * each one fits in a page reaches every clip, so both orders are honest here:
 * date order is the windows walked newest first. See windowClips.
 */
export const clipListing = { label, sorts: ['views', 'date'], periods: ['day', 'week', 'month', 'all'], cap: null };

/**
 * Twitch files a clip under the ten-minute stretch it was made in, and a window
 * is read as whole stretches: startAt and endAt are both rounded down to ten
 * minutes, and the window holds the stretches from the first up to, not
 * including, the last. A window narrower than that, or one inside a single
 * stretch, comes back empty. So windows are counted in stretches here.
 */
const CLIP_BUCKET_MS = 10 * 60 * 1000;

// Twitch introduced clips in May 2016; nothing is filed before then.
const CLIPS_BEGAN = Date.UTC(2016, 4, 1);

// A pause between window requests. A thousand in a row, at about one a second,
// met no refusal; the pause keeps a long run polite rather than fast.
const WINDOW_PAUSE_MS = 300;
const RATE_LIMIT_WAITS_MS = [5_000, 20_000, 60_000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The fewest views a clip still unseen would need to be taken. With
 * --min-views that is the floor; sorted by views with --limit, it is also
 * the views of the limit-th best clip found so far, since a clip below it
 * cannot make the cut. Zero when nothing rules a clip out.
 */
function viewsNeeded(clips, { sort, minViews, since, limit }) {
	let needed = minViews ?? 0;
	if (sort === 'views' && limit != null) {
		const best = selectClips(clips, { sort, minViews, since, limit });
		if (best.length >= limit) needed = Math.max(needed, Number(best.at(-1).views) || 0);
	}
	return needed;
}

/**
 * Every clip in [start, end), by asking for ever narrower windows. Exported
 * with the request passed in, so the splitting, the stopping and the rate-limit
 * handling can be tested without Twitch.
 *
 * `fetchWindow(from, to)` returns `{ clips, more }`: the window's first page,
 * most viewed first, and whether Twitch says there is more. A window that has
 * more is split in two and both halves asked for, newer half first — unless
 * nothing it could still hold would be taken: its page ends below the views
 * needed (see viewsNeeded), or, sorted by date with --limit, the newer windows
 * already gave enough.
 *
 * What cannot be split is one ten-minute stretch. Very busy channels fill one
 * with more clips than a page holds, and then only its most viewed can be had;
 * `onLimit` says how many stretches that was, and how many views the clips
 * left out had at most — a handful, in every case measured.
 */
export async function windowClips({
	fetchWindow,
	start,
	end,
	sort = 'views',
	minViews = 0,
	since = null,
	limit = null,
	onProgress = null,
	onLimit = null,
	wait = sleep,
	pauseMs = WINDOW_PAUSE_MS,
	rateLimitWaits = RATE_LIMIT_WAITS_MS,
}) {
	const found = new Map();
	const crowded = [];
	let requests = 0;
	let stopped = null;
	let refusal = '';
	const filters = { sort, minViews, since, limit };

	const ask = async (from, to) => {
		for (let attempt = 0; ; attempt += 1) {
			try {
				if (requests > 0) await wait(pauseMs);
				requests += 1;
				return await fetchWindow(from, to);
			} catch (error) {
				if (!mayPass(error) || (error.status !== 429 && found.size === 0)) throw error;
				if (attempt < rateLimitWaits.length) {
					await wait(rateLimitWaits[attempt]);
					continue;
				}
				if (found.size === 0) {
					throw new UserFacingError(
						'Twitch is refusing to list clips right now (HTTP 429, too many requests).',
						'Wait a few minutes and run the same command again.'
					);
				}
				refusal = whyRefused(error);
				return null;
			}
		}
	};

	// Sorted by date with --limit: the newest n are known once the windows from
	// `from` onwards are all done and hold n that pass the filters.
	const enoughSince = (from) =>
		sort === 'date' &&
		limit != null &&
		selectClips(
			[...found.values()].filter((clip) => (Date.parse(clip.startTime ?? '') || 0) >= from),
			filters
		).length >= limit;

	const visit = async (first, last) => {
		if (stopped) return;
		const from = first * CLIP_BUCKET_MS;
		const to = last * CLIP_BUCKET_MS;
		const page = await ask(from, to);
		if (!page) {
			stopped = 'refused';
			return;
		}
		for (const clip of page.clips) if (!found.has(clip.id)) found.set(clip.id, clip);
		onProgress?.({ pages: requests, clips: found.size });
		if (!page.more) return;

		// Most viewed first, so nothing left in this window has more views than
		// the last clip of its page.
		const needed = viewsNeeded([...found.values()], filters);
		const lowest = page.clips.length ? Math.min(...page.clips.map((clip) => Number(clip.views) || 0)) : null;
		if (needed > 0 && lowest != null && lowest < needed) return;

		if (last - first <= 1) {
			crowded.push(lowest ?? 0);
			return;
		}
		const middle = first + Math.floor((last - first) / 2);
		await visit(middle, last);
		if (enoughSince(middle * CLIP_BUCKET_MS)) {
			stopped = stopped ?? 'enough';
			return;
		}
		await visit(first, middle);
	};

	await visit(Math.floor(start / CLIP_BUCKET_MS), Math.ceil(end / CLIP_BUCKET_MS));

	if (stopped === 'refused') {
		// Whatever was not looked into may hold clips that belong before these.
		onLimit?.(
			`Twitch stopped answering after ${requests} requests (${refusal}): ${found.size} clips were listed and the rest were not reached. Running the same command later skips what is saved.`,
			{ always: true }
		);
	}
	if (crowded.length) {
		const most = Math.max(...crowded);
		const stretches = crowded.length === 1 ? 'one ten-minute stretch' : `${crowded.length} ten-minute stretches`;
		onLimit?.(
			`Twitch lists at most ${PAGE_CAP} clips made within ten minutes of each other, and ${stretches} held more; clips there with ${most.toLocaleString('en-US')} views or fewer may be missing.`
		);
	}
	return [...found.values()];
}

const CLIPS_QUERY = `query ($login: String!, $from: Time!, $to: Time!) {
	user(login: $login) {
		clips(first: ${PAGE_CAP}, criteria: { period: ALL_TIME, sort: VIEWS_DESC, startAt: $from, endAt: $to }) {
			pageInfo { hasNextPage }
			edges {
				node {
					slug title durationSeconds createdAt viewCount
					broadcaster { login }
					game { name }
				}
			}
		}
	}
}`;

/**
 * Exported for testing: the stretch of time a listing covers. The period
 * counts back from now (all time means since clips existed), --since narrows
 * it further, and the end reaches past now so the stretch being filled is in.
 */
export function clipSpan({ period = 'all', since = null, now = Date.now() } = {}) {
	let start = PERIOD_MS[period] ? now - PERIOD_MS[period] : CLIPS_BEGAN;
	if (since) start = Math.max(start, since.getTime());
	return { start, end: now + CLIP_BUCKET_MS };
}

export async function getChannelClips(
	channel,
	{ limit = 20, period = 'all', minViews = 0, since = null, sort = 'views', onLimit = null, onProgress = null, now = Date.now() } = {}
) {
	const fetchWindow = async (from, to) => {
		const data = await gql(CLIPS_QUERY, { login: channel, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
		return {
			clips: edgesOf(data.user, channel, 'clips').map((clip) => normalizeClip(clip, channel)),
			more: Boolean(data.user.clips?.pageInfo?.hasNextPage),
		};
	};

	return windowClips({
		fetchWindow,
		...clipSpan({ period, since, now }),
		sort,
		minViews,
		since,
		limit: limit === Infinity ? null : limit,
		onProgress,
		onLimit,
	});
}

/**
 * Shape a channel's current broadcast into the provider's common object, with
 * `kind: 'live'`. Exported so the shape can be tested without a live channel.
 *
 * The id is the broadcast's, not a VOD's: Twitch assigns the VOD id only once
 * the archive exists, and a recording made now must still be recognisable as
 * the same broadcast when the command is run again an hour later.
 */
export function normalizeLive(user, token) {
	const login = user.login;
	const stream = user.stream;
	return {
		kind: 'live',
		id: String(stream.id),
		title: plainTitle(stream.title) || 'Untitled stream',
		channel: login,
		startTime: stream.createdAt || null,
		durationSec: null,
		views: Number(stream.viewersCount) || 0,
		category: stream.game?.name || null,
		masterUrl: usherUrl(USHER_LIVE, login, `channel ${login}`, token),
	};
}

/**
 * What a channel is broadcasting right now, or null when it is not live.
 *
 * The same token exchange as a VOD, with `streamPlaybackAccessToken` in place
 * of `videoPlaybackAccessToken` and usher's channel endpoint in place of its
 * VOD one. Twitch issues the token whether or not the channel is live, so the
 * stream itself is what says whether there is anything to record.
 */
export async function getLive(channel, { signal } = {}) {
	const data = await gql(
		`query ($login: String!) {
			user(login: $login) {
				login
				stream { id title createdAt viewersCount game { name } }
			}
			streamPlaybackAccessToken(channelName: $login, ${LIVE_TOKEN_PARAMS}) { value signature }
		}`,
		{ login: channel },
		{ signal }
	);

	if (!data.user) {
		throw new UserFacingError(`Twitch has no channel "${channel}".`, 'Check the spelling — a login is what appears in the URL.');
	}
	if (!data.user.stream) return null;

	return normalizeLive({ ...data.user, login: data.user.login || channel }, data.streamPlaybackAccessToken);
}

/**
 * The VOD Twitch is writing of the broadcast `media` (from getLive), as a master
 * playlist, or null when there is none to be had. For --live --from-start.
 *
 * `archiveVideo` appears within half a minute of going live, on channels that
 * keep VODs at all. It plays like any VOD while it is still being written: a
 * list from the first second on, ten seconds longer every ten seconds, with no
 * adverts in it. A subscriber-only one is refused by usher with a 403 when the
 * playlist is asked for, or by the token here.
 */
export async function getLiveArchive(media, { signal } = {}) {
	const data = await gql(`query ($login: String!) { user(login: $login) { stream { id archiveVideo { id } } } }`, { login: media.channel }, { signal });
	const stream = data.user?.stream;
	if (!stream?.archiveVideo?.id || String(stream.id) !== String(media.id)) return null;

	const id = stream.archiveVideo.id;
	const { videoPlaybackAccessToken: token } = await gql(
		`query ($id: ID!) { videoPlaybackAccessToken(id: $id, ${TOKEN_PARAMS}) { value signature } }`,
		{ id },
		{ signal }
	);
	return token ? masterUrlFor(id, token) : null;
}
