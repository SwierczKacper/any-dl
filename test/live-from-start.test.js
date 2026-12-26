import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findLiveArchive } from '../src/cli.js';
import { createArchiveReader, parseLivePlaylist, partialBelongs, readLiveState, recordLive } from '../src/live.js';
import { UserFacingError } from '../src/util.js';

/**
 * --live --from-start: following the recording a site makes of its own running
 * broadcast. The Kick list is the start of a real one (December 2026); the
 * growing ones are written by hand in the shape both sites serve.
 */
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fixtures', 'live', 'kick-dvr.m3u8');
const BASE = 'https://cdn.example.net/rec-1/160p30/list.m3u8';
const T0 = Date.UTC(2026, 11, 25, 18, 0, 0);

/** `count` two-second pieces, five to a file of 100-byte ranges, as Kick lists them. */
function dvr(count, { ended = false, from = T0 } = {}) {
	const lines = ['#EXTM3U', '#EXT-X-VERSION:4', '#EXT-X-TARGETDURATION:11', '#EXT-X-PLAYLIST-TYPE:EVENT', '#EXT-X-MEDIA-SEQUENCE:0'];
	for (let i = 0; i < count; i += 1) {
		lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(from + i * 2000).toISOString()}`, '#EXTINF:2.000,', `#EXT-X-BYTERANGE:100@${(i % 5) * 100}`, `${Math.floor(i / 5)}.ts`);
	}
	if (ended) lines.push('#EXT-X-ENDLIST');
	return `${lines.join('\n')}\n`;
}

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-from-start-'));
	return { target: join(dir, 'out.mp4.part'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Serves `looks` in order (a text, or an Error to throw), then the last one for
 * ever. A piece comes back as "[file:offset+length]"; `fail(name, attempt)` says
 * whether that request fails.
 */
function network(looks, { fail = () => false } = {}) {
	let look = 0;
	let clock = 0;
	const asked = [];
	return {
		asked,
		looks: () => look,
		deps: {
			getText: async () => {
				const item = looks[Math.min(look, looks.length - 1)];
				look += 1;
				if (item instanceof Error) throw item;
				return item;
			},
			fetchSegment: async (url, _signal, _onBytes, range) => {
				const name = `${url.split('/').pop()}:${range.offset}+${range.length}`;
				asked.push(name);
				if (fail(name, asked.filter((entry) => entry === name).length)) throw new Error('HTTP 500');
				return Buffer.from(`[${name}]`);
			},
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
		},
	};
}

const pieces = (file) => readFileSync(file, 'utf8').match(/\[[^\]]+\]/g) ?? [];
const run = (target, net, extra = {}) =>
	recordLive({ playlistUrl: BASE, reopen: async () => null, target, broadcast: 'b1', quality: '160p30', fromStart: true, deps: net.deps, ...extra });

test("Kick's own recording is read by byte range, from the first segment on", () => {
	const text = readFileSync(FIXTURE, 'utf8');
	const playlist = parseLivePlaylist(text, BASE, { byteRanges: true });
	assert.equal(playlist.mediaSequence, 0);
	assert.equal(playlist.ended, false);
	assert.deepEqual(playlist.segments[1].byteRange, { offset: 74824, length: 86480 });
	assert.ok(playlist.segments.every((segment) => !segment.advert && segment.pdt != null));

	// Five neighbouring ranges make one request for the whole ten-second file.
	const [first, second] = createArchiveReader().pending(playlist, 8);
	assert.equal(first.url, 'https://cdn.example.net/rec-1/160p30/0.ts');
	assert.deepEqual(first.byteRange, { offset: 0, length: 397808 });
	assert.equal(first.seconds.toFixed(3), '10.010');
	assert.equal(first.end, 5);
	assert.equal(second.url, 'https://cdn.example.net/rec-1/160p30/1.ts');

	// The live window is still refused if it ever comes packed like this.
	assert.throws(() => parseLivePlaylist(text, BASE), /packs several segments/);
});

test('a byte range without an offset follows the one before it, and an unreadable one is refused', () => {
	const list = (range) => `#EXTM3U\n#EXTINF:2,\n#EXT-X-BYTERANGE:50@10\na.ts\n#EXTINF:2,\n#EXT-X-BYTERANGE:${range}\na.ts\n`;
	const parsed = parseLivePlaylist(list('70'), BASE, { byteRanges: true });
	assert.deepEqual(parsed.segments[1].byteRange, { offset: 60, length: 70 });
	for (const bad of ['0', 'x', '5@x']) {
		assert.throws(() => parseLivePlaylist(list(bad), BASE, { byteRanges: true }), UserFacingError, bad);
	}
});

test('ranges with a gap between them, or in different files, stay separate requests', () => {
	const text = '#EXTM3U\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@0\na.ts\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@20\na.ts\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@30\nb.ts\n';
	const got = createArchiveReader().pending(parseLivePlaylist(text, BASE, { byteRanges: true }), 8);
	assert.deepEqual(
		got.map((piece) => [piece.url.at(-4), piece.byteRange.offset, piece.byteRange.length]),
		[
			['a', 0, 10],
			['a', 20, 10],
			['b', 30, 10],
		]
	);
});

test('recording from the start takes the backlog, then each addition, and stops at the end of the list', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = network([dvr(10), dvr(10), dvr(15), dvr(18, { ended: true })]);
		const events = [];
		const result = await run(target, net, { onEvent: (event) => events.push(event) });
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[0.ts:0+500]', '[1.ts:0+500]', '[2.ts:0+500]', '[3.ts:0+300]']);
		assert.equal(result.seconds, 36);
		assert.equal(result.missedSeconds, 0);
		assert.equal(result.behindSeconds, 0);
		assert.deepEqual(events, [{ type: 'caught-up', seconds: 20 }], 'said once, when level with the broadcast');
	} finally {
		cleanup();
	}
});

test('a long backlog is fetched a few pieces at a time, not all at once', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = network([dvr(500, { ended: true })]);
		let inFlight = 0;
		let most = 0;
		const { fetchSegment } = net.deps;
		net.deps.fetchSegment = async (...args) => {
			inFlight += 1;
			most = Math.max(most, inFlight);
			await new Promise((resolve) => setImmediate(resolve));
			inFlight -= 1;
			return fetchSegment(...args);
		};
		const result = await run(target, net, { concurrency: 3 });
		assert.equal(result.seconds, 1000);
		assert.equal(pieces(target).length, 100);
		assert.equal(most, 3);
		assert.equal(net.looks(), 1);
	} finally {
		cleanup();
	}
});

test('a piece that fails is asked for again on the next look, and nothing goes missing', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = network([dvr(15), dvr(15), dvr(20, { ended: true })], { fail: (name, attempt) => name.startsWith('1.ts') && attempt < 3 });
		const result = await run(target, net);
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[0.ts:0+500]', '[1.ts:0+500]', '[2.ts:0+500]', '[3.ts:0+500]']);
		assert.equal(result.missedSeconds, 0);
	} finally {
		cleanup();
	}
});

test('a piece that never comes is given up on after several looks, and said to be missing', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = network([dvr(15, { ended: true })], { fail: (name) => name.startsWith('1.ts') });
		const events = [];
		const result = await run(target, net, {
			reopen: async () => assert.fail('the list answers, so the site need not be asked'),
			onEvent: (event) => events.push(event.type),
		});
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[0.ts:0+500]', '[2.ts:0+500]']);
		assert.equal(result.missedSeconds, 10);
		assert.equal(net.asked.filter((name) => name.startsWith('1.ts')).length, 6);
		assert.ok(events.includes('missed'));
	} finally {
		cleanup();
	}
});

test('stopping while catching up says how much was still to come, and a second run fetches it', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const net = network([dvr(50)]);
		const first = await run(target, net, {
			concurrency: 2,
			signal: controller.signal,
			onProgress: ({ seconds }) => {
				if (seconds >= 40) controller.abort();
			},
		});
		assert.equal(first.reason, 'interrupted');
		assert.equal(first.seconds, 40);
		assert.equal(first.behindSeconds, 60);

		// The broadcast went on in between; unlike a live window, none of it is lost.
		const later = network([dvr(60, { ended: true })]);
		const second = await run(target, later, { append: true });
		assert.equal(second.seconds, 120);
		assert.equal(second.missedSeconds, 0);
		assert.deepEqual(
			pieces(target),
			Array.from({ length: 12 }, (_, i) => `[${i}.ts:0+500]`)
		);
	} finally {
		cleanup();
	}
});

test('a recording from the start and one from the middle do not carry each other on', async () => {
	const { target, cleanup } = scratch();
	try {
		await run(target, network([dvr(10, { ended: true })]));
		assert.equal((await readLiveState(target)).fromStart, true);
		const wanted = { broadcast: 'b1', quality: '160p30' };
		assert.equal(await partialBelongs(target, { ...wanted, fromStart: true }), true);
		assert.equal(await partialBelongs(target, wanted), false);
	} finally {
		cleanup();
	}
});

test('a broadcast that ends while the network is down is still fetched to its end', async () => {
	const { target, cleanup } = scratch();
	try {
		const down = new UserFacingError('Could not reach cdn.example.net.');
		// Down for about two minutes; the channel is offline by the time it is asked.
		const net = network([dvr(10), ...Array(15).fill(down), dvr(20, { ended: true })]);
		let asked = 0;
		const result = await run(target, net, {
			reopen: async () => {
				asked += 1;
				return null;
			},
		});
		assert.ok(asked > 0);
		assert.equal(result.reason, 'ended');
		assert.equal(result.seconds, 40);
	} finally {
		cleanup();
	}
});

test('a list that stops growing on a channel gone offline is the end', async () => {
	const { target, cleanup } = scratch();
	try {
		const result = await run(target, network([dvr(10)]));
		assert.equal(result.reason, 'ended');
		assert.equal(result.seconds, 20);
	} finally {
		cleanup();
	}
});

test('should the site start another recording of the broadcast, its dates say where to carry on', async () => {
	const { target, cleanup } = scratch();
	try {
		const gone = Object.assign(new UserFacingError('cdn returned HTTP 404.'), { status: 404 });
		// The new list begins ten seconds in, so its numbers mean something else.
		const net = network([dvr(10), gone, dvr(10, { from: T0 + 10_000, ended: true })]);
		const result = await run(target, net, { reopen: async () => 'https://cdn.example.net/rec-2/160p30/list.m3u8' });
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[0.ts:0+500]', '[1.ts:0+500]', '[1.ts:0+500]']);
		assert.equal(result.seconds, 30);
	} finally {
		cleanup();
	}
});

test('catching up stops before the disk is full', async () => {
	const { target, cleanup } = scratch();
	try {
		const margin = 256 * 1024 * 1024;
		const result = await run(target, network([dvr(500)]), { concurrency: 2, freeBytes: () => margin + 40 });
		assert.equal(result.reason, 'disk');
		assert.equal(result.seconds, 40);
		assert.equal(result.behindSeconds, 960);
	} finally {
		cleanup();
	}
});

// --- finding the recording ------------------------------------------------------

/** Run with stderr swallowed, answering what it said. */
async function quietly(work) {
	const { write } = process.stderr;
	let said = '';
	process.stderr.write = (chunk) => {
		said += chunk;
		return true;
	};
	try {
		return { value: await work(), said };
	} finally {
		process.stderr.write = write;
	}
}

const started = (secondsAgo) => ({ channel: 'x', id: '1', startTime: new Date(Date.now() - secondsAgo * 1000).toISOString() });

test('a broadcast with no recording is recorded from now on, with a warning', async () => {
	let waits = 0;
	const wait = async () => {
		waits += 1;
	};
	const { value, said } = await quietly(() => findLiveArchive({ getLiveArchive: async () => null }, started(3600), { wait }));
	assert.equal(value, null);
	assert.equal(waits, 0, 'an hour in, a missing recording will not appear');
	assert.match(said, /No recording of this broadcast to start from/);
	assert.match(said, /from now on/);
});

test('a refused recording is not asked for again, a failed request is', async () => {
	let asked = 0;
	const provider = (status) => ({
		getLiveArchive: async () => {
			asked += 1;
			throw Object.assign(new UserFacingError('failed.'), { status });
		},
	});
	const wait = async () => {};
	await quietly(() => findLiveArchive(provider(403), started(3600), { wait }));
	assert.equal(asked, 1);
	asked = 0;
	await quietly(() => findLiveArchive(provider(503), started(3600), { wait }));
	assert.equal(asked, 3);
});

test('a broadcast that has only just begun is given time for its recording to appear', async () => {
	const media = started(100);
	let waits = 0;
	const { value } = await quietly(() =>
		findLiveArchive({ getLiveArchive: async () => null }, media, {
			wait: async () => {
				waits += 1;
				media.startTime = new Date(Date.parse(media.startTime) - 10_000).toISOString();
			},
		})
	);
	assert.equal(value, null);
	assert.ok(waits >= 1 && waits <= 3, `waited ${waits} times`);
});

const NEW_LIST = 'https://cdn.example.net/rec-2/160p30/list.m3u8';
const undated = (text) => text.replace(/^#EXT-X-PROGRAM-DATE-TIME.*\n/gm, '');
const position = (reader, text) => reader.pending(parseLivePlaylist(text, NEW_LIST, { byteRanges: true }), 1)[0]?.end;

test('a run stopped just after the site moved to another recording still finds its place', () => {
	const reader = createArchiveReader({ next: 40, source: '/rec-1/160p30/list.m3u8', lastPdt: T0 + 80_000, seconds: 80 });
	reader.open(NEW_LIST);
	// Stopped here, before the new list was read: the number still belongs to the old one.
	const resumed = createArchiveReader(reader.snapshot());
	resumed.open(NEW_LIST);
	// The new list begins at 60 s, so what follows 80 s is its eleventh piece.
	assert.equal(resumed.pending(parseLivePlaylist(dvr(20, { from: T0 + 60_000 }), NEW_LIST, { byteRanges: true }), 1)[0].byteRange.offset, 0);
	assert.equal(resumed.snapshot().next, 10);
	assert.equal(resumed.snapshot().source, '/rec-2/160p30/list.m3u8');
});

test('without dates, the seconds dealt with say where to carry on in another recording', () => {
	const reader = createArchiveReader({ next: 5, source: '/rec-1/160p30/list.m3u8', seconds: 50 });
	reader.open(NEW_LIST);
	assert.ok(position(reader, undated(dvr(40))) > 25);
	assert.equal(reader.snapshot().next, 25, 'fifty seconds are twenty-five pieces of two');
});

test('a clock running behind does not keep the wait for a recording going for ever', async () => {
	let waits = 0;
	const media = { id: 'b1', channel: 'chan', startTime: new Date(Date.now() + 3_600_000).toISOString() };
	const original = process.stderr.write;
	process.stderr.write = () => true;
	try {
		assert.equal(await findLiveArchive({ getLiveArchive: async () => null }, media, { wait: async () => void (waits += 1) }), null);
	} finally {
		process.stderr.write = original;
	}
	assert.equal(waits, 11);
});
