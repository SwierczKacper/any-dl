// A local HTTP server that misbehaves on request, for the network-fault tests.
//
// It plays a CDN that is having a bad day: every path can be given a list of
// faults, consumed one per request (the last one repeats), so a test can say
// "segment 3 fails twice with a 503, then answers" and watch what the tool
// does. Nothing leaves 127.0.0.1.
//
// Kept in scripts/ rather than test/: the test runner executes every file under
// test/ as a test file.
//
//   const site = await startFaultServer({ '/0.ts': body });
//   site.fault('/1.ts', { status: 503, headers: { 'Retry-After': '1' } }, { stallAfter: 10 });
//   site.url('/1.ts');  site.hits('/1.ts');  await site.close();
//
// A fault is an object; every field is optional and they combine:
//   delay        ms to wait before sending anything (headers included)
//   status       response status (default 200)
//   headers      extra response headers
//   body         Buffer or string to send instead of the route's content
//   contentType  Content-Type header (default application/octet-stream)
//   redirect     a path (or URL) to answer 302 with
//   stallAfter   send this many bytes of the body, then nothing, forever
//   closeAfter   send this many bytes of the body, then destroy the socket
//   short        declare the full Content-Length but send only this many bytes,
//                then end the connection cleanly
//   extra        bytes sent after the declared body (raw socket)
//   garbage      answer with bytes that are not HTTP at all, then close
//   hold         keep the request open until site.release(path) is called
//   ignoreRange  answer a Range request with the whole body and a 200
//   declare      announce this Content-Length instead of the real one, send
//                the body, then nothing more (a client should refuse up front)
//   endless      send the body (or 64 KB of filler) over and over, chunked
//                with no Content-Length, until the client hangs up; what went
//                out is counted in site.sent(path)
//   handle       (request, response) => void, for anything else
import { createServer } from 'node:http';
import net from 'node:net';

const OCTETS = 'application/octet-stream';

export async function startFaultServer(routes = {}) {
	const content = new Map(Object.entries(routes));
	const faults = new Map();
	const log = [];
	const held = new Map();
	const sockets = new Set();
	const timers = new Set();
	const sentBytes = new Map();

	const later = (ms, fn) => {
		const timer = setTimeout(() => {
			timers.delete(timer);
			fn();
		}, ms);
		timers.add(timer);
	};

	function nextFault(path) {
		const list = faults.get(path);
		if (!list || list.length === 0) return {};
		return list.length > 1 ? list.shift() : list[0];
	}

	function contentOf(path) {
		const value = content.get(path);
		return typeof value === 'function' ? value(hits(path)) : value;
	}

	function hits(path) {
		return log.filter((entry) => entry.path === path).length;
	}

	function respond(request, response, path, fault) {
		if (fault.handle) return fault.handle(request, response);

		if (fault.garbage) {
			request.socket.end(Buffer.from('\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03 not http at all', 'latin1'));
			return undefined;
		}

		if (fault.redirect) {
			response.writeHead(302, { Location: fault.redirect });
			return response.end();
		}

		let body = fault.body ?? contentOf(path);
		if (body == null && fault.status == null && !fault.endless) {
			response.writeHead(404);
			return response.end();
		}
		body = Buffer.from(body ?? '');
		let status = fault.status ?? 200;
		const headers = { 'Content-Type': fault.contentType ?? OCTETS, 'Accept-Ranges': 'bytes', ...fault.headers };

		// Ranges are honoured, as a CDN does, so a client reconnecting part way
		// (ffmpeg with -reconnect) carries on rather than starting again.
		const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
		if (range && status === 200 && !fault.ignoreRange) {
			const start = Number(range[1]);
			const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
			headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
			body = body.subarray(start, end + 1);
			status = 206;
		}

		if (fault.endless) {
			const chunk = body.length > 0 ? body : Buffer.alloc(64 * 1024, 'x');
			delete headers['Content-Length'];
			response.writeHead(status, headers);
			const pump = () => {
				while (!response.destroyed && !response.writableEnded) {
					sentBytes.set(path, (sentBytes.get(path) ?? 0) + chunk.length);
					if (!response.write(chunk)) return response.once('drain', pump);
				}
				return undefined;
			};
			response.on('error', () => {});
			pump();
			return undefined;
		}

		if (fault.declare != null) {
			response.writeHead(status, { ...headers, 'Content-Length': fault.declare });
			response.write(body);
			return undefined; // and nothing more
		}

		if (fault.extra != null) {
			const raw = Buffer.concat([
				Buffer.from(`HTTP/1.1 ${status} OK\r\nContent-Type: ${headers['Content-Type']}\r\nContent-Length: ${body.length}\r\n\r\n`),
				body,
				Buffer.from(fault.extra),
			]);
			request.socket.end(raw);
			return undefined;
		}

		response.writeHead(status, { ...headers, 'Content-Length': body.length });

		if (fault.hold) {
			response.flushHeaders();
			held.set(path, () => response.end(body));
			return undefined;
		}
		if (fault.stallAfter != null) {
			response.write(body.subarray(0, fault.stallAfter));
			return undefined; // and never another byte
		}
		if (fault.closeAfter != null) {
			response.write(body.subarray(0, fault.closeAfter), () => later(20, () => request.socket.destroy()));
			return undefined;
		}
		if (fault.short != null) {
			response.write(body.subarray(0, fault.short), () => later(20, () => request.socket.end()));
			return undefined;
		}
		return response.end(body);
	}

	const server = createServer((request, response) => {
		const path = new URL(request.url, 'http://x').pathname;
		log.push({ path, at: Date.now(), method: request.method, range: request.headers.range ?? null });
		const fault = nextFault(path);
		if (fault.delay) later(fault.delay, () => respond(request, response, path, fault));
		else respond(request, response, path, fault);
	});
	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;

	return {
		base,
		url: (path) => `${base}${path}`,
		/** Replace a path's content (a value, or a function of how many times it was asked for). */
		set(path, value) {
			content.set(path, value);
		},
		/** Queue faults for a path, one per request; the last one keeps applying. */
		fault(path, ...list) {
			faults.set(path, list);
		},
		clear(path) {
			faults.delete(path);
		},
		hits,
		log,
		/** Body bytes handed to the socket for a path by `endless`. */
		sent: (path) => sentBytes.get(path) ?? 0,
		release(path) {
			held.get(path)?.();
			held.delete(path);
		},
		async close() {
			for (const timer of timers) clearTimeout(timer);
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

/** An address on 127.0.0.1 where nothing is listening: connections are refused. */
export async function refusedUrl(path = '/') {
	const probe = net.createServer();
	await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const { port } = probe.address();
	await new Promise((resolve) => probe.close(resolve));
	return `http://127.0.0.1:${port}${path}`;
}
