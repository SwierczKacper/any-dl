import net from 'node:net';

import { UserFacingError } from './util.js';

/** A request that got no answer, or not all of it: worth asking again. */
const noAnswer = (message) => Object.assign(new UserFacingError(message), { noAnswer: true });

/** Whether asking again later can help: no answer, too many requests, or a server in trouble. */
export const mayPass = (error) => error?.noAnswer === true || error?.status === 429 || error?.status >= 500;

/** What went wrong with a request that mayPass(), for a sentence about it. */
export const whyRefused = (error) => (error.status === 429 ? 'HTTP 429, too many requests' : error.status ? `HTTP ${error.status}` : 'no answer');

// For a host with both IPv4 and IPv6 addresses, Node tries one family, gives it
// 250 ms, then abandons it for the other. On a connection where a handshake
// takes longer than that — a VPN, a distant network — and IPv6 goes nowhere,
// every request fails with ETIMEDOUT although curl gets through. Facebook's
// hosts all have both. Two seconds per attempt still falls back quickly where
// IPv6 is answered with a refusal, which is the case the short default is for.
// Missing before Node 18.18, where the old behaviour (one family) applies.
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
	net.setDefaultAutoSelectFamilyAttemptTimeout(Math.max(net.getDefaultAutoSelectFamilyAttemptTimeout?.() ?? 0, 2_000));
}

/**
 * Plain HTTP, for everything that does not need a browser.
 *
 * Kick sits behind Cloudflare and has to be read by driving a real Chrome —
 * that is `browser.js`, and it is a heavy, fragile thing to depend on. Most of
 * what this tool fetches is not like that: CDN playlists answer anyone, and
 * some sites hand out an ordinary API. Keeping the two apart means a provider
 * that needs no browser never drags one in.
 */

// A real browser's user-agent, because plenty of CDNs and APIs quietly treat an
// unfamiliar one as a bot. Deliberately free of "HeadlessChrome", which
// Cloudflare rejects outright — browser.js reuses this for the same reason.
export const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Hosts that check the claim. web.kick.com answers 403 to a client that calls
// itself Chrome without Chrome's TLS, and Node's is not; it takes a bare one.
const PLAIN_AGENT_HOSTS = new Set(['web.kick.com']);

function userAgentFor(url) {
	return PLAIN_AGENT_HOSTS.has(hostOf(url)) ? 'Mozilla/5.0' : USER_AGENT;
}

const DEFAULT_TIMEOUT_MS = 30_000;

const MB = 1024 * 1024;

/**
 * The most any one answer may hold, by kind. Every body is read into memory, so
 * without a ceiling a server that kept sending — hostile, or simply broken —
 * would take all of it. Each limit is several times the largest real one:
 *
 * - json: Kick's channel listing is the biggest API answer, well under 1 MB.
 * - page: a Facebook video page runs to a few megabytes of inline script.
 * - playlist: a 48-hour VOD cut into 2-second segments, with long signed
 *   segment URLs, comes to about 20 MB; most are a few hundred kilobytes.
 * - segment: ten seconds at 1080p60 is about 10 MB; 64 MB holds ten seconds at
 *   50 Mbit/s, several times the highest bitrate any of these sites serves.
 *
 * Overridable through the environment (ANY_DL_MAX_<KIND>_BYTES) so the tests
 * can prove a limit holds without sending tens of megabytes. Read on every call.
 */
export const BODY_LIMITS = { json: 16 * MB, page: 32 * MB, playlist: 64 * MB, segment: 64 * MB };

const KIND_NAMES = { json: 'an API answer', page: 'a web page', playlist: 'a playlist', segment: 'a video segment' };

export function bodyLimit(kind) {
	const name = `ANY_DL_MAX_${kind.toUpperCase()}_BYTES`;
	const value = Number(process.env[name]);
	return process.env[name] && Number.isInteger(value) && value > 0 ? value : BODY_LIMITS[kind];
}

/** Bytes in words for these messages: whole megabytes, or bytes below one. */
function amount(bytes) {
	return bytes >= MB ? `${Math.round(bytes / MB)} MB` : `${bytes} bytes`;
}

/** The words for an answer over its limit, shared with the segment downloader. */
export function oversizeMessage(kind, limit, declared = null) {
	const what = declared == null ? `more than ${amount(limit)}` : `${amount(declared)}`;
	return `${declared == null ? 'sent' : 'announced'} ${what} for ${KIND_NAMES[kind]}, over the ${amount(limit)} limit — far more than a real one holds`;
}

/** The Content-Length a response declares, or null when it gives none (chunked) or nonsense. */
export function declaredLength(response) {
	const value = response.headers.get('content-length');
	if (value == null || !/^\d+$/.test(value.trim())) return null;
	return Number(value);
}

function hostOf(url) {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

/**
 * One request, with the failure modes turned into messages a user can act on.
 *
 * A non-2xx response throws, carrying `status` so a caller that knows what a
 * particular code means there — a site's own "this is subscriber-only" — can
 * say so instead of leaving the bare number.
 */
/**
 * The timeout, joined with the caller's signal when there is one, so Ctrl+C can
 * end a request that is still waiting rather than only the next one.
 *
 * Returns the signal and a `release` to call once the answer has been read.
 * AbortSignal.any arrived in Node 18.17; before it the two are joined by hand,
 * and that means a listener on the caller's signal — one that lives for the
 * whole run, across thousands of requests while recording live — which must be
 * taken off again after each request, or they pile up for as long as it lasts.
 * Dropping the timeout there instead, as an earlier version did, left a hung
 * playlist request waiting for ever.
 */
export function requestSignal(timeout, signal, any = AbortSignal.any) {
	const timer = AbortSignal.timeout(timeout);
	if (!signal) return { signal: timer, release: () => {} };
	if (typeof any === 'function') return { signal: any.call(AbortSignal, [timer, signal]), release: () => {} };

	const controller = new AbortController();
	const sources = [timer, signal];
	const onAbort = (event) => {
		release();
		controller.abort(event.target.reason);
	};
	function release() {
		for (const source of sources) source.removeEventListener('abort', onAbort);
	}
	if (signal.aborted) controller.abort(signal.reason);
	else for (const source of sources) source.addEventListener('abort', onAbort);
	return { signal: controller.signal, release };
}

/**
 * One request and the reading of its answer, which the timeout and the caller's
 * signal both cover: a body can stall as surely as the headers can.
 */
async function request(url, { method = 'GET', body, headers = {}, timeout = DEFAULT_TIMEOUT_MS, hint, signal } = {}, read) {
	const joined = requestSignal(timeout, signal);
	try {
		let response;
		try {
			response = await fetch(url, {
				method,
				body,
				headers: { 'User-Agent': userAgentFor(url), ...headers },
				signal: joined.signal,
			});
		} catch (err) {
			// Asked to stop: not a network failure, and the caller is waiting for it.
			if (signal?.aborted) throw err;
			if (err.name === 'TimeoutError') {
				throw noAnswer(`${hostOf(url)} did not respond within ${timeout / 1000}s.`);
			}
			throw noAnswer(`Could not reach ${hostOf(url)}: ${err.message}`);
		}

		if (!response.ok) {
			const error = new UserFacingError(`${hostOf(url)} returned HTTP ${response.status}.`, hint);
			error.status = response.status;
			// Kept raw for a caller that retries (--live polling): how long the server
			// asked it to wait, as seconds or an HTTP date.
			error.retryAfter = response.headers.get('retry-after');
			throw error;
		}

		return await read(response);
	} finally {
		joined.release();
	}
}

export async function getText(url, options = {}) {
	return request(url, options, (response) => readText(response, url, options, 'playlist'));
}

/**
 * A page and the address it finally came from, after any redirects. A share
 * link only says what it points at by where it lands.
 */
export async function getPage(url, options = {}) {
	return request(url, options, async (response) => ({ text: await readText(response, url, options, 'page'), url: response.url || url }));
}

/**
 * The first `length` bytes of a file, asked for as a range so that a
 * multi-gigabyte video costs one small request. A server that ignores the range
 * is cut off once enough has arrived rather than read to the end. `onResponse`
 * sees the headers, where the size of the whole file is.
 */
export async function getBytes(url, length, options = {}) {
	const ranged = { ...options, headers: { Range: `bytes=0-${length - 1}`, ...options.headers } };
	return request(url, ranged, async (response) => {
		options.onResponse?.(response);
		const chunks = [];
		let received = 0;
		try {
			for await (const chunk of response.body ?? []) {
				chunks.push(Buffer.from(chunk));
				received += chunk.length;
				if (received >= length) break;
			}
		} catch (err) {
			if (options.signal?.aborted) throw err;
			throw noAnswer(`The connection to ${hostOf(url)} dropped part way through its answer: ${err.message}`);
		}
		return Buffer.concat(chunks).subarray(0, length);
	});
}

/**
 * A whole body, never more than `kind` allows. A declared Content-Length over
 * the limit is refused before a byte is read; a body without one (chunked, or
 * one that lies) is counted as it arrives and abandoned the moment it passes
 * the limit, so memory never holds more than the limit plus one chunk.
 */
async function readBody(response, url, options, kind) {
	const limit = bodyLimit(kind);
	const declared = declaredLength(response);
	if (declared != null && declared > limit) {
		response.body?.cancel().catch(() => {});
		throw new UserFacingError(`${hostOf(url)} ${oversizeMessage(kind, limit, declared)}.`);
	}

	// The headers arriving is not the end of it: a connection that drops while
	// the body is still coming rejects here, as a bare TypeError ("terminated")
	// that would otherwise read as a bug and, while recording live, end hours of
	// recording instead of being retried like any other network failure.
	const chunks = [];
	let received = 0;
	let over = false;
	try {
		for await (const chunk of response.body ?? []) {
			received += chunk.length;
			if (received > limit) {
				// Leaving the loop cancels the stream, which closes the connection.
				over = true;
				break;
			}
			chunks.push(chunk);
		}
	} catch (err) {
		if (options.signal?.aborted) throw err;
		if (err.name === 'TimeoutError') {
			throw noAnswer(`${hostOf(url)} did not finish answering within ${(options.timeout ?? DEFAULT_TIMEOUT_MS) / 1000}s.`);
		}
		throw noAnswer(`The connection to ${hostOf(url)} dropped part way through its answer: ${err.message}`);
	}
	if (over) throw new UserFacingError(`${hostOf(url)} ${oversizeMessage(kind, limit)}.`);
	return Buffer.concat(chunks, received);
}

async function readText(response, url, options, kind) {
	// What response.text() does: UTF-8, a byte-order mark dropped, bad bytes replaced.
	return new TextDecoder('utf-8').decode(await readBody(response, url, options, kind));
}

async function readJson(response, url, options = {}) {
	const text = await readText(response, url, options, 'json');
	try {
		return JSON.parse(text);
	} catch {
		throw new UserFacingError(`${hostOf(url)} did not return JSON.`);
	}
}

export async function getJson(url, options) {
	return request(url, options, (response) => readJson(response, url, options));
}

export async function postJson(url, payload, options = {}) {
	return request(
		url,
		{
			...options,
			method: 'POST',
			body: JSON.stringify(payload),
			// Not application/json: some APIs treat that as a cross-origin request
			// worth a preflight and answer differently. text/plain is what a browser
			// sends them, so it is what gets the expected response.
			headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...options.headers },
		},
		(response) => readJson(response, url, options)
	);
}
