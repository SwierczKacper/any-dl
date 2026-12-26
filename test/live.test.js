import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	createLiveTracker,
	isAdvert,
	liveStatePath,
	parseLivePlaylist,
	partialBelongs,
	pollDelaySeconds,
	readLiveState,
	recordLive,
} from '../src/live.js';
import { UserFacingError } from '../src/util.js';

// Real playlists recorded from live channels in December 2026, with segment
// URLs shortened and tokens removed (scripts/fixtures/live/). The midroll and
// ended ones are written by hand, in the same shape.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fixtures', 'live');
const URL_BASE = 'https://cdn.example.net/live/index.m3u8';
const fixture = (name) => readFileSync(join(FIXTURES, `${name}.m3u8`), 'utf8');
const parse = (name) => parseLivePlaylist(fixture(name), URL_BASE);

test('a Twitch preroll is recognised segment by segment, and the broadcast numbering starts after it', () => {
	const playlist = parse('twitch-preroll-full');
	assert.equal(playlist.targetDuration, 5);
	assert.equal(playlist.mediaSequence, 0);
	assert.equal(playlist.ended, false);

	const adverts = playlist.segments.filter((segment) => segment.advert);
	assert.equal(adverts.length, 16);
	assert.ok(adverts.every((segment) => segment.title.startsWith('Amazon|') && segment.liveSeq === null));

	const live = playlist.segments.filter((segment) => !segment.advert);
	assert.deepEqual(
		live.map((segment) => segment.liveSeq),
		Array.from({ length: 16 }, (_, i) => 9049 + i)
	);
	assert.equal(live[0].seq, 16);
	assert.equal(live[0].discontinuity, true);
	assert.equal(live[0].url, 'https://cdn.example.net/live/seg-16.ts');
});

test('a midroll is recognised by its date range alone, with no segment titles to go on', () => {
	const playlist = parse('twitch-midroll');
	assert.deepEqual(
		playlist.segments.map((segment) => (segment.advert ? 'ad' : segment.liveSeq)),
		[7000, 7001, 'ad', 'ad', 7004, 7005]
	);
});

test('a stream-source date range that is not "live" marks an advert', () => {
	const sources = [
		{ start: 1000, live: true },
		{ start: 5000, live: false },
		{ start: 9000, live: true },
	];
	assert.equal(isAdvert({ title: '', pdt: 2000 }, { sources }), false);
	assert.equal(isAdvert({ title: '', pdt: 6000 }, { sources }), true);
	assert.equal(isAdvert({ title: '', pdt: 9000 }, { sources }), false);
	assert.equal(isAdvert({ title: 'live', pdt: null }), false);
	assert.equal(isAdvert({ title: 'Amazon|123', pdt: null }), true);
	assert.equal(isAdvert({ title: '', pdt: null }), false);
});

test('a stitched-ad date range covers exactly its duration', () => {
	const ranges = [{ start: 10_000, end: 40_000 }];
	assert.equal(isAdvert({ title: '', pdt: 9_000 }, { ranges }), false);
	assert.equal(isAdvert({ title: '', pdt: 10_000 }, { ranges }), true);
	assert.equal(isAdvert({ title: '', pdt: 39_000 }, { ranges }), true);
	assert.equal(isAdvert({ title: '', pdt: 40_000 }, { ranges }), false);
});

test("Kick's playlist numbers every segment against the broadcast from its header", () => {
	const playlist = parse('kick-1');
	assert.equal(playlist.segments.length, 14);
	assert.ok(playlist.segments.every((segment) => !segment.advert && segment.liveSeq === segment.seq));
	assert.equal(playlist.segments[0].pdt, Date.parse('2026-12-23T09:46:25.785Z'));
});

test('the end of a broadcast is read from #EXT-X-ENDLIST', () => {
	const playlist = parse('ended');
	assert.equal(playlist.ended, true);
	assert.deepEqual(playlist.segments.map((s) => s.seconds), [2, 1.5]);
});

test('an empty live playlist is not an error', () => {
	const playlist = parseLivePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:7\n', URL_BASE);
	assert.deepEqual(playlist.segments, []);
	assert.equal(playlist.mediaSequence, 7);
});

test('the program date time carries forward to segments that have none', () => {
	const playlist = parseLivePlaylist(
		'#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:2026-12-23T10:00:00.000Z\n#EXTINF:2.0,live\na.ts\n#EXTINF:2.0,live\nb.ts\n',
		URL_BASE
	);
	assert.equal(playlist.segments[1].pdt - playlist.segments[0].pdt, 2000);
});

test('an encrypted live stream is refused rather than recorded as noise', () => {
	assert.throws(
		() => parseLivePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,live\na.ts\n', URL_BASE),
		UserFacingError
	);
});

test('a fragmented-MP4 live stream carries its init segment on every segment', () => {
	const playlist = parseLivePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,live\na.m4s\n#EXTINF:2,live\nb.m4s\n', URL_BASE);
	assert.ok(playlist.segments.every((segment) => segment.init?.url === 'https://cdn.example.net/live/init.mp4'));
});

test('the first look takes every broadcast segment in the window and none of the adverts', () => {
	const tracker = createLiveTracker();
	const taken = tracker.take(parse('twitch-preroll-full'));
	assert.equal(taken.fresh.length, 16);
	assert.equal(taken.adverts.length, 16);
	assert.equal(taken.changed, true);
	assert.equal(taken.missedSeconds, 0);
});

test('successive playlists of one session yield each segment exactly once', () => {
	const tracker = createLiveTracker();
	tracker.take(parse('twitch-preroll-full'));

	const second = tracker.take(parse('twitch-sliding-1'));
	assert.deepEqual(second.fresh.map((s) => s.seq), [32, 33]);
	assert.equal(second.missedSeconds, 0);

	const third = tracker.take(parse('twitch-sliding-2'));
	assert.deepEqual(third.fresh.map((s) => s.seq), [34, 35]);

	const again = tracker.take(parse('twitch-sliding-2'));
	assert.deepEqual(again.fresh, []);
	assert.equal(again.changed, false);
});

test('a window that slid past unseen segments reports how much was missed', () => {
	const tracker = createLiveTracker();
	tracker.take(parse('kick-1')); // up to 28513
	const later = fixture('kick-2')
		.replace('#EXT-X-MEDIA-SEQUENCE:28503', '#EXT-X-MEDIA-SEQUENCE:28520')
		.replace('#EXT-X-NET-LIVE-VIDEO-LIVE-SEQUENCE:28503', '#EXT-X-NET-LIVE-VIDEO-LIVE-SEQUENCE:28520');
	const taken = tracker.take(parseLivePlaylist(later, URL_BASE));
	assert.equal(taken.fresh.length, 14);
	assert.equal(taken.missedSeconds, 6 * 2);
});

test("across a new session, the broadcast's own numbering prevents repeats", () => {
	const tracker = createLiveTracker();
	tracker.take(parse('twitch-sliding-1')); // up to live 9066
	tracker.newSession();
	// A fresh session's numbering starts at 0 again, adverts first.
	const taken = tracker.take(parse('twitch-preroll-full'));
	assert.deepEqual(taken.fresh, []);
	// Its adverts are older than what was already recorded, too.
	assert.equal(taken.changed, false);
});

test('a media sequence that goes backwards is treated as a new session even unannounced', () => {
	const tracker = createLiveTracker();
	tracker.take(parse('twitch-sliding-2')); // seq up to 35, live up to 9068
	const taken = tracker.take(parse('twitch-preroll-full')); // seq up to 31
	assert.deepEqual(taken.fresh, []);
});

test('across sessions, a jump in the broadcast numbering is reported as missed', () => {
	const tracker = createLiveTracker({ lastLiveSeq: 9040 });
	const taken = tracker.take(parse('twitch-sliding-1')); // starts at 9051
	assert.equal(taken.fresh[0].liveSeq, 9051);
	assert.equal(taken.missedSeconds, 10 * 2);
});

test('a tracker seeded from a partial recording carries on where it stopped', () => {
	const tracker = createLiveTracker({ lastLiveSeq: 9060 });
	const taken = tracker.take(parse('twitch-sliding-1'));
	assert.deepEqual(taken.fresh.map((s) => s.liveSeq), [9061, 9062, 9063, 9064, 9065, 9066]);
	assert.deepEqual(tracker.snapshot().lastLiveSeq, 9066);
});

test('without any numbering, the program date time keeps a new session from repeating', () => {
	const text = (start) =>
		`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${start}\n` +
		[0, 1, 2].map((i) => `#EXT-X-PROGRAM-DATE-TIME:2026-12-23T10:00:0${2 * (start + i)}.000Z\n#EXTINF:2.0,\n${start + i}.ts`).join('\n');
	const tracker = createLiveTracker();
	tracker.take(parseLivePlaylist(text(0), URL_BASE)); // 10:00:00 – 10:00:06
	tracker.newSession();
	const taken = tracker.take(parseLivePlaylist(text(2).replace('MEDIA-SEQUENCE:2', 'MEDIA-SEQUENCE:0'), URL_BASE));
	assert.deepEqual(taken.fresh.map((s) => s.url.split('/').pop()), ['3.ts', '4.ts']);
});

test('the poll interval follows the target duration, halved when nothing changed', () => {
	assert.equal(pollDelaySeconds({ targetDuration: 6 }, true), 6);
	assert.equal(pollDelaySeconds({ targetDuration: 6 }, false), 3);
	assert.equal(pollDelaySeconds({ targetDuration: 60 }, true), 10);
	assert.equal(pollDelaySeconds({ targetDuration: 1 }, false), 1);
	assert.equal(pollDelaySeconds({ targetDuration: null }, true), 6);
});

// --- recordLive, with the network replaced by playlists served from a list ---

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-live-'));
	return { dir, target: join(dir, 'out.mp4.part'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Serves `playlists` in order (each a text, or an Error to throw), then keeps
 * serving the last one. Segments come back as their own file name in brackets,
 * so the order and the repeats in the file can be read straight off it.
 */
function fakeNetwork(playlists, { failSegments = [], onPoll } = {}) {
	let poll = 0;
	let clock = 0;
	const fetched = [];
	return {
		fetched,
		deps: {
			getText: async () => {
				const item = playlists[Math.min(poll, playlists.length - 1)];
				poll += 1;
				onPoll?.(poll);
				if (item instanceof Error) throw item;
				return item;
			},
			fetchSegment: async (url) => {
				const name = url.split('/').pop();
				fetched.push(name);
				if (failSegments.includes(name)) throw new Error('HTTP 500');
				return Buffer.from(`[${name}]`);
			},
			sleep: async () => {
				clock += 1000;
			},
			now: () => clock,
		},
		get polls() {
			return poll;
		},
	};
}

function gone(status) {
	const error = new UserFacingError(`cdn returned HTTP ${status}.`);
	error.status = status;
	return error;
}

const pieces = (file) => readFileSync(file, 'utf8').match(/\[[^\]]+\]/g) ?? [];

test('recordLive appends each new segment once, in order, until the playlist ends', async () => {
	const { target, cleanup } = scratch();
	try {
		const ended = fixture('kick-2').trimEnd() + '\n#EXT-X-ENDLIST\n';
		const net = fakeNetwork([fixture('kick-1'), fixture('kick-2'), ended]);
		const result = await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', deps: net.deps });

		assert.equal(result.reason, 'ended');
		const expected = Array.from({ length: 17 }, (_, i) => `[k-${28500 + i}.ts]`);
		assert.deepEqual(pieces(target), expected);
		assert.equal(result.segments, 17);
		assert.equal(result.seconds, 34);
		assert.equal(result.bytes, expected.join('').length);
	} finally {
		cleanup();
	}
});

test('recordLive leaves adverts out of the file and says when they start and stop', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = fakeNetwork([fixture('twitch-preroll-full'), fixture('twitch-sliding-1') + '#EXT-X-ENDLIST\n']);
		const events = [];
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			onEvent: (event) => events.push(event),
			deps: net.deps,
		});

		assert.ok(!net.fetched.some((name) => Number(name.match(/\d+/)[0]) < 16), 'no advert segment is even fetched');
		assert.deepEqual(pieces(target), Array.from({ length: 18 }, (_, i) => `[seg-${16 + i}.ts]`));
		assert.equal(Math.round(result.advertSeconds * 1000), 30_235);
		assert.deepEqual(events.map((e) => e.type), ['advert-start', 'advert-end']);
	} finally {
		cleanup();
	}
});

test('recordLive treats a playlist that has gone, on a channel no longer live, as the end', async () => {
	const { target, cleanup } = scratch();
	try {
		let asked = 0;
		const net = fakeNetwork([fixture('kick-1'), gone(404)]);
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => {
				asked += 1;
				return null;
			},
			target,
			broadcast: 'b1',
			deps: net.deps,
		});
		assert.equal(result.reason, 'ended');
		assert.equal(asked, 1);
		assert.equal(result.segments, 14);
	} finally {
		cleanup();
	}
});

test('recordLive picks a still-live broadcast up again from a fresh playlist, without repeats', async () => {
	const { target, cleanup } = scratch();
	try {
		const urls = [];
		const net = fakeNetwork([fixture('twitch-sliding-1'), gone(403), fixture('twitch-preroll-full'), fixture('twitch-sliding-2') + '#EXT-X-ENDLIST\n']);
		const getText = net.deps.getText;
		net.deps.getText = async (url, options) => {
			urls.push(url);
			return getText(url, options);
		};
		const events = [];
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => 'https://cdn.example.net/live/fresh.m3u8',
			target,
			broadcast: 'b1',
			onEvent: (event) => events.push(event.type),
			deps: net.deps,
		});

		assert.equal(result.reason, 'ended');
		assert.equal(urls.at(-1), 'https://cdn.example.net/live/fresh.m3u8');
		assert.ok(events.includes('reopened'));
		// 18–33 from the first session; the second has 34 and 35 that are new.
		const names = pieces(target);
		assert.equal(new Set(names).size, names.length, 'no segment twice');
		assert.deepEqual(names.at(0), '[seg-18.ts]');
		assert.deepEqual(names.at(-1), '[seg-35.ts]');
	} finally {
		cleanup();
	}
});

test('recordLive stops on abort and leaves a file made of whole segments', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const net = fakeNetwork([fixture('kick-1'), fixture('kick-2')], { onPoll: (n) => n === 2 && controller.abort() });
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			signal: controller.signal,
			deps: net.deps,
		});
		assert.equal(result.reason, 'interrupted');
		assert.equal(pieces(target).length, 14);
		assert.equal(readFileSync(target, 'utf8'), pieces(target).join(''));
	} finally {
		cleanup();
	}
});

test('a second run on the same broadcast carries the partial recording on, with nothing repeated', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const first = fakeNetwork([fixture('kick-1'), fixture('kick-1')], { onPoll: (n) => n === 2 && controller.abort() });
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', quality: '160p30', signal: controller.signal, deps: first.deps });

		assert.equal(await partialBelongs(target, { broadcast: 'b1', quality: '160p30' }), true);
		assert.equal(await partialBelongs(target, { broadcast: 'b2', quality: '160p30' }), false);
		assert.equal(await partialBelongs(target, { broadcast: 'b1', quality: '720p60' }), false);

		// A crash part way through a write leaves bytes the record does not cover.
		writeFileSync(target, '[half', { flag: 'a' });

		const second = fakeNetwork([fixture('kick-2') + '#EXT-X-ENDLIST\n']);
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			quality: '160p30',
			append: true,
			deps: second.deps,
		});

		assert.deepEqual(pieces(target), Array.from({ length: 17 }, (_, i) => `[k-${28500 + i}.ts]`));
		assert.equal(readFileSync(target, 'utf8').includes('[half'), false);
		assert.equal(result.segments, 17);
		assert.equal(result.seconds, 34);
	} finally {
		cleanup();
	}
});

test('a segment that cannot be fetched is skipped and reported, and recording carries on', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = fakeNetwork([fixture('ended')], { failSegments: ['k-900.ts'] });
		const events = [];
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			onEvent: (event) => events.push(event),
			deps: net.deps,
		});
		assert.deepEqual(pieces(target), ['[k-901.ts]']);
		assert.equal(result.missedSeconds, 2);
		assert.deepEqual(events, [{ type: 'missed', seconds: 2, why: 'failed' }]);
	} finally {
		cleanup();
	}
});

test('a fragmented-MP4 recording starts with its init segment, written once', async () => {
	const { target, cleanup } = scratch();
	try {
		const fmp4 = (from) =>
			`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${from}\n#EXT-X-MAP:URI="init.mp4"\n` +
			[0, 1].map((i) => `#EXTINF:2.0,live\nf-${from + i}.m4s`).join('\n') +
			'\n';
		const net = fakeNetwork([fmp4(0), fmp4(1) + '#EXT-X-ENDLIST\n']);
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', deps: net.deps });
		assert.deepEqual(pieces(target), ['[init.mp4]', '[f-0.m4s]', '[f-1.m4s]', '[f-2.m4s]']);
		assert.equal((await readLiveState(target)).format, 'fmp4');
	} finally {
		cleanup();
	}
});

test('an init segment that fails once costs one segment, not the recording', async () => {
	const { target, cleanup } = scratch();
	try {
		const fmp4 = (from) =>
			`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${from}\n#EXT-X-MAP:URI="init.mp4"\n` +
			[0, 1].map((i) => `#EXTINF:2.0,live\nf-${from + i}.m4s`).join('\n') +
			'\n';
		const net = fakeNetwork([fmp4(0), fmp4(1) + '#EXT-X-ENDLIST\n']);
		const fetchSegment = net.deps.fetchSegment;
		let initTries = 0;
		net.deps.fetchSegment = async (url, ...rest) => {
			if (url.endsWith('/init.mp4') && initTries++ === 0) throw new Error('HTTP 500');
			return fetchSegment(url, ...rest);
		};
		const events = [];
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			onEvent: (event) => events.push(event),
			deps: net.deps,
		});
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[init.mp4]', '[f-1.m4s]', '[f-2.m4s]']);
		assert.deepEqual(events, [{ type: 'missed', seconds: 2, why: 'failed' }]);
	} finally {
		cleanup();
	}
});

test('Ctrl+C while the init segment is being fetched stops the recording cleanly', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const net = fakeNetwork(['#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,live\nf-0.m4s\n']);
		net.deps.fetchSegment = async (url) => {
			if (url.endsWith('/init.mp4')) {
				// What the real fetchSegment does once its signal fires.
				controller.abort();
				throw new Error('aborted');
			}
			return Buffer.from('[segment]');
		};
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			signal: controller.signal,
			deps: net.deps,
		});
		assert.equal(result.reason, 'interrupted');
		assert.equal(result.segments, 0);
	} finally {
		cleanup();
	}
});

test('a stream that switches format part way through stops the recording, keeping what came before', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = fakeNetwork([
			'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,live\nt-0.ts\n',
			'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,live\nf-1.m4s\n',
		]);
		const result = await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', deps: net.deps });
		assert.equal(result.reason, 'format');
		assert.deepEqual(pieces(target), ['[t-0.ts]']);
	} finally {
		cleanup();
	}
});

test('recording stops while there is still room on the disk for the MP4', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = fakeNetwork([fixture('kick-1'), fixture('kick-2')]);
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => null,
			target,
			broadcast: 'b1',
			freeBytes: () => 100 * 1024 * 1024,
			deps: net.deps,
		});
		assert.equal(result.reason, 'disk');
		assert.equal(result.segments, 14);
	} finally {
		cleanup();
	}
});

test('a broadcast that stops sending anything, while still listed as live, ends as stalled', async () => {
	const { target, cleanup } = scratch();
	try {
		let reopened = 0;
		const net = fakeNetwork([fixture('kick-1')]);
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => {
				reopened += 1;
				return 'https://cdn.example.net/live/again.m3u8';
			},
			target,
			broadcast: 'b1',
			deps: net.deps,
		});
		assert.equal(result.reason, 'stalled');
		assert.ok(reopened >= 2);
		assert.equal(result.segments, 14);
	} finally {
		cleanup();
	}
});

test('the partial recording is described by a record kept beside it', async () => {
	const { target, cleanup } = scratch();
	try {
		const net = fakeNetwork([fixture('ended')]);
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 42, quality: '480p30', deps: net.deps });
		assert.ok(existsSync(liveStatePath(target)));
		const state = await readLiveState(target);
		assert.equal(state.broadcast, '42');
		assert.equal(state.quality, '480p30');
		assert.equal(state.format, 'ts');
		assert.equal(state.lastLiveSeq, 901);
		assert.equal(state.bytes, readFileSync(target).length);
	} finally {
		cleanup();
	}
});

test('a write that takes only part of a segment does not lose the rest of it', async () => {
	const { open } = await import('node:fs/promises');
	const { dir, target, cleanup } = scratch();
	const probe = await open(join(dir, 'probe'), 'w');
	const proto = Object.getPrototypeOf(probe);
	await probe.close();
	const { write } = proto;
	proto.write = function (data, ...rest) {
		return write.call(this, Buffer.isBuffer(data) ? data.subarray(0, 3) : data, ...rest);
	};
	try {
		const net = fakeNetwork([fixture('ended')]);
		const result = await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', deps: net.deps });
		assert.equal(readFileSync(target).length, result.bytes);
		assert.equal(pieces(target).length, result.segments);
	} finally {
		proto.write = write;
		cleanup();
	}
});

test('a record that cannot be written leaves the previous one as it was', async () => {
	const { target, cleanup } = scratch();
	try {
		const first = fakeNetwork([fixture('kick-1') + '\n#EXT-X-ENDLIST\n']);
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', deps: first.deps });
		const before = readFileSync(liveStatePath(target), 'utf8');

		// A folder where the new record is written stands in for a full disk.
		mkdirSync(`${target}.tmp`);
		const second = fakeNetwork([fixture('kick-2') + '\n#EXT-X-ENDLIST\n']);
		await assert.rejects(
			recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', append: true, deps: second.deps }),
			(error) => error instanceof UserFacingError && /Writing the download failed/.test(error.message)
		);
		assert.equal(readFileSync(liveStatePath(target), 'utf8'), before);
	} finally {
		cleanup();
	}
});

test('a live playlist packing segments by byte range is refused', () => {
	assert.throws(
		() => parseLivePlaylist('#EXTM3U\n#EXT-X-BYTERANGE:100@0\n#EXTINF:2,live\na.ts\n', URL_BASE),
		(error) => error instanceof UserFacingError && /packs several segments/.test(error.message)
	);
});

const fmp4Live = (from, count = 2) =>
	`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${from}\n#EXT-X-MAP:URI="init.mp4"\n` +
	Array.from(
		{ length: count },
		(_, i) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.UTC(2026, 11, 1) + (from + i) * 2000).toISOString()}\n#EXTINF:2.0,live\nf-${from + i}.m4s`
	).join('\n') +
	'\n';

test('a fragmented-MP4 recording carried on by a second run gets no second init', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const first = fakeNetwork([fmp4Live(0), fmp4Live(0)], { onPoll: (n) => n === 2 && controller.abort() });
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', signal: controller.signal, deps: first.deps });
		assert.deepEqual(pieces(target), ['[init.mp4]', '[f-0.m4s]', '[f-1.m4s]']);

		const second = fakeNetwork([fmp4Live(1, 3) + '#EXT-X-ENDLIST\n']);
		const result = await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', append: true, deps: second.deps });
		assert.equal(result.reason, 'ended');
		assert.deepEqual(pieces(target), ['[init.mp4]', '[f-0.m4s]', '[f-1.m4s]', '[f-2.m4s]', '[f-3.m4s]']);
	} finally {
		cleanup();
	}
});

test('a fragmented-MP4 partial that does not begin with this init is not extended', async () => {
	const { target, cleanup } = scratch();
	try {
		const controller = new AbortController();
		const first = fakeNetwork([fmp4Live(0), fmp4Live(0)], { onPoll: (n) => n === 2 && controller.abort() });
		await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', signal: controller.signal, deps: first.deps });
		const before = readFileSync(target, 'utf8');

		// The same broadcast, but its init now holds different bytes: fragments
		// appended to the old one would make a file nothing can play.
		const second = fakeNetwork([fmp4Live(2) + '#EXT-X-ENDLIST\n']);
		const fetchSegment = second.deps.fetchSegment;
		second.deps.fetchSegment = async (url) => (url.endsWith('init.mp4') ? Buffer.from('[INIT.mp4]') : fetchSegment(url));
		const result = await recordLive({ playlistUrl: URL_BASE, reopen: async () => null, target, broadcast: 'b1', append: true, deps: second.deps });
		assert.equal(result.reason, 'format');
		assert.equal(readFileSync(target, 'utf8'), before);
	} finally {
		cleanup();
	}
});

test('a reopen that fails is asked again on a later round rather than ending the recording', async () => {
	const { target, cleanup } = scratch();
	try {
		let asked = 0;
		const net = fakeNetwork([fixture('kick-1'), gone(404)]);
		const result = await recordLive({
			playlistUrl: URL_BASE,
			reopen: async () => {
				asked += 1;
				if (asked === 1) throw new Error('network down');
				return null;
			},
			target,
			broadcast: 'b1',
			deps: net.deps,
		});
		assert.equal(result.reason, 'ended');
		assert.equal(asked, 2);
		assert.equal(result.segments, 14);
	} finally {
		cleanup();
	}
});
