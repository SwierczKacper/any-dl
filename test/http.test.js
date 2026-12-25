import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { getJson, getText, postJson, requestSignal, USER_AGENT } from '../src/http.js';

/**
 * A throwaway server on loopback. Nothing here touches the network in the sense
 * that matters — no test may contact a real site — but the failure modes worth
 * covering (a bad status, a body that is not JSON, a request that never
 * answers) only exist over a real socket.
 */
async function withServer(handler, run) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;

	try {
		return await run(base);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

test('getText returns the body', async () => {
	const text = await withServer(
		(req, res) => res.end('#EXTM3U\n'),
		(base) => getText(`${base}/master.m3u8`)
	);
	assert.equal(text, '#EXTM3U\n');
});

test('a connection dropped part way through the body is a user-facing error, not a bare TypeError', async () => {
	// Headers promise 1000 bytes; the socket goes after eight. fetch() resolves on
	// the headers, so this only surfaces while reading the body.
	const error = await withServer(
		(req, res) => {
			res.writeHead(200, { 'Content-Length': '1000' });
			res.write('#EXTM3U\n');
			setTimeout(() => res.socket.destroy(), 20);
		},
		(base) =>
			getText(`${base}/live.m3u8`).then(
				() => null,
				(err) => err
			)
	);
	assert.equal(error?.name, 'UserFacingError');
	assert.match(error.message, /dropped part way through/);
});

test('a body cut short because the caller aborted stays an abort, not a network failure', async () => {
	const controller = new AbortController();
	const error = await withServer(
		(req, res) => {
			res.writeHead(200, { 'Content-Length': '1000' });
			res.write('#EXTM3U\n');
			setTimeout(() => controller.abort(), 20);
		},
		(base) =>
			getText(`${base}/live.m3u8`, { signal: controller.signal }).then(
				() => null,
				(err) => err
			)
	);
	assert.ok(error);
	assert.notEqual(error.name, 'UserFacingError');
});

test('requests carry a browser user-agent', async () => {
	const seen = await withServer(
		(req, res) => res.end(req.headers['user-agent']),
		(base) => getText(base)
	);
	assert.equal(seen, USER_AGENT);
	// The one thing this string must never say: Cloudflare rejects it outright.
	assert.doesNotMatch(seen, /HeadlessChrome/);
});

test('a failed status becomes a user-facing error carrying the code', async () => {
	await withServer(
		(req, res) => {
			res.statusCode = 403;
			res.end('nope');
		},
		async (base) => {
			const error = await getText(base).then(
				() => null,
				(err) => err
			);
			assert.match(error.message, /HTTP 403/);
			assert.equal(error.status, 403);
			assert.equal(error.name, 'UserFacingError');
		}
	);
});

test('a hint is passed through to the failure', async () => {
	await withServer(
		(req, res) => {
			res.statusCode = 404;
			res.end('gone');
		},
		async (base) => {
			const error = await getText(base, { hint: 'It was probably pruned.' }).then(
				() => null,
				(err) => err
			);
			assert.equal(error.hint, 'It was probably pruned.');
		}
	);
});

test('getJson parses the body', async () => {
	const data = await withServer(
		(req, res) => res.end('{"ok":true}'),
		(base) => getJson(base)
	);
	assert.deepEqual(data, { ok: true });
});

test('a body that is not JSON says so rather than throwing a parse error', async () => {
	await withServer(
		(req, res) => res.end('<html>challenge</html>'),
		async (base) => {
			await assert.rejects(getJson(base), /did not return JSON/);
		}
	);
});

test('postJson sends the payload as a text/plain body', async () => {
	const echoed = await withServer(
		(req, res) => {
			let body = '';
			req.on('data', (chunk) => {
				body += chunk;
			});
			req.on('end', () => res.end(JSON.stringify({ method: req.method, type: req.headers['content-type'], body })));
		},
		(base) => postJson(base, { query: '{ me }' })
	);

	assert.equal(echoed.method, 'POST');
	assert.equal(echoed.type, 'text/plain;charset=UTF-8');
	assert.deepEqual(JSON.parse(echoed.body), { query: '{ me }' });
});

test('extra headers reach the server', async () => {
	const seen = await withServer(
		(req, res) => res.end(JSON.stringify({ id: req.headers['client-id'] ?? null })),
		(base) => postJson(base, {}, { headers: { 'Client-ID': 'abc123' } })
	);
	assert.equal(seen.id, 'abc123');
});

test('a server that never answers times out instead of hanging', async () => {
	await withServer(
		() => {
			// Deliberately no response.
		},
		async (base) => {
			await assert.rejects(getText(base, { timeout: 150 }), /did not respond within/);
		}
	);
});

test('an unreachable host is reported by name', async () => {
	// Port 1 on loopback: nothing listens there, so the connection is refused
	// immediately rather than waiting for a timeout.
	await assert.rejects(getText('http://127.0.0.1:1/'), /Could not reach 127\.0\.0\.1/);
});

/** Run `body` as on Node 18.0-18.16, where AbortSignal.any does not exist. */
async function withoutAbortSignalAny(body) {
	const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
	Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
	try {
		return await body();
	} finally {
		if (original) Object.defineProperty(AbortSignal, 'any', original);
		else delete AbortSignal.any;
	}
}

test('without AbortSignal.any, a request that can be interrupted still times out', { timeout: 5_000 }, async () => {
	await withoutAbortSignalAny(() =>
		withServer(
			() => {
				// Deliberately no response.
			},
			async (base) => {
				const controller = new AbortController();
				await assert.rejects(getText(base, { timeout: 150, signal: controller.signal }), /did not respond within/);
			}
		)
	);
});

test('without AbortSignal.any, a body that stalls still times out', { timeout: 5_000 }, async () => {
	await withoutAbortSignalAny(() =>
		withServer(
			(req, res) => {
				res.writeHead(200, { 'Content-Length': '1000' });
				res.write('#EXTM3U\n');
			},
			async (base) => {
				const controller = new AbortController();
				await assert.rejects(getText(base, { timeout: 150, signal: controller.signal }), /did not finish answering within/);
			}
		)
	);
});

test('without AbortSignal.any, Ctrl+C still ends a request that is waiting', { timeout: 5_000 }, async () => {
	await withoutAbortSignalAny(() =>
		withServer(
			() => {},
			async (base) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), 50);
				const error = await getText(base, { timeout: 30_000, signal: controller.signal }).then(
					() => null,
					(err) => err
				);
				assert.ok(error);
				assert.notEqual(error.name, 'UserFacingError', 'an abort, not a network failure');
			}
		)
	);
});

test('without AbortSignal.any, many requests leave no listeners on the long-lived signal', async () => {
	await withoutAbortSignalAny(() =>
		withServer(
			(req, res) => (req.url === '/bad' ? ((res.statusCode = 500), res.end()) : res.end('{"ok":true}')),
			async (base) => {
				const controller = new AbortController();
				const warnings = [];
				const onWarning = (warning) => warnings.push(warning);
				process.on('warning', onWarning);
				try {
					for (let i = 0; i < 60; i += 1) {
						await getText(`${base}/text`, { signal: controller.signal });
						await getJson(`${base}/json`, { signal: controller.signal });
						await postJson(`${base}/post`, {}, { signal: controller.signal });
						await assert.rejects(getText(`${base}/bad`, { signal: controller.signal }), /HTTP 500/);
					}
					assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
				} finally {
					process.off('warning', onWarning);
				}
				assert.deepEqual(
					warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning'),
					[]
				);
			}
		)
	);
});

test('requestSignal joins by hand: either source aborts, and release takes both listeners off', () => {
	const caller = new AbortController();
	const joined = requestSignal(60_000, caller.signal, null);
	assert.equal(getEventListeners(caller.signal, 'abort').length, 1);
	joined.release();
	assert.equal(getEventListeners(caller.signal, 'abort').length, 0);

	const second = requestSignal(60_000, caller.signal, null);
	caller.abort();
	assert.ok(second.signal.aborted);
	assert.equal(second.signal.reason, caller.signal.reason);
	assert.equal(getEventListeners(caller.signal, 'abort').length, 0, 'an abort takes its own listeners off');

	const already = requestSignal(60_000, caller.signal, null);
	assert.ok(already.signal.aborted, 'a signal aborted before the request aborts it at once');
});

test('requestSignal joins by hand: the timeout aborts with a TimeoutError', async () => {
	const caller = new AbortController();
	const { signal, release } = requestSignal(30, caller.signal, null);
	// AbortSignal.timeout does not hold the process open; this does, meanwhile.
	const keepAlive = setTimeout(() => {}, 5_000);
	await new Promise((resolve) => signal.addEventListener('abort', resolve));
	clearTimeout(keepAlive);
	assert.equal(signal.reason.name, 'TimeoutError');
	assert.equal(caller.signal.aborted, false);
	assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
	release();
});
