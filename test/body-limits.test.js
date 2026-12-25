import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startFaultServer } from '../scripts/fault-server.mjs';

/**
 * Every answer is read into memory, so each kind has a ceiling: a server that
 * announces or keeps sending more than any real one would must end in an error,
 * promptly, having cost no more memory than the limit — never a process that
 * grows until it is killed.
 *
 * The limits are tens of megabytes in real use; most tests lower them through
 * the environment, which this file (a process of its own) is free to change.
 * One test runs at the real segment limit, to show memory stays bounded there.
 */
process.env.ANY_DL_RETRY_DELAYS_MS = '10,20,30';
process.env.ANY_DL_STALL_TIMEOUT_MS = '2000';

const { BODY_LIMITS, bodyLimit, getJson, getPage, getText } = await import('../src/http.js');
const { downloadSegments, fetchSegment } = await import('../src/downloader.js');

const T = { timeout: 20_000 };
const MB = 1024 * 1024;

async function withSite(routes, run) {
	const site = await startFaultServer(routes);
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-limits-'));
	try {
		return await run(site, dir);
	} finally {
		await site.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Run `fn` with environment variables set, putting them back afterwards. */
async function withEnv(values, fn) {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	Object.assign(process.env, values);
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function failure(promise) {
	const start = Date.now();
	try {
		await promise;
	} catch (error) {
		return { error, ms: Date.now() - start };
	}
	assert.fail('expected a failure');
}

test('the limits leave generous room over real answers, and the environment can lower them', async () => {
	assert.equal(BODY_LIMITS.json, 16 * MB);
	assert.equal(BODY_LIMITS.page, 32 * MB);
	assert.equal(BODY_LIMITS.playlist, 64 * MB);
	// Ten seconds of 1080p60 is about 10 MB.
	assert.equal(BODY_LIMITS.segment, 64 * MB);
	await withEnv({ ANY_DL_MAX_JSON_BYTES: '1000' }, () => {
		assert.equal(bodyLimit('json'), 1000);
		assert.equal(bodyLimit('page'), 32 * MB, 'only the kind named');
	});
	for (const nonsense of ['0', '-5', 'lots', '1.5']) {
		await withEnv({ ANY_DL_MAX_JSON_BYTES: nonsense }, () => assert.equal(bodyLimit('json'), 16 * MB, nonsense));
	}
});

// --- answers read through http.js -------------------------------------------

test('a playlist announcing more than the limit is refused before its body is read', T, async () => {
	await withSite({ '/media.m3u8': '#EXTM3U\n' }, async (site) => {
		// Announces 200 MB, sends eight bytes, then goes quiet: waiting for the rest
		// would hang, so only refusing on the header can pass.
		site.fault('/media.m3u8', { declare: 200 * MB });
		const { error, ms } = await failure(getText(site.url('/media.m3u8')));
		assert.equal(error.name, 'UserFacingError');
		assert.match(error.message, /127\.0\.0\.1 announced 200 MB for a playlist, over the 64 MB limit/);
		assert.ok(ms < 2_000, `${ms} ms`);
	});
});

test('an endless chunked playlist is cut off at the limit, having sent little more than it', T, async () => {
	await withEnv({ ANY_DL_MAX_PLAYLIST_BYTES: String(MB) }, async () => {
		await withSite({}, async (site) => {
			site.fault('/media.m3u8', { endless: true });
			const { error, ms } = await failure(getText(site.url('/media.m3u8')));
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /sent more than 1 MB for a playlist, over the 1 MB limit/);
			assert.ok(ms < 5_000, `${ms} ms`);
			// The connection is closed, not drained: the server stops being able to
			// send soon after. Socket buffers on both ends account for the slack.
			await new Promise((resolve) => setTimeout(resolve, 100));
			const sent = site.sent('/media.m3u8');
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(site.sent('/media.m3u8'), sent, 'nothing more is sent once the client has gone');
			assert.ok(sent < 16 * MB, `${sent} bytes went out`);
		});
	});
});

test('each kind has its own limit: an API answer and a page over theirs fail, a playlist of the same size does not', T, async () => {
	const big = `[${'1,'.repeat(3000)}1]`;
	await withEnv({ ANY_DL_MAX_JSON_BYTES: '4096', ANY_DL_MAX_PAGE_BYTES: '4096' }, async () => {
		await withSite({ '/a.json': big, '/p.html': big, '/m.m3u8': big }, async (site) => {
			const json = await failure(getJson(site.url('/a.json')));
			assert.match(json.error.message, /announced \d+ bytes for an API answer, over the 4096 bytes limit/);
			const page = await failure(getPage(site.url('/p.html')));
			assert.match(page.error.message, /for a web page/);
			assert.equal(await getText(site.url('/m.m3u8')), big);
		});
	});
});

test('an endless JSON answer is cut off, whatever it claims to be', T, async () => {
	await withEnv({ ANY_DL_MAX_JSON_BYTES: String(MB) }, async () => {
		await withSite({}, async (site) => {
			site.fault('/api', { endless: true, body: '{"a":1},', contentType: 'application/json' });
			const { error } = await failure(getJson(site.url('/api')));
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /sent more than 1 MB for an API answer/);
		});
	});
});

test('an answer exactly at the limit is read whole, in UTF-8', T, async () => {
	const text = 'zażółć #EXTM3U';
	const bytes = Buffer.byteLength(text);
	await withEnv({ ANY_DL_MAX_PLAYLIST_BYTES: String(bytes) }, async () => {
		await withSite({ '/m.m3u8': text }, async (site) => {
			assert.equal(await getText(site.url('/m.m3u8')), text);
			site.fault('/m.m3u8', { endless: true, body: text });
			await failure(getText(site.url('/m.m3u8')));
		});
	});
});

// --- segments ------------------------------------------------------------------

test('a segment announcing more than the limit fails at once, without retries', T, async () => {
	await withSite({ '/s.ts': Buffer.alloc(100, 's') }, async (site) => {
		site.fault('/s.ts', { declare: 500 * MB });
		const { error, ms } = await failure(fetchSegment(site.url('/s.ts'), null, null));
		assert.match(error.message, /the server announced 500 MB for a video segment, over the 64 MB limit/);
		assert.equal(site.hits('/s.ts'), 1, 'a retry would only be told the same');
		assert.ok(ms < 2_000, `${ms} ms`);
	});
});

test('an endless segment is cut off at the limit, without retries', T, async () => {
	await withEnv({ ANY_DL_MAX_SEGMENT_BYTES: String(MB) }, async () => {
		await withSite({}, async (site) => {
			site.fault('/s.ts', { endless: true });
			let counted = 0;
			const { error } = await failure(fetchSegment(site.url('/s.ts'), null, (delta) => (counted += delta)));
			assert.match(error.message, /the server sent more than 1 MB for a video segment/);
			assert.equal(site.hits('/s.ts'), 1);
			assert.equal(counted, 0, 'the abandoned bytes are taken back off the progress count');
		});
	});
});

test('memory stays bounded at the real segment limit while an endless segment is read', T, async () => {
	await withSite({}, async (site) => {
		site.fault('/s.ts', { endless: true });
		globalThis.gc?.();
		const baseline = process.memoryUsage().arrayBuffers;
		let peak = baseline;
		const sampler = setInterval(() => {
			peak = Math.max(peak, process.memoryUsage().arrayBuffers);
		}, 5);
		try {
			const { error } = await failure(fetchSegment(site.url('/s.ts'), null, () => {
				peak = Math.max(peak, process.memoryUsage().arrayBuffers);
			}));
			assert.match(error.message, /more than 64 MB for a video segment/);
		} finally {
			clearInterval(sampler);
		}
		const grown = peak - baseline;
		// The 64 MB held, plus what the socket and the stream had buffered.
		assert.ok(grown < 128 * MB, `grew by ${Math.round(grown / MB)} MB`);
		assert.ok(site.sent('/s.ts') < 128 * MB, `${Math.round(site.sent('/s.ts') / MB)} MB went out`);
	});
});

test('a piece of a file whose server ignores Range is kept on its own, however big the file', T, async () => {
	const file = Buffer.alloc(4 * MB);
	for (let i = 0; i < file.length; i += 1) file[i] = i % 251;
	await withEnv({ ANY_DL_MAX_SEGMENT_BYTES: String(64 * 1024) }, async () => {
		await withSite({ '/v.mp4': file }, async (site) => {
			site.fault('/v.mp4', { ignoreRange: true });
			const range = { offset: 100_000, length: 50_000 };
			const piece = await fetchSegment(site.url('/v.mp4'), null, null, range);
			assert.deepEqual(piece, file.subarray(range.offset, range.offset + range.length));
		});
	});
});

test('a playlist asking for a piece over the limit is refused without a request', T, async () => {
	await withEnv({ ANY_DL_MAX_SEGMENT_BYTES: String(MB) }, async () => {
		await withSite({ '/v.mp4': Buffer.alloc(10) }, async (site) => {
			const { error } = await failure(fetchSegment(site.url('/v.mp4'), null, null, { offset: 0, length: 2 * MB }));
			assert.match(error.message, /asks for a 2 MB piece, over the 1 MB limit/);
			assert.equal(site.hits('/v.mp4'), 0);
		});
	});
});

test('an oversized segment stops a download with a reason, the record behind the data', T, async () => {
	const body = (i) => Buffer.alloc(64, String(i));
	const routes = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`/${i}.ts`, body(i)]));
	await withEnv({ ANY_DL_MAX_SEGMENT_BYTES: String(MB) }, async () => {
		await withSite(routes, async (site, dir) => {
			site.fault('/3.ts', { endless: true });
			const segments = Array.from({ length: 6 }, (_, index) => ({ index, url: site.url(`/${index}.ts`), seconds: 10, start: index * 10 }));
			const target = join(dir, 'out.ts');
			const { error } = await failure(downloadSegments({ segments, target, concurrency: 1 }));
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /Could not fetch part 4 of 6: the server sent more than 1 MB for a video segment/);
			const state = JSON.parse(readFileSync(`${target}.state`, 'utf8'));
			assert.deepEqual(state.offsets, [64, 128, 192]);
			assert.equal(statSync(target).size, 192);
		});
	});
});
