import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startFaultServer } from '../scripts/fault-server.mjs';

/**
 * A video served as one finished MP4, fetched in ranges so that it can be
 * resumed (src/single-file.js). The first half drives that module by itself,
 * against a local server that misbehaves on request; the second half drives a
 * whole download with a stand-in ffmpeg.
 *
 * What every test is after: the result is the file as served, byte for byte, or
 * there is no result and what was there before is intact.
 */
process.env.ANY_DL_STALL_TIMEOUT_MS = '2000';
process.env.ANY_DL_RETRY_DELAYS_MS = '5,5,5';

const POSIX = process.platform !== 'win32';
const NO_SHELL = POSIX ? false : 'the stand-in ffmpeg is a shell script';

if (POSIX) {
	const fake = fileURLToPath(new URL('../scripts/fake-ffmpeg.mjs', import.meta.url));
	const binDir = mkdtempSync(join(tmpdir(), 'any-dl-single-ffmpeg-'));
	const wrapper = join(binDir, 'ffmpeg');
	writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`);
	chmodSync(wrapper, 0o755);
	process.env.FFMPEG_PATH = wrapper;
	process.on('exit', () => rmSync(binDir, { recursive: true, force: true }));
}

const { downloadFile, ownPartialBytes, PIECE_BYTES } = await import('../src/single-file.js');
const { parseArgs } = await import('../src/args.js');
const { downloadMedia } = await import('../src/cli.js');
const { freeSpaceBytes } = await import('../src/util.js');

const T = { timeout: 30_000 };
const PIECE = 100_000;
const PIECES = 8;
const OWNER = 'test:vod:v1';
const PATH = '/v.mp4';

/** Bytes that differ at every offset and between seeds, behind an MP4's first box. */
function mp4(seed, length = PIECE * PIECES - 1234) {
	const body = Buffer.alloc(length);
	let state = seed * 2_654_435_761;
	for (let i = 0; i < length; i += 1) {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
		body[i] = state >>> 16;
	}
	body.write('\0\0\0\x20ftypisom', 0, 'latin1');
	return body;
}

const VIDEO = mp4(1);

async function withFile(run, body = VIDEO) {
	const site = await startFaultServer({ [PATH]: body });
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-single-'));
	const target = join(dir, 'v.mp4.part');
	const fetchIt = (extra = {}) =>
		downloadFile({ url: site.url(PATH), target, owner: OWNER, durationSec: 100, concurrency: 3, pieceBytes: PIECE, ...extra });
	/** The pieces asked for since `from`, by number; the small looks at the file's ends are left out. */
	const pieces = (from = 0) =>
		site.log
			.slice(from)
			.map(({ range }) => /^bytes=(\d+)-(\d+)$/.exec(range ?? ''))
			.filter((range) => range && Number(range[1]) % PIECE === 0 && Number(range[2]) - Number(range[1]) + 1 > 65_536)
			.map((range) => Number(range[1]) / PIECE)
			.sort((a, b) => a - b);
	try {
		return await run({ site, dir, target, fetchIt, pieces });
	} finally {
		await site.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const stateOf = (target) => JSON.parse(readFileSync(`${target}.state`, 'utf8'));

/** Stop a run once `count` pieces are written, as Ctrl+C would. */
async function stopAfter({ fetchIt }, count, extra = {}) {
	const controller = new AbortController();
	const result = await fetchIt({
		concurrency: 1,
		signal: controller.signal,
		onProgress: ({ seconds }) => {
			if (seconds >= (100 / PIECES) * count) controller.abort();
		},
		...extra,
	});
	assert.equal(result.interrupted, true);
	assert.ok(result.completed >= count && result.completed < PIECES, `stopped after ${result.completed}`);
	return result;
}

test('a file is fetched in ranges, several at once, and comes out byte for byte', T, async () => {
	await withFile(async ({ fetchIt, target, pieces, dir }) => {
		const seen = [];
		const result = await fetchIt({ onProgress: (stats) => seen.push(stats) });
		assert.equal(result.interrupted, false);
		assert.equal(result.completed, PIECES);
		assert.deepEqual(readFileSync(target), VIDEO);
		assert.deepEqual(pieces(), [0, 1, 2, 3, 4, 5, 6, 7]);
		assert.equal(seen.at(-1).bytes, VIDEO.length);
		assert.ok(Math.abs(seen.at(-1).seconds - 100) < 0.001, 'the pieces add up to the running time');
		assert.deepEqual(readdirSync(dir).sort(), ['v.mp4.part', 'v.mp4.part.state'], 'no temporary record is left');
	});
});

test('a file smaller than what is compared of it works too', T, async () => {
	const small = mp4(3, 500);
	await withFile(async ({ fetchIt, target }) => {
		await fetchIt();
		assert.deepEqual(readFileSync(target), small);
	}, small);
});

test('a stopped download fetches only the rest, and the result is identical', T, async () => {
	await withFile(async (context) => {
		const { site, target, fetchIt, pieces } = context;
		const first = await stopAfter(context, 3);
		assert.equal(statSync(target).size, first.completed * PIECE);
		assert.equal(await ownPartialBytes(target, OWNER), first.completed * PIECE);

		const before = site.log.length;
		let restarted = false;
		const result = await fetchIt({ onRestart: () => (restarted = true) });
		assert.equal(result.resumedFrom, first.completed);
		assert.equal(restarted, false);
		assert.deepEqual(pieces(before), [0, 1, 2, 3, 4, 5, 6, 7].slice(first.completed));
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('killed outright in the middle of a piece, the next run carries on and the result is identical', T, async () => {
	await withFile(async ({ site, target, fetchIt }) => {
		// Two looks at the start, three whole pieces, then one that stops half way.
		site.fault(PATH, {}, {}, {}, {}, {}, { stallAfter: PIECE / 2 });
		const runner = fileURLToPath(new URL('../scripts/single-file-runner.mjs', import.meta.url));
		const child = spawn(process.execPath, [runner, site.url(PATH), target, OWNER, String(PIECE)], { stdio: 'ignore' });
		const gone = new Promise((resolve) => child.on('close', resolve));
		while (site.hits(PATH) < 6) await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 100));
		child.kill('SIGKILL');
		await gone;

		site.clear(PATH);
		assert.ok(statSync(target).size >= stateOf(target).offsets.at(-1), 'the record is never ahead of the data');
		// Half a piece past the last boundary, as a write cut short would leave.
		writeFileSync(target, Buffer.alloc(PIECE / 2, 'x'), { flag: 'a' });
		const result = await fetchIt();
		assert.ok(result.resumedFrom >= 1, 'something was kept');
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('killed around the first piece, what is left is still recognised as ours', T, async () => {
	await withFile(async (context) => {
		const { site, target, fetchIt } = context;
		// The record says whose the partial is before there is a partial at all:
		// without it, the leftover would pass for another program's for good.
		site.fault(PATH, {}, {}, { stallAfter: 10 });
		const controller = new AbortController();
		const pending = fetchIt({ concurrency: 1, signal: controller.signal });
		while (site.hits(PATH) < 3) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(stateOf(target).item, OWNER);
		assert.deepEqual(stateOf(target).offsets, []);
		controller.abort();
		await pending;
		site.clear(PATH);

		await stopAfter(context, 1);
		// What a crash between the first write and the first record of it leaves.
		writeFileSync(`${target}.state`, JSON.stringify({ ...stateOf(target), offsets: [] }));
		const result = await fetchIt();
		assert.equal(result.resumedFrom, 0);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

const changes = [
	['another encoding of the same size', mp4(2), null],
	['a longer file', mp4(2, PIECE * PIECES + 777), null],
	['a shorter file', mp4(2, PIECE * 5), null],
	['another ETag', VIDEO, '"new"'],
	['the same file with more at the end', Buffer.concat([VIDEO, Buffer.alloc(500, 'x')]), null],
	['a file that differs only at its start', Buffer.concat([mp4(2).subarray(0, 5_000), VIDEO.subarray(5_000)]), null],
	// The first bytes are the same and only the ones before the seam are not.
	['a file that differs only where the partial ends', Buffer.concat([VIDEO.subarray(0, 70_000), mp4(2).subarray(70_000)]), null],
];
for (const [name, body, etag] of changes) {
	test(`a file changed between runs starts over instead of being stitched together: ${name}`, T, async () => {
		await withFile(async (context) => {
			const { site, target, fetchIt } = context;
			site.fault(PATH, { headers: { ETag: '"old"' } });
			await stopAfter(context, 3);

			site.set(PATH, body);
			site.fault(PATH, etag ? { headers: { ETag: etag } } : {});
			let restarted = false;
			const result = await fetchIt({ onRestart: () => (restarted = true) });
			assert.equal(result.resumedFrom, 0);
			assert.equal(restarted, true);
			assert.deepEqual(readFileSync(target), body);
		});
	});
}

test('an ETag sent on one run and not the next, or marked weak, is not a change', T, async () => {
	for (const [first, second] of [['"a"', null], [null, '"a"'], ['"a"', 'W/"a"']]) {
		await withFile(async (context) => {
			const { site, target, fetchIt } = context;
			site.fault(PATH, first ? { headers: { ETag: first } } : {});
			const stopped = await stopAfter(context, 3);
			site.fault(PATH, second ? { headers: { ETag: second } } : {});
			assert.equal((await fetchIt()).resumedFrom, stopped.completed);
			assert.deepEqual(readFileSync(target), VIDEO);
		});
	}
});

test('a partial damaged on disk starts over', T, async () => {
	await withFile(async (context) => {
		const { target, fetchIt } = context;
		const { completed } = await stopAfter(context, 3);
		// What a power cut can leave: the right length, the last blocks never written.
		const damaged = readFileSync(target);
		damaged.fill(0, completed * PIECE - 4096);
		writeFileSync(target, damaged);
		assert.equal((await fetchIt()).resumedFrom, 0);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('a file replaced while it is being fetched stops the run, and the next one gets the new file', T, async () => {
	const longer = mp4(2, PIECE * PIECES + 5);
	await withFile(async ({ site, target, fetchIt }) => {
		site.set(PATH, () => (site.hits(PATH) <= 5 ? VIDEO : longer));
		await assert.rejects(fetchIt({ concurrency: 1 }), /no longer the same one/);
		assert.equal((await fetchIt()).resumedFrom, 0);
		assert.deepEqual(readFileSync(target), longer);
	});
});

const unsuitable = [
	['ignores Range', { ignoreRange: true }],
	['does not say how long the file is', { status: 206, body: '\0', headers: { 'Content-Range': 'bytes 0-0/*' } }],
	['sends no Content-Range', { status: 206, body: '\0' }],
	['compresses the parts', { status: 206, body: '\0', headers: { 'Content-Range': 'bytes 0-0/900', 'Content-Encoding': 'gzip' } }],
	['claims an impossible length', { status: 206, body: VIDEO.subarray(0, 1), headers: { 'Content-Range': `bytes 0-0/${2 ** 52}` } }],
];
for (const [name, fault] of unsuitable) {
	test(`a server that ${name} is left to ffmpeg, with what was there intact`, T, async () => {
		await withFile(async (context) => {
			const { site, target, fetchIt } = context;
			await stopAfter(context, 2);
			const before = [readFileSync(target), readFileSync(`${target}.state`)];
			if (name.includes('impossible')) {
				const head = VIDEO.subarray(0, 65_536);
				site.fault(PATH, fault, { status: 206, body: head, headers: { 'Content-Range': `bytes 0-65535/${2 ** 52}` } });
			} else site.fault(PATH, fault);
			assert.deepEqual(await fetchIt(), { unsuitable: 'ranges' });
			assert.deepEqual([readFileSync(target), readFileSync(`${target}.state`)], before);
		});
	});
}

test('something that is not an MP4 is left to ffmpeg', T, async () => {
	await withFile(async ({ fetchIt, dir }) => {
		assert.deepEqual(await fetchIt(), { unsuitable: 'ranges' });
		assert.deepEqual(readdirSync(dir), []);
	}, Buffer.from('#EXTM3U\nfile:///etc/hostname\n'));
});

test('a piece cut short, dropped, answered whole or from the wrong place is fetched again', T, async () => {
	await withFile(async ({ site, target, fetchIt }) => {
		site.fault(
			PATH,
			{},
			{},
			{ short: 50_000 },
			{ closeAfter: 1 },
			{ status: 206, body: VIDEO.subarray(0, PIECE), headers: { 'Content-Range': `bytes 1-${PIECE}/${VIDEO.length}` } },
			{},
			{ ignoreRange: true },
			{ status: 503 },
			{ body: '', status: 206, headers: { 'Content-Range': `bytes ${PIECE}-${2 * PIECE - 1}/${VIDEO.length}` } },
			{}
		);
		const seen = [];
		// One connection, so that each of two pieces fails three times: with more, one
		// piece can draw four of these in a row, which is where a piece is given up.
		await fetchIt({ concurrency: 1, onProgress: ({ bytes }) => seen.push(bytes) });
		assert.deepEqual(readFileSync(target), VIDEO);
		assert.equal(seen.at(-1), VIDEO.length, 'bytes of abandoned attempts are not counted');
	});
});

test('a piece that is always cut short fails the run and is not written', T, async () => {
	await withFile(async ({ site, target, fetchIt }) => {
		site.fault(PATH, {}, {}, {}, {}, { short: 50_000 });
		await assert.rejects(fetchIt({ concurrency: 1 }), (error) => {
			assert.equal(error.name, 'UserFacingError');
			assert.match(error.message, /Could not fetch part 3 of 8/);
			return true;
		});
		assert.deepEqual(readFileSync(target), VIDEO.subarray(0, 2 * PIECE));
		site.clear(PATH);
		assert.equal((await fetchIt()).resumedFrom, 2);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('an address that expires part way is looked up once for all connections, and the fetching goes on', T, async () => {
	await withFile(async ({ site, target, fetchIt }) => {
		site.set('/fresh.mp4', VIDEO);
		site.fault(PATH, {}, {}, {}, {}, { status: 403 });
		let renewals = 0;
		const renew = async () => {
			renewals += 1;
			await new Promise((resolve) => setTimeout(resolve, 50));
			return site.url('/fresh.mp4');
		};
		const result = await fetchIt({ renew, concurrency: 4 });
		assert.equal(result.completed, PIECES);
		assert.equal(renewals, 1);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('a refusal that arrives after the address was already renewed does not renew it again', T, async () => {
	await withFile(async ({ site, target, fetchIt }) => {
		site.set('/fresh.mp4', VIDEO);
		site.fault(PATH, {}, {}, { status: 403 }, { status: 403, delay: 400 });
		let renewals = 0;
		const renew = async () => {
			renewals += 1;
			return site.url('/fresh.mp4');
		};
		await fetchIt({ renew, concurrency: 2 });
		assert.equal(renewals, 1);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

const badRenewals = [
	['nothing', async () => null, /HTTP 403, and a new address could not be had: the site no longer offers this file/],
	['an address that is not on the web', async () => 'file:///etc/hostname', /the site no longer offers this file/],
	['a failure', async () => { throw new Error('Facebook does not show this video.'); }, /could not be had: Facebook does not show this video/],
	['another file of the same size', async (site) => site.url('/other.mp4'), /no longer the same one/],
	['an address that is refused too', async (site) => site.url('/refused.mp4'), /HTTP 403/],
];
for (const [name, renew, message] of badRenewals) {
	test(`looking an expired address up and getting ${name} stops the run, resumable`, T, async () => {
		await withFile(async ({ site, target, fetchIt }) => {
			site.set('/other.mp4', mp4(2));
			site.fault('/refused.mp4', { status: 403 });
			site.fault(PATH, {}, {}, {}, {}, { status: 403 });
			await assert.rejects(fetchIt({ renew: () => renew(site), concurrency: 1 }), (error) => {
				assert.equal(error.name, 'UserFacingError');
				assert.match(error.message, message);
				return true;
			});
			site.clear(PATH);
			assert.equal((await fetchIt()).resumedFrom, 2);
			assert.deepEqual(readFileSync(target), VIDEO);
		});
	});
}

test('addresses that keep expiring are not looked up for ever', T, async () => {
	await withFile(async ({ site, fetchIt }) => {
		let renewals = 0;
		// Every address serves the look at its start, then one piece, then runs out.
		const renew = async () => {
			renewals += 1;
			const path = `/fresh-${renewals}.mp4`;
			site.set(path, VIDEO);
			site.fault(path, {}, {}, { status: 403 });
			return site.url(path);
		};
		site.fault(PATH, {}, {}, { status: 403 });
		await assert.rejects(fetchIt({ renew, concurrency: 1 }), /every new address is refused as well/);
		assert.equal(renewals, 5);
	});
});

test('Ctrl+C while an address is being looked up again stops at once', T, async () => {
	await withFile(async ({ site, fetchIt }) => {
		site.fault(PATH, {}, {}, {}, { status: 403 });
		const controller = new AbortController();
		const renew = () => {
			setTimeout(() => controller.abort(), 20);
			return new Promise(() => {});
		};
		const result = await fetchIt({ renew, concurrency: 1, signal: controller.signal });
		assert.equal(result.interrupted, true);
		assert.equal(result.completed, 1);
	});
});

test('a server that cannot be reached leaves an earlier partial as it was', T, async () => {
	await withFile(async (context) => {
		const { site, target, fetchIt } = context;
		await stopAfter(context, 3);
		const before = [readFileSync(target), readFileSync(`${target}.state`)];
		site.fault(PATH, { status: 500 });
		await assert.rejects(fetchIt(), /Could not fetch the video: HTTP 500/);
		// Reached, but not for the look at where the partial ends.
		site.fault(PATH, {}, {}, { status: 500 });
		await assert.rejects(fetchIt(), /Could not check the unfinished download/);
		assert.deepEqual([readFileSync(target), readFileSync(`${target}.state`)], before);
	});
});

test('a .part file that is not ours is never touched', T, async () => {
	for (const state of [null, '{', '{"version":2,"signature":"6:60:/0.ts","offsets":[64],"item":"test:vod:v1"}', '{"format":"file","item":"test:vod:other"}']) {
		await withFile(async ({ site, target, fetchIt, dir }) => {
			writeFileSync(target, 'left by another program');
			if (state) writeFileSync(`${target}.state`, state);
			assert.equal(await ownPartialBytes(target, OWNER), null);
			assert.deepEqual(await fetchIt(), { unsuitable: 'taken' });
			assert.equal(readFileSync(target, 'utf8'), 'left by another program');
			assert.equal(readdirSync(dir).length, state ? 2 : 1);
			assert.equal(site.log.length, 0, 'nothing is asked for either');
		});
	}
});

test('a disk that fills up keeps what fitted, and the next run carries on', T, async () => {
	const fs = await import('node:fs');
	const { syncBuiltinESMExports } = await import('node:module');
	const { Writable } = await import('node:stream');
	const original = fs.default.createWriteStream;
	await withFile(async ({ target, fetchIt }) => {
		// The third piece fits only by half, as it would on a real disk.
		fs.default.createWriteStream = (path) => {
			let room = PIECE * 2.5;
			return new Writable({
				write(chunk, _encoding, callback) {
					fs.appendFileSync(path, chunk.subarray(0, room));
					room -= chunk.length;
					callback(room < 0 ? Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) : null);
				},
			});
		};
		syncBuiltinESMExports();
		try {
			await assert.rejects(fetchIt(), /The disk is full/);
		} finally {
			fs.default.createWriteStream = original;
			syncBuiltinESMExports();
		}
		assert.equal(statSync(target).size, PIECE * 2.5);
		assert.deepEqual(stateOf(target).offsets, [PIECE, PIECE * 2]);
		assert.equal((await fetchIt()).resumedFrom, 2);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

test('a disk too full for the record keeps the previous one', { ...T, skip: process.platform !== 'linux' && 'needs /dev/full' }, async () => {
	await withFile(async (context) => {
		const { target, fetchIt } = context;
		const { completed } = await stopAfter(context, 2);
		// Every write to the temporary record now fails with a real ENOSPC.
		symlinkSync('/dev/full', `${target}.tmp`);
		await assert.rejects(fetchIt(), /The disk is full/);
		assert.equal(stateOf(target).offsets.length, completed, 'the record from before still stands');
		rmSync(`${target}.tmp`);
		assert.equal((await fetchIt()).resumedFrom, completed);
		assert.deepEqual(readFileSync(target), VIDEO);
	});
});

// --- a whole download --------------------------------------------------------

const OUTPUT = 'tester - 2026-12-01 - One file.mp4';
const BIG = mp4(4, PIECE_BYTES * 4 + 4321);
const DURATION = 100;

async function withDownload(run, body = BIG) {
	const site = await startFaultServer({ [PATH]: body });
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-single-cli-'));
	const log = join(dir, '..', `single-ffmpeg-${process.pid}.log`);
	process.env.FAKE_FFMPEG_LOG = log;
	process.env.FAKE_FFMPEG_BPS = String(body.length / DURATION);
	const media = {
		kind: 'vod',
		id: 'v1',
		title: 'One file',
		channel: 'tester',
		startTime: '2026-12-01T12:00:00Z',
		durationSec: DURATION,
		views: 0,
		category: null,
		masterUrl: null,
		directUrl: site.url(PATH),
		variants: [{ name: '720p', width: 1280, height: 720, codec: 'h264', bandwidth: (body.length * 8) / DURATION, url: site.url(PATH) }],
	};
	const provider = { key: 'test', label: 'Test', webUrl: () => 'https://example.invalid/videos/1' };
	const messages = [];
	const context = {
		site,
		dir,
		media,
		provider,
		output: join(dir, OUTPUT),
		files: () => readdirSync(dir).sort(),
		inputs: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : []),
		said: () => messages.join(''),
		start: ({ options = [], from = null, to = null, item = media, site: from_ = provider } = {}) =>
			downloadMedia(item, from_, parseArgs(['x', '--yes', '--progress', 'none', '--dir', dir, ...options]), { from, to }),
		/** Ctrl+C once two pieces are through and the third has stopped half way. */
		async interrupt() {
			site.fault(PATH, {}, {}, {}, {}, { stallAfter: 1000 });
			const listeners = process.listeners('SIGINT');
			const pending = context.start({ options: ['--connections', '1'] });
			while (site.hits(PATH) < 5) await new Promise((resolve) => setTimeout(resolve, 5));
			for (const listener of process.listeners('SIGINT')) if (!listeners.includes(listener)) listener();
			const result = await pending;
			site.clear(PATH);
			return result;
		},
	};
	const original = process.stderr.write;
	process.stderr.write = (text) => messages.push(String(text)) > 0;
	try {
		return await run(context);
	} finally {
		process.stderr.write = original;
		for (const name of ['FAKE_FFMPEG_LOG', 'FAKE_FFMPEG_BPS', 'FAKE_FFMPEG_MODE', 'FAKE_FFMPEG_SECONDS']) delete process.env[name];
		await site.close();
		rmSync(log, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
}

test('a whole video served as one file is fetched, then written from the local copy with its tags', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, output, files, inputs }) => {
		const result = await start({ options: ['--faststart'] });
		assert.equal(result.code, 0);
		assert.deepEqual(readFileSync(output), BIG);
		assert.deepEqual(files(), [OUTPUT], 'the working files are gone');
		const [args, ...more] = inputs();
		assert.equal(more.length, 0);
		assert.equal(args[args.indexOf('-i') + 1], `${output}.part`);
		assert.ok(args.includes('+faststart'));
		assert.ok(args.includes('title=One file'));
		assert.ok(args.includes('comment=https://example.invalid/videos/1'));
		assert.ok(!args.includes('-ss') && !args.includes('-t') && !args.includes('-reconnect'));
	});
});

test('Ctrl+C keeps the partial and says so; the same command finishes it', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, interrupt, output, files, site, said }) => {
		const stopped = await interrupt();
		assert.equal(stopped.code, 130);
		assert.equal(stopped.status, 'stopped');
		assert.deepEqual(files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`]);
		assert.match(said(), /Run the same command again to resume from here/);
		assert.equal(statSync(`${output}.part`).size, 2 * PIECE_BYTES);

		const before = site.log.length;
		assert.equal((await start()).code, 0);
		assert.deepEqual(readFileSync(output), BIG);
		assert.deepEqual(files(), [OUTPUT]);
		const starts = site.log.slice(before).map(({ range }) => Number(/=(\d+)-/.exec(range)[1]));
		assert.ok(!starts.includes(PIECE_BYTES), 'the second piece was not fetched again');
	});
});

test('a range saved meanwhile does not keep the whole video from resuming', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, interrupt, output, dir, files, site }) => {
		await interrupt();
		assert.equal((await start({ from: 10, to: 40 })).code, 0);
		assert.deepEqual(files(), [OUTPUT, `${OUTPUT}.part`, `${OUTPUT}.part.state`]);

		const before = site.log.length;
		const whole = await start();
		assert.equal(whole.file, join(dir, OUTPUT.replace('.mp4', ' (2).mp4')));
		assert.deepEqual(readFileSync(whole.file), BIG);
		assert.ok(existsSync(output));
		const starts = site.log.slice(before).map(({ range }) => Number(/=(\d+)-/.exec(range)[1]));
		assert.ok(!starts.includes(PIECE_BYTES), 'the second piece was not fetched again');
		assert.equal(files().length, 2);
	});
});

test('Ctrl+C while the MP4 is being written goes straight back to writing it', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, files, inputs, output, site }) => {
		process.env.FAKE_FFMPEG_MODE = 'hang';
		const listeners = process.listeners('SIGINT');
		const pending = start();
		while (!existsSync(output)) await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 200));
		for (const listener of process.listeners('SIGINT')) if (!listeners.includes(listener)) listener();
		assert.equal((await pending).code, 130);
		assert.deepEqual(files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`]);

		delete process.env.FAKE_FFMPEG_MODE;
		const before = site.log.length;
		assert.equal((await start()).code, 0);
		assert.equal(site.log.length - before, 3, 'only the size and the two ends are looked at');
		assert.equal(inputs().length, 2);
		assert.deepEqual(readFileSync(output), BIG);
	});
});

test('an MP4 that comes out short is refused and the partial kept', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, files }) => {
		process.env.FAKE_FFMPEG_SECONDS = '40';
		await assert.rejects(start(), /00:00:40 of video out of 00:01:40 of downloaded video\./);
		assert.deepEqual(files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`]);
	});
});

test('an expired address is looked up through the site, for the same quality', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, site, media, provider, output }) => {
		site.set('/fresh.mp4', BIG);
		site.fault(PATH, {}, {}, {}, { status: 403 });
		const asked = [];
		const resolvePlayable = async (item) => {
			if (item.variants) return item;
			asked.push(item.id);
			const variant = (name, path) => ({ ...media.variants[0], name, url: site.url(path) });
			return { ...item, variants: [variant('1080p', '/wrong.mp4'), variant('720p', '/fresh.mp4')] };
		};
		assert.equal((await start({ site: { ...provider, resolvePlayable } })).code, 0);
		assert.deepEqual(asked, ['v1']);
		assert.equal(site.hits('/wrong.mp4'), 0);
		assert.deepEqual(readFileSync(output), BIG);
	});
});

test('a server without ranges is read by ffmpeg as before, and says what that means', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, interrupt, site, inputs, files, said }) => {
		// With a partial from when the server still did serve them.
		await interrupt();
		site.fault(PATH, { ignoreRange: true });
		process.env.FAKE_FFMPEG_SECONDS = '100';
		assert.equal((await start()).code, 0);
		const args = inputs().at(-1);
		assert.equal(args[args.indexOf('-i') + 1], site.url(PATH));
		assert.ok(args.includes('-reconnect'));
		assert.match(said(), /serves this file only whole/);
		assert.deepEqual(files(), [OUTPUT], 'the useless partial goes once the video is saved');
	});
});

test('a .part of another program survives a whole download beside it', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, output, inputs, site }) => {
		writeFileSync(`${output}.part`, 'left by another program');
		process.env.FAKE_FFMPEG_SECONDS = '100';
		assert.equal((await start()).code, 0);
		assert.equal(inputs()[0][inputs()[0].indexOf('-i') + 1], site.url(PATH));
		assert.equal(readFileSync(`${output}.part`, 'utf8'), 'left by another program');
	});
});

test('a range, --split and a clip are still read by ffmpeg from the address', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, inputs, site, media }) => {
		await start({ from: 10, to: 40 });
		await start({ options: ['--split', '50s'] });
		process.env.FAKE_FFMPEG_SECONDS = '100';
		await start({ item: { ...media, kind: 'clip', id: 'c1' } });
		assert.equal(inputs().length, 4);
		for (const args of inputs()) assert.equal(args[args.indexOf('-i') + 1], site.url(PATH));
		assert.equal(site.log.length, 0, 'and nothing was asked for here');
	});
});

test('with room for the video but not for it twice, ffmpeg reads it directly instead of refusing', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start, interrupt, inputs, site, media, dir, said, files }) => {
		const tight = () => {
			const bandwidth = (freeSpaceBytes(dir) * 0.75 * 8) / DURATION;
			return { ...media, variants: [{ ...media.variants[0], bandwidth }] };
		};
		process.env.FAKE_FFMPEG_SECONDS = '100';
		assert.equal((await start({ item: tight() })).code, 0);
		assert.equal(inputs()[0][inputs()[0].indexOf('-i') + 1], site.url(PATH));
		assert.match(said(), /There is room for the video but not for resuming it/);
		rmSync(join(dir, OUTPUT));

		// With part of it fetched already, that is not thrown away without asking.
		await interrupt();
		await assert.rejects(start({ item: tight() }), /Not enough free disk space/);
		assert.match(said(), /more while it runs/);
		assert.deepEqual(files(), [`${OUTPUT}.part`, `${OUTPUT}.part.state`]);
	});
});

test('--progress json keeps its shape: progress lines, then combining ones', { ...T, skip: NO_SHELL }, async () => {
	await withDownload(async ({ start }) => {
		const lines = [];
		const original = process.stdout.write;
		// The runner reports through the same stream, in binary.
		process.stdout.write = function write(chunk, ...rest) {
			if (typeof chunk === 'string' && chunk.startsWith('{"event"')) return lines.push(JSON.parse(chunk)) > 0;
			return original.call(this, chunk, ...rest);
		};
		try {
			await start({ options: ['--progress', 'json'] });
		} finally {
			process.stdout.write = original;
		}
		assert.deepEqual([...new Set(lines.map((line) => line.event))], ['progress', 'combining']);
		for (const line of lines) {
			assert.deepEqual(Object.keys(line), ['event', 'seconds', 'totalSeconds', 'bytes', 'estimatedBytes', 'ratio', 'speed']);
			assert.equal(line.totalSeconds, DURATION);
		}
	});
});
