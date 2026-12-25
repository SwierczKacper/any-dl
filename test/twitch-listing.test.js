import assert from 'node:assert/strict';
import test from 'node:test';

import { clipSpan, joinVodPages, windowClips } from '../src/providers/twitch.js';

/**
 * Twitch answers only the first page of a listing, so its clips are reached by
 * narrowing a time window until each one fits a page. These tests stand in for
 * Twitch with a channel held in memory: a window's page is its clips most
 * viewed first, cut at `pageSize`, with `more` when some were cut — which is
 * what the real listing does, rounding the window to ten-minute stretches.
 */
const BUCKET = 10 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

function channel(clips, pageSize = 3) {
	const requests = [];
	const fetchWindow = async (from, to) => {
		requests.push([from, to]);
		const lo = Math.floor(from / BUCKET) * BUCKET;
		const hi = Math.floor(to / BUCKET) * BUCKET;
		const inside = clips
			.filter((clip) => {
				const at = Math.floor(Date.parse(clip.startTime) / BUCKET) * BUCKET;
				return at >= lo && at < hi;
			})
			.sort((a, b) => b.views - a.views);
		return { clips: inside.slice(0, pageSize), more: inside.length > pageSize };
	};
	return { fetchWindow, requests };
}

const clipAt = (id, minutes, views) => ({ id, views, startTime: new Date(T0 + minutes * 60_000).toISOString() });
const ids = (clips) => clips.map((clip) => clip.id).sort();
const quick = { wait: async () => {}, pauseMs: 0 };

// Ten clips spread over a day, one every couple of hours.
const DAY = Array.from({ length: 10 }, (_, i) => clipAt(`c${i}`, i * 140, (i + 1) * 10));

test('windowClips narrows windows until every clip of the span is reached', async () => {
	const site = channel(DAY);
	const clips = await windowClips({ ...site, start: T0, end: T0 + 24 * 3600_000, ...quick });
	assert.deepEqual(ids(clips), ids(DAY));
	for (const [from, to] of site.requests) {
		assert.equal(from % BUCKET, 0, 'windows are whole ten-minute stretches');
		assert.equal(to % BUCKET, 0);
	}
});

test('a window that fits in one page is not split', async () => {
	const site = channel(DAY, 100);
	await windowClips({ ...site, start: T0, end: T0 + 24 * 3600_000, ...quick });
	assert.equal(site.requests.length, 1);
});

test('with --min-views a window is not split once its page ends below the floor', async () => {
	const all = await windowClips({ ...channel(DAY), start: T0, end: T0 + 24 * 3600_000, ...quick });
	const site = channel(DAY);
	const kept = await windowClips({ ...site, start: T0, end: T0 + 24 * 3600_000, minViews: 85, ...quick });
	assert.deepEqual(ids(kept.filter((clip) => clip.views >= 85)), ['c8', 'c9']);
	assert.equal(site.requests.length, 1, 'the first page already ends below 85 views');
	assert.ok(all.length > kept.length);
});

test('the most viewed n need only the first page when it already holds them', async () => {
	const site = channel(DAY);
	const clips = await windowClips({ ...site, start: T0, end: T0 + 24 * 3600_000, sort: 'views', limit: 2, ...quick });
	assert.equal(site.requests.length, 1);
	assert.deepEqual(
		clips
			.sort((a, b) => b.views - a.views)
			.slice(0, 2)
			.map((clip) => clip.id),
		['c9', 'c8']
	);
});

test('--sort date --limit walks windows newest first and stops once the newest n are known', async () => {
	const full = channel(DAY);
	await windowClips({ ...full, start: T0, end: T0 + 24 * 3600_000, ...quick });

	const site = channel(DAY);
	const clips = await windowClips({ ...site, start: T0, end: T0 + 24 * 3600_000, sort: 'date', limit: 2, ...quick });
	const newest = clips.sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime)).slice(0, 2);
	assert.deepEqual(
		newest.map((clip) => clip.id),
		['c9', 'c8']
	);
	assert.ok(site.requests.length < full.requests.length, 'older windows were never asked for');
	assert.equal(site.requests[1][1], site.requests[0][1], 'the newer half goes first');
});

test('a ten-minute stretch with more clips than a page is said, with the views that may be missing', async () => {
	const busy = [...DAY, clipAt('b1', 601, 7), clipAt('b2', 602, 5), clipAt('b3', 603, 4), clipAt('b4', 604, 2)];
	const notes = [];
	const clips = await windowClips({ ...channel(busy), start: T0, end: T0 + 24 * 3600_000, onLimit: (n) => notes.push(n), ...quick });
	assert.ok(!clips.some((clip) => clip.id === 'b4'));
	assert.equal(notes.length, 1);
	assert.match(notes[0], /at most 100 clips made within ten minutes of each other, and one ten-minute stretch held more; clips there with 4 views or fewer may be missing/);
});

test('a stretch too busy to read in full is not reported when --min-views rules its leftovers out', async () => {
	const busy = [...DAY, clipAt('b1', 601, 7), clipAt('b2', 602, 5), clipAt('b3', 603, 4), clipAt('b4', 604, 2)];
	const notes = [];
	await windowClips({ ...channel(busy), start: T0, end: T0 + 24 * 3600_000, minViews: 6, onLimit: (n) => notes.push(n), ...quick });
	assert.deepEqual(notes, []);
});

test('HTTP 429 is waited out, and a refusal that lasts keeps what was listed', async () => {
	const waits = [];
	const site = channel(DAY);
	let refusing = false;
	const fetchWindow = async (from, to) => {
		if (refusing) {
			const error = new Error('HTTP 429');
			error.status = 429;
			throw error;
		}
		refusing = site.requests.length >= 2;
		return site.fetchWindow(from, to);
	};
	const notes = [];
	const clips = await windowClips({
		fetchWindow,
		start: T0,
		end: T0 + 24 * 3600_000,
		onLimit: (n) => notes.push(n),
		wait: async (ms) => waits.push(ms),
		pauseMs: 0,
		rateLimitWaits: [1, 2],
	});
	assert.ok(clips.length > 0);
	assert.deepEqual(waits.filter((ms) => ms > 0), [1, 2]);
	assert.match(notes[0], /Twitch stopped answering after \d+ requests \(HTTP 429/);
});

test('HTTP 429 before anything was listed is an error the user can act on', async () => {
	const fetchWindow = async () => {
		const error = new Error('HTTP 429');
		error.status = 429;
		throw error;
	};
	await assert.rejects(
		windowClips({ fetchWindow, start: T0, end: T0 + BUCKET * 4, wait: async () => {}, pauseMs: 0, rateLimitWaits: [] }),
		/Twitch is refusing to list clips right now/
	);
});

test('any other failure is not swallowed', async () => {
	const fetchWindow = async () => {
		throw new Error('boom');
	};
	await assert.rejects(windowClips({ fetchWindow, start: T0, end: T0 + BUCKET, ...quick }), /boom/);
});

test('clipSpan counts the period back from now, narrows it with --since and reaches past now', () => {
	const now = Date.parse('2026-12-23T12:00:00Z');
	assert.deepEqual(clipSpan({ period: 'week', now }), { start: now - 7 * 86_400_000, end: now + BUCKET });
	assert.equal(clipSpan({ period: 'all', now }).start, Date.UTC(2016, 4, 1));
	assert.equal(clipSpan({ period: 'all', since: new Date('2026-01-01T00:00:00Z'), now }).start, Date.parse('2026-01-01T00:00:00Z'));
	// --since further back than the period does not widen it.
	assert.equal(clipSpan({ period: 'day', since: new Date('2026-01-01T00:00:00Z'), now }).start, now - 86_400_000);
});

const vod = (id, startTime) => ({ id, startTime });

test('joinVodPages makes one listing of two that meet, with no gap', () => {
	const newest = { vods: [vod('4', '2026-12-04'), vod('3', '2026-12-03'), vod('2', '2026-12-02')], total: 4 };
	const oldest = { vods: [vod('1', '2026-12-01'), vod('2', '2026-12-02'), vod('3', '2026-12-03')] };
	const { vods, gap } = joinVodPages(newest, oldest);
	assert.deepEqual(
		vods.map((v) => v.id),
		['4', '3', '2', '1']
	);
	assert.equal(gap, null);
});

test('joinVodPages says where the unreachable middle is when the pages do not meet', () => {
	const newest = { vods: [vod('9', '2026-12-09'), vod('8', '2026-12-08')], total: 9 };
	const oldest = { vods: [vod('1', '2026-12-01'), vod('2', '2026-12-02')] };
	const { vods, gap } = joinVodPages(newest, oldest);
	assert.deepEqual(
		vods.map((v) => v.id),
		['9', '8', '2', '1']
	);
	assert.deepEqual(gap, { after: '2026-12-02', before: '2026-12-08', missing: 5 });
});

test('joinVodPages reports no gap when two pages meet end to end and make up the total', () => {
	const newest = { vods: [vod('4', '2026-12-04'), vod('3', '2026-12-03')], total: 4 };
	const oldest = { vods: [vod('1', '2026-12-01'), vod('2', '2026-12-02')] };
	const { vods, gap } = joinVodPages(newest, oldest);
	assert.equal(vods.length, 4);
	assert.equal(gap, null);
	// Without a total nothing says the pages meet, so the warning stays.
	assert.notEqual(joinVodPages({ ...newest, total: null }, oldest).gap, null);
});
