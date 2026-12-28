import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { waitForLive } from '../src/cli.js';
import { fetchSegment } from '../src/downloader.js';
import { createLiveTracker, parseLivePlaylist, recordLive } from '../src/live.js';
import { acquireLock } from '../src/lock.js';
import * as kick from '../src/providers/kick.js';
import { UserFacingError } from '../src/util.js';

const URL_BASE = 'https://cdn.example.net/live/index.m3u8';
const START = Date.parse('2026-12-28T10:00:00Z');
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const piece = (n, title = 'live') =>
	`#EXT-X-PROGRAM-DATE-TIME:${new Date(START + n * 2000).toISOString()}\n#EXTINF:2.0,${title}\n${title === 'live' ? 's' : 'ad'}${n}.ts`;
const list = (seq, body, ended = false) =>
	`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${seq}\n${body}\n${ended ? '#EXT-X-ENDLIST\n' : ''}`;
const dated = (from, to, ended) => list(from, range(from, to).map((n) => piece(n)).join('\n'), ended);
const numbered = (from, to, ended) => list(from, `#EXT-X-TWITCH-LIVE-SEQUENCE:${from}\n${range(from, to).map((n) => piece(n)).join('\n')}`, ended);
const parse = (text) => parseLivePlaylist(text, URL_BASE);

async function withDir(body) {
	const dir = mkdtempSync(join(tmpdir(), 'live-edges-'));
	try {
		return await body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** One recording over a list of playlists, or errors, each the answer to one look. */
async function record(target, looks, { append = false, fromStart = false, playlistUrl = URL_BASE, reopen = async () => null } = {}) {
	let look = 0;
	let clock = 0;
	const events = [];
	const result = await recordLive({
		playlistUrl,
		reopen,
		target,
		broadcast: 'b',
		append,
		fromStart,
		onEvent: (event) => events.push(event),
		deps: {
			getText: async () => {
				const answer = looks[Math.min(look++, looks.length - 1)];
				if (answer instanceof Error) throw answer;
				return answer;
			},
			fetchSegment: async (url) => Buffer.from(`[${url.split('/').pop().replace('.ts', '')}]`),
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
		},
	});
	return { ...result, events, text: readFileSync(target, 'utf8') };
}

const stoppedAt5 = () => {
	const tracker = createLiveTracker();
	tracker.take(parse(numbered(0, 5)));
	return tracker.snapshot();
};

test('what passed between two runs is counted also when the second begins with adverts', () => {
	const tracker = createLiveTracker(stoppedAt5());
	const adverts = range(100, 103).map((n) => piece(n, 'Amazon|1')).join('\n');
	assert.equal(tracker.take(parse(list(0, adverts))).missedSeconds, 0);
	const later = `${adverts}\n#EXT-X-DISCONTINUITY\n#EXT-X-TWITCH-LIVE-SEQUENCE:106\n${range(106, 108).map((n) => piece(n)).join('\n')}`;
	const taken = tracker.take(parse(list(0, later)));
	assert.equal(taken.fresh.length, 3);
	assert.equal(taken.missedSeconds, 200);
	// Counted once.
	assert.equal(tracker.take(parse(list(4, `#EXT-X-TWITCH-LIVE-SEQUENCE:106\n${range(106, 109).map((n) => piece(n)).join('\n')}`))).missedSeconds, 0);
});

test('without broadcast numbers the dates say what passed between two sessions', () => {
	const tracker = createLiveTracker({ lastPdt: START + 12_000 });
	assert.equal(tracker.take(parse(dated(106, 110))).missedSeconds, 200);

	// Pieces that follow on, a rounding apart, are no gap.
	const next = createLiveTracker({ lastPdt: START + 12_000 - 40 });
	const taken = next.take(parse(dated(4, 8)));
	assert.equal(taken.fresh.length, 3);
	assert.equal(taken.missedSeconds, 0);
	// Within the session the media sequence still decides.
	assert.equal(next.take(parse(dated(11, 12))).missedSeconds, 4);
	// A break while the recording runs is the broadcaster's own.
	next.newSession();
	assert.equal(next.take(parse(dated(60, 61))).missedSeconds, 0);
});

test('a first recording has missed nothing', () => {
	assert.equal(createLiveTracker().take(parse(dated(106, 110))).missedSeconds, 0);
	assert.equal(createLiveTracker().take(parse(numbered(106, 110))).missedSeconds, 0);
});

test('a file that lost its end goes back to the last whole piece it has', async () => {
	await withDir(async (dir) => {
		const live = join(dir, 'live.part');
		await record(live, [numbered(0, 5, true)]);
		truncateSync(live, 10); // [s0][s1] and half of [s2]
		const on = await record(live, [numbered(0, 7, true)], { append: true });
		assert.equal(on.text, range(0, 7).map((n) => `[s${n}]`).join(''));
		assert.equal(on.seconds, 16);
		assert.equal(on.missedSeconds, 0);

		// Out of the window by then: missing, and said so.
		truncateSync(live, 10);
		const late = await record(live, [numbered(6, 9, true)], { append: true });
		assert.equal(late.text, '[s0][s1][s6][s7][s8][s9]');
		assert.equal(late.seconds, 12);
		assert.equal(late.missedSeconds, 8);
	});
});

test('a --from-start recording that lost its end fetches it again', async () => {
	await withDir(async (dir) => {
		const target = join(dir, 'start.part');
		await record(target, [numbered(0, 5, true)], { fromStart: true });
		truncateSync(target, 10);
		const on = await record(target, [numbered(0, 7, true)], { append: true, fromStart: true });
		assert.equal(on.text, range(0, 7).map((n) => `[s${n}]`).join(''));
		assert.equal(on.seconds, 16);
	});
});

test('a long loss while catching up is fetched again as well', async () => {
	await withDir(async (dir) => {
		const target = join(dir, 'long.part');
		const all = range(0, 499).map((n) => `[s${n}]`).join('');
		await record(target, [numbered(0, 499, true)], { fromStart: true });
		assert.ok(JSON.parse(readFileSync(`${target}.live`, 'utf8')).marks.length < 70);
		truncateSync(target, 2000);
		const on = await record(target, [numbered(0, 499, true)], { append: true, fromStart: true });
		assert.equal(on.text, all);
		assert.equal(on.missedSeconds, 0);
	});
});

test('a loss that reaches past every piece on record is reported', async () => {
	await withDir(async (dir) => {
		const target = join(dir, 'old.part');
		await record(target, [numbered(0, 5, true)]);
		const { marks, ...older } = JSON.parse(readFileSync(`${target}.live`, 'utf8'));
		assert.equal(marks.length, 6);
		writeFileSync(`${target}.live`, JSON.stringify(older));
		truncateSync(target, 12);
		const on = await record(target, [numbered(4, 7, true)], { append: true });
		assert.equal(on.missedSeconds, 6);
		assert.equal(on.seconds, 10);
		assert.deepEqual(on.events, [{ type: 'missed', seconds: 6, why: 'lost' }]);
	});
});

test('another recording that lists nothing yet does not begin the file again', async () => {
	await withDir(async (dir) => {
		const target = join(dir, 'moved.part');
		const gone = Object.assign(new UserFacingError('gone'), { status: 404 });
		const looks = [numbered(0, 4), gone, '#EXTM3U\n#EXT-X-TARGETDURATION:2\n', numbered(0, 6, true)];
		const result = await record(target, looks, { fromStart: true, reopen: async () => 'https://cdn.example.net/other/index.m3u8' });
		assert.equal(result.text, range(0, 6).map((n) => `[s${n}]`).join(''));
	});
});

test('a live piece that only trickles in is given up on', async () => {
	const timers = new Set();
	const server = createServer((request, response) => {
		response.writeHead(200);
		timers.add(setInterval(() => response.write('x'), 50));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		const started = Date.now();
		const url = `http://127.0.0.1:${server.address().port}/s0.ts`;
		await assert.rejects(fetchSegment(url, null, null, null, { withinMs: 300 }), /not all there after/);
		assert.ok(Date.now() - started < 5000);
	} finally {
		for (const timer of timers) clearInterval(timer);
		server.closeAllConnections?.();
		server.close();
	}
});

test('a lock from before the computer started belongs to nobody, whatever has its pid now', { skip: process.platform !== 'linux' }, async () => {
	await withDir(async (dir) => {
		const output = join(dir, 'video.mp4');
		const lock = `${output}.lock`;
		const own = await acquireLock(output);
		const ours = JSON.parse(readFileSync(lock, 'utf8'));
		await (own.release ?? own)();
		// The process that started this one: running, and not this one.
		const other = { ...ours, pid: process.ppid, id: 'x' };
		writeFileSync(lock, JSON.stringify(other));
		await assert.rejects(acquireLock(output), /already writing/);
		// One written by an earlier version says nothing about it.
		writeFileSync(lock, JSON.stringify({ ...other, boot: undefined }));
		await assert.rejects(acquireLock(output), /already writing/);

		writeFileSync(lock, JSON.stringify({ ...other, boot: 'another' }));
		const held = await acquireLock(output);
		await (held.release ?? held)();
	});
});

test('Ctrl+C is not kept waiting by a site that does not answer', async (t) => {
	// Never answers, and ends only when told to.
	const hang = (url, { signal }) =>
		new Promise((resolve, reject) => {
			if (signal.aborted) reject(signal.reason);
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		});
	t.mock.method(globalThis, 'fetch', hang);

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	const started = Date.now();
	await assert.rejects(kick.getLive('someone', { signal: controller.signal }));
	await assert.rejects(kick.getLiveArchive({ channel: 'someone' }, { signal: controller.signal }));

	// While --wait asks whether the channel is live yet.
	let asked = 0;
	const provider = {
		key: 'kick',
		label: 'Kick',
		getLive: async (channel, options) => {
			asked += 1;
			if (asked === 1) return null;
			setTimeout(() => process.emit('SIGINT'), 20);
			return kick.getLive(channel, options);
		},
	};
	assert.equal(await waitForLive(provider, 'someone', { wait: true }, { wait: async () => {} }), null);
	assert.ok(Date.now() - started < 5000);
});
