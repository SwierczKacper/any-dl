import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { downloadSegments } from '../src/downloader.js';

/**
 * Served from a local server rather than a stubbed fetch: ordering, retries and
 * resuming are all about what really happens over a socket, and a stub that
 * resolves immediately would hide the very interleaving these tests are for.
 * Nothing here leaves the machine.
 */
async function withServer(handler, run) {
	const requests = [];
	const server = createServer((request, response) => {
		requests.push(request.url);
		handler(request, response, requests);
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-test-'));

	try {
		return await run({ base, directory, requests });
	} finally {
		// A request left hanging on purpose would otherwise hold close() open.
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
	}
}

/** Segment n is a buffer of `n` repeated, so the written order is readable. */
function makeSegments(base, count) {
	return Array.from({ length: count }, (_, index) => ({
		index,
		url: `${base}/${index}.ts`,
		seconds: 10,
		start: index * 10,
	}));
}

function bodyFor(index) {
	return Buffer.alloc(64, String(index % 10));
}

test('downloadSegments writes segments in order despite fetching them at once', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			// Earlier segments answer slowest, so anything writing on arrival rather
			// than in order would produce a scrambled file.
			setTimeout(() => response.end(bodyFor(index)), (12 - index) * 8);
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 12);

			const result = await downloadSegments({ segments, target, concurrency: 6 });

			const written = await readFile(target);
			const expected = Buffer.concat(segments.map((segment) => bodyFor(segment.index)));
			assert.deepEqual(written, expected);
			assert.equal(result.completed, 12);
			assert.equal(result.bytes, expected.length);
			assert.equal(result.seconds, 120);
			assert.equal(result.interrupted, false);
		}
	);
});

test('downloadSegments retries a segment that fails, without losing its place', async () => {
	let failures = 0;
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			if (index === 2 && failures < 2) {
				failures += 1;
				response.statusCode = 500;
				response.end('nope');
				return;
			}
			response.end(bodyFor(index));
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 5);

			const result = await downloadSegments({ segments, target, concurrency: 3 });

			assert.equal(failures, 2);
			assert.equal(result.completed, 5);
			assert.deepEqual(await readFile(target), Buffer.concat(segments.map((s) => bodyFor(s.index))));
		}
	);
});

test('downloadSegments does not count bytes from an attempt it threw away', async () => {
	let dropped = false;
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			if (index === 1 && !dropped) {
				// Half a segment, then the connection dies — the retry must not leave
				// those bytes on the total, or progress overshoots the real size.
				dropped = true;
				response.write(Buffer.alloc(32, '1'));
				response.socket.destroy();
				return;
			}
			response.end(bodyFor(index));
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 3);
			const updates = [];

			const result = await downloadSegments({
				segments,
				target,
				concurrency: 1,
				onProgress: (stats) => updates.push(stats),
			});

			assert.equal(dropped, true);
			assert.equal(result.bytes, 192);
			// The reported total ends where the file does, despite the abandoned half.
			assert.equal(updates.at(-1).bytes, 192);
		}
	);
});

test('downloadSegments leaves a resumable partial when a segment cannot be fetched', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			if (index === 3) {
				response.statusCode = 404;
				response.end('gone');
				return;
			}
			response.end(bodyFor(index));
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 6);

			await assert.rejects(
				() => downloadSegments({ segments, target, concurrency: 2 }),
				/Could not fetch part 4 of 6/
			);

			// Everything before the failure is on disk, and the state names it.
			const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
			assert.equal(state.offsets.length, 3);
			assert.equal((await stat(target)).size, state.offsets.at(-1));
		}
	);
});

test('downloadSegments resumes where it stopped instead of starting again', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			response.end(bodyFor(index));
		},
		async ({ base, directory, requests }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 8);

			// Stand in for an interrupted run: the first three segments, and a state
			// file describing exactly them.
			const partial = Buffer.concat([0, 1, 2].map(bodyFor));
			await writeFile(target, partial);
			await writeFile(
				`${target}.state`,
				JSON.stringify({ version: 2, signature: `8:80:/0.ts`, offsets: [64, 128, 192] })
			);

			const result = await downloadSegments({ segments, target, totalSeconds: 80, concurrency: 4 });

			assert.equal(result.resumedFrom, 3);
			assert.deepEqual(requests.sort(), ['/3.ts', '/4.ts', '/5.ts', '/6.ts', '/7.ts']);
			assert.deepEqual(await readFile(target), Buffer.concat(segments.map((s) => bodyFor(s.index))));
			assert.equal(result.seconds, 80);
		}
	);
});

test('downloadSegments starts over when the partial belongs to a different video', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			response.end(bodyFor(index));
		},
		async ({ base, directory, requests }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 4);

			await writeFile(target, Buffer.alloc(999, 'x'));
			await writeFile(
				`${target}.state`,
				JSON.stringify({ version: 2, signature: 'something-else', offsets: [500, 999] })
			);

			const result = await downloadSegments({ segments, target, concurrency: 2 });

			assert.equal(result.resumedFrom, 0);
			assert.equal(requests.length, 4);
			assert.deepEqual(await readFile(target), Buffer.concat(segments.map((s) => bodyFor(s.index))));
		}
	);
});

test('downloadSegments truncates a partial that ran ahead of its recorded state', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			response.end(bodyFor(index));
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 4);
			const clean = Buffer.concat([0, 1].map(bodyFor));

			// A crash between writing data and recording it: the file holds part of a
			// third segment the state does not know about.
			await writeFile(target, Buffer.concat([clean, Buffer.alloc(20, 'z')]));
			await writeFile(
				`${target}.state`,
				JSON.stringify({ version: 2, signature: '4:40:/0.ts', offsets: [64, 128] })
			);

			await downloadSegments({ segments, target, totalSeconds: 40, concurrency: 2 });

			assert.deepEqual(await readFile(target), Buffer.concat(segments.map((s) => bodyFor(s.index))));
		}
	);
});

test('downloadSegments steps back to a boundary when the file is shorter than the record', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			response.end(bodyFor(index));
		},
		async ({ base, directory, requests }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 6);

			// A disk that filled up: the writes for segments 2 and 3 never landed, but
			// the record naming them did. Losing everything here would throw away the
			// two segments that are genuinely on disk.
			await writeFile(target, Buffer.concat([0, 1].map(bodyFor)));
			await writeFile(
				`${target}.state`,
				JSON.stringify({ version: 2, signature: '6:60:/0.ts', offsets: [64, 128, 192, 256] })
			);

			const result = await downloadSegments({ segments, target, totalSeconds: 60, concurrency: 2 });

			assert.equal(result.resumedFrom, 2, 'should keep the two segments the file really holds');
			assert.deepEqual(requests.sort(), ['/2.ts', '/3.ts', '/4.ts', '/5.ts']);
			assert.deepEqual(await readFile(target), Buffer.concat(segments.map((s) => bodyFor(s.index))));
		}
	);
});

test('downloadSegments keeps the record of a finished fetch, so a run stopped while combining needs no refetch', async () => {
	let requests = 0;
	await withServer(
		(request, response) => {
			requests += 1;
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			response.end(bodyFor(index));
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 3);
			await downloadSegments({ segments, target, concurrency: 2 });

			const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
			assert.deepEqual(state.offsets, [64, 128, 192], 'every segment, and nothing past the file');
			assert.equal(requests, 3);

			const again = await downloadSegments({ segments, target, concurrency: 2 });
			assert.equal(requests, 3, 'nothing fetched the second time');
			assert.deepEqual(again, { bytes: 192, seconds: 30, completed: 3, interrupted: false, resumedFrom: 3, target, offsets: [64, 128, 192] });
			assert.equal((await stat(target)).size, 192);
		}
	);
});

test('downloadSegments reports progress that grows monotonically', async () => {
	await withServer(
		(request, response) => {
			const index = Number(request.url.match(/(\d+)\.ts/)[1]);
			setTimeout(() => response.end(bodyFor(index)), (8 - index) * 5);
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const updates = [];

			await downloadSegments({
				segments: makeSegments(base, 8),
				target,
				concurrency: 4,
				onProgress: (stats) => updates.push(stats),
			});

			// At least one update per segment, and more than that while a segment is
			// still arriving — a ten-second segment on a slow line must not leave the
			// display frozen until it lands.
			assert.ok(updates.length >= 8, `expected frequent updates, got ${updates.length}`);

			for (let i = 1; i < updates.length; i += 1) {
				assert.ok(updates[i].seconds >= updates[i - 1].seconds, 'seconds must not go backwards');
				assert.ok(updates[i].bytes >= updates[i - 1].bytes, 'bytes must not go backwards');
			}

			assert.equal(updates.at(-1).seconds, 80);
			assert.equal(updates.at(-1).ratio, 1);
		}
	);
});

test('writeFailure turns a full disk into advice about the space it needs', async () => {
	const { writeFailure } = await import('../src/downloader.js');
	const error = writeFailure(Object.assign(new Error('no space'), { code: 'ENOSPC' }));
	assert.equal(error.name, 'UserFacingError');
	assert.equal(error.message, 'The disk is full.');
	assert.match(error.hint, /twice the final size/);
});

test('writeFailure explains ENOMEM, which WSL gives for Windows drives under memory pressure', async () => {
	const { writeFailure } = await import('../src/downloader.js');
	const error = writeFailure(Object.assign(new Error('nomem'), { code: 'ENOMEM' }));
	assert.equal(error.name, 'UserFacingError');
	assert.match(error.message, /ran out of memory/);
	assert.match(error.hint, /run the same command again/);
});

test('writeFailure names any other errno and still says the download can continue', async () => {
	const { writeFailure } = await import('../src/downloader.js');
	const error = writeFailure(Object.assign(new Error('io'), { code: 'EIO' }));
	assert.equal(error.name, 'UserFacingError');
	assert.match(error.message, /EIO/);
	assert.match(error.hint, /continues from there/);
});

test('downloadSegments reports a failed write instead of crashing on the stream error', async () => {
	const fs = await import('node:fs');
	const { syncBuiltinESMExports } = await import('node:module');
	const { Writable } = await import('node:stream');
	const original = fs.default.createWriteStream;
	// A file system that refuses every write, as 9p does under memory pressure.
	// The stream also emits 'error', which used to kill the process outright.
	fs.default.createWriteStream = () =>
		new Writable({
			write(_chunk, _encoding, callback) {
				callback(Object.assign(new Error('ENOMEM: not enough memory, write'), { code: 'ENOMEM' }));
			},
		});
	syncBuiltinESMExports();

	try {
		await withServer(
			(request, response) => response.end(bodyFor(1)),
			async ({ base, directory }) => {
				await assert.rejects(
					downloadSegments({ segments: makeSegments(base, 6), target: join(directory, 'out.ts'), concurrency: 3 }),
					(error) => error.name === 'UserFacingError' && /ran out of memory/.test(error.message)
				);
			}
		);
	} finally {
		fs.default.createWriteStream = original;
		syncBuiltinESMExports();
	}
});

// Fragmented MP4 (CMAF): an init segment, then fragments. The init stands in as
// a short buffer of 'I' so the layout of the written file is readable.
const INIT_BODY = Buffer.from('IIIIIIII-ftyp-moov');

function fmp4Server({ hangIndex = null, initStatus = 200, honourRange = true } = {}) {
	return (request, response) => {
		if (request.url.startsWith('/init')) {
			if (initStatus !== 200) {
				response.statusCode = initStatus;
				response.end('no');
				return;
			}
			response.end(INIT_BODY);
			return;
		}
		if (request.url.startsWith('/packed')) {
			// The init segment as bytes 4..(4+len) of a larger file.
			const file = Buffer.concat([Buffer.from('JUNK'), INIT_BODY, Buffer.from('MORE')]);
			const match = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '');
			if (honourRange && match) {
				response.statusCode = 206;
				response.end(file.subarray(Number(match[1]), Number(match[2]) + 1));
				return;
			}
			response.end(file);
			return;
		}
		const index = Number(request.url.match(/(\d+)\.mp4/)[1]);
		// Never answered: the run is stopped while waiting, as Ctrl+C would.
		if (index === hangIndex) return;
		// Earlier fragments answer slowest, so writing on arrival would scramble.
		setTimeout(() => response.end(bodyFor(index)), (8 - index) * 4);
	};
}

function makeFragments(base, count) {
	return Array.from({ length: count }, (_, index) => ({
		index,
		url: `${base}/${index}.mp4`,
		seconds: 10,
		start: index * 10,
	}));
}

const expectedFmp4 = (count) => Buffer.concat([INIT_BODY, ...Array.from({ length: count }, (_, i) => bodyFor(i))]);

test('downloadSegments writes the init segment first, then the fragments in order', async () => {
	await withServer(fmp4Server(), async ({ base, directory, requests }) => {
		const target = join(directory, 'out.mp4.part');
		const result = await downloadSegments({
			segments: makeFragments(base, 6),
			target,
			init: { url: `${base}/init-0.mp4`, byteRange: null },
			concurrency: 4,
		});

		assert.deepEqual(await readFile(target), expectedFmp4(6));
		assert.equal(result.bytes, expectedFmp4(6).length);
		assert.equal(result.completed, 6);
		assert.equal(result.seconds, 60);
		// The init is fetched before any fragment, once.
		assert.equal(requests[0], '/init-0.mp4');
		assert.equal(requests.filter((url) => url.startsWith('/init')).length, 1);
	});
});

test('downloadSegments records the format and resumes a fragmented MP4 without a second init', async () => {
	const controller = new AbortController();
	const serve = fmp4Server({ hangIndex: 3 });
	const stopAtFourth = (request, response) => {
		serve(request, response);
		// One connection writes each fragment before asking for the next, so the
		// request for the fourth means three are on disk. Stopping on a timer
		// instead lost the race on a loaded machine.
		if (request.url.endsWith('/3.mp4')) controller.abort();
	};
	await withServer(stopAtFourth, async ({ base, directory }) => {
		const target = join(directory, 'out.mp4.part');
		const segments = makeFragments(base, 6);
		const init = { url: `${base}/init-0.mp4`, byteRange: null };

		const stopped = await downloadSegments({ segments, target, init, concurrency: 1, signal: controller.signal });
		assert.equal(stopped.interrupted, true);
		assert.equal(stopped.completed, 3);
		assert.equal((await stat(target)).size, INIT_BODY.length + 64 * 3);

		const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
		assert.equal(state.format, 'fmp4');
		assert.equal(state.headerBytes, INIT_BODY.length);
		// Every offset is measured past the init, so none can name a file without it.
		assert.deepEqual(state.offsets, [1, 2, 3].map((n) => INIT_BODY.length + 64 * n));
	});

	await withServer(fmp4Server(), async ({ base, directory, requests }) => {
		const target = join(directory, 'out.mp4.part');
		const segments = makeFragments(base, 6);
		const init = { url: `${base}/init-0.mp4`, byteRange: null };
		await writeFile(target, Buffer.concat([INIT_BODY, bodyFor(0), bodyFor(1), bodyFor(2)]));
		await writeFile(
			`${target}.state`,
			JSON.stringify({
				version: 2,
				signature: `6:60:/0.mp4`,
				format: 'fmp4',
				headerBytes: INIT_BODY.length,
				offsets: [1, 2, 3].map((n) => INIT_BODY.length + 64 * n),
			})
		);

		const result = await downloadSegments({ segments, target, init, concurrency: 2 });

		assert.equal(result.resumedFrom, 3);
		assert.deepEqual(requests.sort(), ['/3.mp4', '/4.mp4', '/5.mp4', '/init-0.mp4']);
		assert.deepEqual(await readFile(target), expectedFmp4(6));
	});
});

test('downloadSegments starts a fragmented MP4 over when the partial does not begin with its init', async () => {
	await withServer(fmp4Server(), async ({ base, directory, requests }) => {
		const target = join(directory, 'out.mp4.part');
		const segments = makeFragments(base, 4);
		const offsets = [1, 2].map((n) => INIT_BODY.length + 64 * n);
		// Same length as a real partial, but the first bytes are not this init.
		await writeFile(target, Buffer.concat([Buffer.alloc(INIT_BODY.length, 'X'), bodyFor(0), bodyFor(1)]));
		await writeFile(
			`${target}.state`,
			JSON.stringify({ version: 2, signature: '4:40:/0.mp4', format: 'fmp4', headerBytes: INIT_BODY.length, offsets })
		);

		const result = await downloadSegments({ segments, target, init: { url: `${base}/init-0.mp4` }, concurrency: 2 });

		assert.equal(result.resumedFrom, 0);
		assert.equal(requests.filter((url) => url.endsWith('.mp4') && !url.startsWith('/init')).length, 4);
		assert.deepEqual(await readFile(target), expectedFmp4(4));
	});
});

test('downloadSegments never extends a TS partial with fragmented MP4, or the reverse', async () => {
	await withServer(fmp4Server(), async ({ base, directory }) => {
		const target = join(directory, 'out.mp4.part');
		const segments = makeFragments(base, 3);
		// A record from a TS run (no format field, as older versions wrote it).
		await writeFile(target, Buffer.concat([bodyFor(0), bodyFor(1)]));
		await writeFile(`${target}.state`, JSON.stringify({ version: 2, signature: '3:30:/0.mp4', offsets: [64, 128] }));

		const result = await downloadSegments({ segments, target, init: { url: `${base}/init-0.mp4` } });
		assert.equal(result.resumedFrom, 0);
		assert.deepEqual(await readFile(target), expectedFmp4(3));
	});

	await withServer(
		(request, response) => response.end(bodyFor(Number(request.url.match(/(\d+)\.ts/)[1]))),
		async ({ base, directory }) => {
			const target = join(directory, 'out.ts');
			const segments = makeSegments(base, 3);
			await writeFile(target, Buffer.concat([INIT_BODY, bodyFor(0)]));
			await writeFile(
				`${target}.state`,
				JSON.stringify({ version: 2, signature: '3:30:/0.ts', format: 'fmp4', headerBytes: INIT_BODY.length, offsets: [INIT_BODY.length + 64] })
			);

			const result = await downloadSegments({ segments, target });
			assert.equal(result.resumedFrom, 0);
			assert.deepEqual(await readFile(target), Buffer.concat([0, 1, 2].map(bodyFor)));
		}
	);
});

test('downloadSegments still resumes a TS partial recorded before formats were tracked', async () => {
	await withServer(
		(request, response) => response.end(bodyFor(Number(request.url.match(/(\d+)\.ts/)[1]))),
		async ({ base, directory, requests }) => {
			const target = join(directory, 'out.ts');
			await writeFile(target, Buffer.concat([0, 1].map(bodyFor)));
			await writeFile(`${target}.state`, JSON.stringify({ version: 2, signature: '4:40:/0.ts', offsets: [64, 128] }));

			const result = await downloadSegments({ segments: makeSegments(base, 4), target });

			assert.equal(result.resumedFrom, 2);
			assert.deepEqual(requests.sort(), ['/2.ts', '/3.ts']);
			// Rewritten in the current shape, ready for the remux that follows.
			const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
			assert.equal(state.format, 'ts');
			assert.deepEqual(state.offsets, [64, 128, 192, 256]);
		}
	);
});

test('downloadSegments fetches an init segment given as a byte range', async () => {
	for (const honourRange of [true, false]) {
		await withServer(fmp4Server({ honourRange }), async ({ base, directory }) => {
			const target = join(directory, 'out.mp4.part');
			await downloadSegments({
				segments: makeFragments(base, 2),
				target,
				init: { url: `${base}/packed.mp4`, byteRange: { offset: 4, length: INIT_BODY.length } },
			});
			assert.deepEqual(await readFile(target), expectedFmp4(2), `honourRange=${honourRange}`);
		});
	}
});

test('downloadSegments joins pieces under a new init segment when it is the same one', async () => {
	const server = fmp4Server();
	const other = (request, response) => (request.url === '/init-9.mp4' ? response.end('another codec') : server(request, response));
	await withServer(other, async ({ base, directory, requests }) => {
		const under = (name, from) => makeFragments(base, 4).map((segment) => (segment.index < from ? segment : { ...segment, start: segment.start + 0.4, init: { url: `${base}/${name}`, byteRange: null } }));
		const init = { url: `${base}/init-0.mp4`, byteRange: null };
		const target = join(directory, 'out.mp4.part');
		await downloadSegments({ segments: under('init-1.mp4', 2), target, init });
		assert.deepEqual(await readFile(target), expectedFmp4(4));
		assert.equal(requests.filter((url) => url === '/init-1.mp4').length, 1);

		const mixed = join(directory, 'mixed.mp4.part');
		await assert.rejects(() => downloadSegments({ segments: under('init-9.mp4', 2), target: mixed, init }), (error) => {
			assert.match(error.message, /changes its format at 00:00:20/);
			assert.match(error.hint, /--to 00:00:20\.399, begin the other with --from 00:00:20\.401/);
			return true;
		});
		await assert.rejects(() => stat(mixed), { code: 'ENOENT' });
		// A range wholly on the other side needs only that one.
		requests.length = 0;
		await downloadSegments({ segments: under('init-9.mp4', 2).slice(2), target: mixed, init });
		assert.equal((await readFile(mixed)).subarray(0, 13).toString(), 'another codec');
		assert.ok(!requests.includes('/init-0.mp4'));
	});
});

test('downloadSegments explains a missing init segment and writes nothing', async () => {
	await withServer(fmp4Server({ initStatus: 404 }), async ({ base, directory, requests }) => {
		const target = join(directory, 'out.mp4.part');
		await assert.rejects(
			() => downloadSegments({ segments: makeFragments(base, 2), target, init: { url: `${base}/init-0.mp4` } }),
			(error) => error.name === 'UserFacingError' && /initialisation segment/.test(error.message)
		);
		assert.equal(requests.filter((url) => !url.startsWith('/init')).length, 0);
		await assert.rejects(() => stat(target), { code: 'ENOENT' });
	});
});

// --- Regressions the resume logic must keep covered ---------------------------

const plainServer = (request, response) => response.end(bodyFor(Number(request.url.match(/(\d+)\.ts/)[1])));

test('downloadSegments resumes although the segment URLs carry a new signature', async () => {
	await withServer(plainServer, async ({ base, directory, requests }) => {
		const target = join(directory, 'out.ts');
		// Both sites sign their URLs per session, so a re-run sees the same
		// segments under different query strings. Keying the partial on the URL
		// would mean it never matched itself and every resume started over.
		const signed = (sig) => makeSegments(base, 5).map((segment) => ({ ...segment, url: `${segment.url}?sig=${sig}` }));
		const controller = new AbortController();
		const first = await downloadSegments({
			segments: signed('aaa'),
			target,
			concurrency: 1,
			signal: controller.signal,
			onProgress: (stats) => {
				if (stats.seconds >= 20) controller.abort();
			},
		});
		assert.equal(first.interrupted, true);
		assert.ok(first.completed >= 2);

		requests.length = 0;
		const result = await downloadSegments({ segments: signed('bbb'), target, concurrency: 2 });
		assert.equal(result.resumedFrom, first.completed);
		assert.ok(!requests.some((url) => url.startsWith('/0.ts')), 'the first segment was not fetched again');
		assert.deepEqual(await readFile(target), Buffer.concat([0, 1, 2, 3, 4].map(bodyFor)));
	});
});

test('a full disk part way through leaves the record behind the file, and the next run carries on', async () => {
	const fs = await import('node:fs');
	const { syncBuiltinESMExports } = await import('node:module');
	const { Writable } = await import('node:stream');
	const original = fs.default.createWriteStream;
	// Writes land for real until the "disk" fills after three segments.
	fs.default.createWriteStream = (path) => {
		let writes = 0;
		return new Writable({
			write(chunk, _encoding, callback) {
				writes += 1;
				if (writes > 3) return callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
				fs.appendFileSync(path, chunk);
				return callback();
			},
		});
	};
	syncBuiltinESMExports();

	await withServer(plainServer, async ({ base, directory, requests }) => {
		const target = join(directory, 'out.ts');
		const segments = makeSegments(base, 6);
		try {
			await assert.rejects(downloadSegments({ segments, target, concurrency: 1 }), (error) => {
				assert.equal(error.name, 'UserFacingError');
				assert.match(error.message, /disk is full/);
				assert.match(error.hint, /twice the final size/);
				return true;
			});
		} finally {
			fs.default.createWriteStream = original;
			syncBuiltinESMExports();
		}

		const state = JSON.parse(await readFile(`${target}.state`, 'utf8'));
		const size = (await stat(target)).size;
		assert.ok(state.offsets.at(-1) <= size, 'the record never names data the file lacks');
		assert.deepEqual(state.offsets, [64, 128, 192]);

		requests.length = 0;
		const result = await downloadSegments({ segments, target, concurrency: 2 });
		assert.equal(result.resumedFrom, 3);
		assert.deepEqual(requests.sort(), ['/3.ts', '/4.ts', '/5.ts']);
		assert.deepEqual(await readFile(target), Buffer.concat([0, 1, 2, 3, 4, 5].map(bodyFor)));
	});
});

test('downloadSegments has nothing to fetch when the record covers every segment', async () => {
	await withServer(plainServer, async ({ base, directory, requests }) => {
		const target = join(directory, 'out.ts');
		await writeFile(target, Buffer.concat([0, 1, 2].map(bodyFor)));
		await writeFile(`${target}.state`, JSON.stringify({ version: 2, signature: '3:30:/0.ts', offsets: [64, 128, 192] }));

		const result = await downloadSegments({ segments: makeSegments(base, 3), target });
		assert.deepEqual(result, { bytes: 192, seconds: 30, completed: 3, interrupted: false, resumedFrom: 3, target, offsets: [64, 128, 192] });
		assert.equal(requests.length, 0);
	});
});

test('downloadSegments ignores a record from another state version, or one with no offsets', async () => {
	for (const record of [
		{ version: 1, signature: '3:30:/0.ts', offsets: [64] },
		{ version: 2, signature: '3:30:/0.ts', offsets: [] },
	]) {
		await withServer(plainServer, async ({ base, directory, requests }) => {
			const target = join(directory, 'out.ts');
			await writeFile(target, bodyFor(0));
			await writeFile(`${target}.state`, JSON.stringify(record));
			const result = await downloadSegments({ segments: makeSegments(base, 3), target });
			assert.equal(result.resumedFrom, 0);
			assert.equal(requests.length, 3);
		});
	}
});

test('downloadSegments refuses an empty init segment, after retrying it like any other', async () => {
	process.env.ANY_DL_RETRY_DELAYS_MS = '1';
	try {
		await withServer(
			(request, response) => response.end(request.url.startsWith('/init') ? '' : bodyFor(0)),
			async ({ base, directory, requests }) => {
				await assert.rejects(
					downloadSegments({ segments: makeFragments(base, 2), target: join(directory, 'out.mp4.part'), init: { url: `${base}/init.mp4` } }),
					/initialisation segment: the server sent an empty segment/
				);
				assert.equal(requests.filter((url) => url.startsWith('/init')).length, 4);
			}
		);
	} finally {
		delete process.env.ANY_DL_RETRY_DELAYS_MS;
	}
});

test('Ctrl+C while the init segment is in flight leaves any partial exactly as it was', async () => {
	await withServer(
		() => {
			// Never answered.
		},
		async ({ base, directory }) => {
			const target = join(directory, 'out.mp4.part');
			await writeFile(target, 'earlier');
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 50);
			const result = await downloadSegments({
				segments: makeFragments(base, 2),
				target,
				init: { url: `${base}/init.mp4` },
				signal: controller.signal,
			});
			assert.equal(result.interrupted, true);
			assert.equal(result.completed, 0);
			assert.equal(await readFile(target, 'utf8'), 'earlier');
		}
	);
});

test('downloadSegments refuses an empty segment list', async () => {
	await assert.rejects(downloadSegments({ segments: [], target: join(tmpdir(), 'never') }), /no segments/);
});

test('discardPartial removes the pieces and their record, and minds neither being absent', async () => {
	const { discardPartial } = await import('../src/downloader.js');
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-test-'));
	try {
		const target = join(directory, 'out.ts');
		await writeFile(target, 'x');
		await writeFile(`${target}.state`, '{}');
		await discardPartial(target);
		await assert.rejects(stat(target), { code: 'ENOENT' });
		await assert.rejects(stat(`${target}.state`), { code: 'ENOENT' });
		await discardPartial(target);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a disk too full for the resume record keeps the previous one', { skip: process.platform !== 'linux' && 'needs /dev/full' }, async () => {
	const { rm, symlink } = await import('node:fs/promises');
	await withServer(plainServer, async ({ base, directory }) => {
		const target = join(directory, 'out.ts');
		const segments = makeSegments(base, 5);
		await writeFile(target, Buffer.concat([0, 1].map(bodyFor)));
		const record = JSON.stringify({ version: 2, signature: '5:50:/0.ts', offsets: [64, 128] });
		await writeFile(`${target}.state`, record);
		// Every write of the new record fails with a real ENOSPC.
		await symlink('/dev/full', `${target}.tmp`);
		await assert.rejects(downloadSegments({ segments, target, concurrency: 1 }), (error) => {
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /disk is full/);
			return true;
		});
		assert.equal(await readFile(`${target}.state`, 'utf8'), record);

		await rm(`${target}.tmp`);
		assert.equal((await downloadSegments({ segments, target })).resumedFrom, 2);
		assert.deepEqual(await readFile(target), Buffer.concat([0, 1, 2, 3, 4].map(bodyFor)));
	});
});

test('saves of the resume record that overlap do not trip over each other', async () => {
	// The interval between saves is counted with Date.now: an hour a call makes
	// every piece save, while the ones before it are still being written.
	const dir = await mkdtemp(join(tmpdir(), 'any-dl-saves-'));
	const server = createServer((request, response) => response.end(Buffer.alloc(32, 1)));
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const now = Date.now;
	let hours = 0;
	Date.now = () => now() + (hours += 1) * 3_600_000;
	try {
		const target = join(dir, 'x.mp4.part');
		const segments = Array.from({ length: 200 }, (_, index) => ({ index, url: `${base}/${index}.ts`, seconds: 2, start: index * 2 }));
		const result = await downloadSegments({ segments, target, concurrency: 16 });
		assert.equal(result.completed, 200);
		assert.equal(JSON.parse(await readFile(`${target}.state`, 'utf8')).offsets.length, 200);
	} finally {
		Date.now = now;
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		await rm(dir, { recursive: true, force: true });
	}
});

test('starting over leaves no record of the earlier download beside the new pieces', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'any-dl-stale-'));
	try {
		const target = join(directory, 'video.part');
		await writeFile(target, Buffer.alloc(192));
		await writeFile(`${target}.state`, JSON.stringify({ version: 2, signature: '9:90:/720/0.ts', offsets: [64, 128, 192] }));
		const looked = [];
		await assert.rejects(
			downloadSegments({
				segments: [{ url: 'http://127.0.0.1:1/1080/0.ts', seconds: 10, start: 0 }],
				target,
				onStart: () => {
					looked.push(existsSync(`${target}.state`));
					throw new Error('killed here');
				},
			}),
			/killed here/
		);
		assert.deepEqual(looked, [false]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
