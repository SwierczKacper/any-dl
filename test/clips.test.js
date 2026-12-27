import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
	alreadySaved,
	BULK_CLIP_TEMPLATE,
	clipPagingDone,
	periodForSince,
	planClipListing,
	selectClips,
} from '../src/batch.js';
import { downloadMedia } from '../src/cli.js';
import { expandTemplate } from '../src/naming.js';
import { clipListing as kickListing, normalizeClip, pageClips } from '../src/providers/kick.js';
import { clipListing as twitchListing } from '../src/providers/twitch.js';

const clip = (id, views, startTime, title = id) => ({ kind: 'clip', id, views, startTime, title, channel: 'c' });

const CLIPS = [
	clip('a', 50, '2026-12-20T10:00:00Z'),
	clip('b', 900, '2026-12-01T10:00:00Z'),
	clip('c', 10, '2026-12-22T10:00:00Z'),
	clip('d', 900, '2026-12-10T10:00:00Z'),
	clip('e', 300, null),
];
const ids = (items) => items.map((item) => item.id);

// --- the period buckets -------------------------------------------------------

test('periodForSince picks the narrowest bucket that still reaches back far enough', () => {
	const now = new Date('2026-12-23T12:00:00Z');
	assert.equal(periodForSince(null, now), 'all');
	assert.equal(periodForSince(new Date('2026-12-23T00:00:00Z'), now), 'day');
	assert.equal(periodForSince(new Date('2026-12-22T12:00:00Z'), now), 'day');
	assert.equal(periodForSince(new Date('2026-12-22T11:59:00Z'), now), 'week');
	assert.equal(periodForSince(new Date('2026-12-16T12:00:00Z'), now), 'week');
	assert.equal(periodForSince(new Date('2026-12-01T00:00:00Z'), now), 'month');
	assert.equal(periodForSince(new Date('2026-11-01T00:00:00Z'), now), 'all');
});

test('planClipListing asks Kick for what was asked, in both orders', () => {
	const now = new Date('2026-12-23T12:00:00Z');
	assert.deepEqual(planClipListing(kickListing, { sort: 'date', period: 'week' }), { sort: 'date', period: 'week', notes: [] });
	assert.deepEqual(planClipListing(kickListing, {}), { sort: 'views', period: 'all', notes: [] });
	// An explicit --period wins over the one --since would choose.
	assert.equal(planClipListing(kickListing, { period: 'all', since: new Date('2026-12-22T00:00:00Z'), now }).period, 'all');
	assert.equal(planClipListing(kickListing, { since: new Date('2026-12-22T00:00:00Z'), now }).period, 'week');
});

test('planClipListing asks Twitch for either order, since its windows make date order real', () => {
	assert.deepEqual(planClipListing(twitchListing, { sort: 'date', period: 'month' }), { sort: 'date', period: 'month', notes: [] });
	assert.deepEqual(planClipListing(twitchListing, { sort: 'views' }).notes, []);
});

test('planClipListing says plainly when a site cannot do the order and it is done here', () => {
	const viewsOnly = { label: 'Somesite', sorts: ['views'], periods: ['all'], cap: 100 };
	const plan = planClipListing(viewsOnly, { sort: 'date', period: 'month' });
	assert.equal(plan.sort, 'views');
	assert.equal(plan.period, 'all');
	assert.equal(plan.notes.length, 1);
	assert.match(plan.notes[0], /Somesite cannot list clips by date, so these are the most viewed of the period \(at most 100\), put in date order here/);
});

// --- choosing and ordering -----------------------------------------------------

test('selectClips puts the most viewed first, newest first among equals', () => {
	assert.deepEqual(ids(selectClips(CLIPS)), ['d', 'b', 'e', 'a', 'c']);
});

test('selectClips --sort date puts the newest first and undated ones last', () => {
	assert.deepEqual(ids(selectClips(CLIPS, { sort: 'date' })), ['c', 'a', 'd', 'b', 'e']);
});

test('selectClips --min-views drops clips below the floor, the floor itself kept', () => {
	assert.deepEqual(ids(selectClips(CLIPS, { minViews: 300 })), ['d', 'b', 'e']);
	assert.deepEqual(ids(selectClips(CLIPS, { minViews: 901 })), []);
});

test('selectClips --since drops older clips and undated ones', () => {
	assert.deepEqual(ids(selectClips(CLIPS, { since: new Date('2026-12-10T00:00:00Z') })), ['d', 'a', 'c']);
});

test('selectClips --limit keeps the first n after filtering, in --sort order', () => {
	assert.deepEqual(ids(selectClips(CLIPS, { limit: 2 })), ['d', 'b']);
	assert.deepEqual(ids(selectClips(CLIPS, { sort: 'date', limit: 2, minViews: 20 })), ['a', 'd']);
});

test('selectClips does not change the list it was given', () => {
	const copy = [...CLIPS];
	selectClips(CLIPS, { sort: 'date', limit: 1 });
	assert.deepEqual(CLIPS, copy);
});

// --- when paging can stop ------------------------------------------------------

test('clipPagingDone stops a views listing once a page ends below --min-views', () => {
	const page = [clip('x', 900, null), clip('y', 400, null)];
	assert.equal(clipPagingDone(page, { sort: 'views', minViews: 500 }), true);
	assert.equal(clipPagingDone(page, { sort: 'views', minViews: 400 }), false);
	// A date listing says nothing about views further on.
	assert.equal(clipPagingDone(page, { sort: 'date', minViews: 500 }), false);
});

test('clipPagingDone stops a date listing once a page ends before --since', () => {
	const page = [clip('x', 1, '2026-12-20T00:00:00Z'), clip('y', 1, '2026-12-05T00:00:00Z')];
	assert.equal(clipPagingDone(page, { sort: 'date', since: new Date('2026-12-10T00:00:00Z') }), true);
	assert.equal(clipPagingDone(page, { sort: 'date', since: new Date('2026-12-01T00:00:00Z') }), false);
	assert.equal(clipPagingDone(page, { sort: 'views', since: new Date('2026-12-10T00:00:00Z') }), false);
});

test('clipPagingDone stops once --limit clips have passed the filters', () => {
	const page = [clip('x', 900, null), clip('y', 10, null), clip('z', 800, null)];
	assert.equal(clipPagingDone(page, { limit: 3 }), true);
	assert.equal(clipPagingDone(page, { limit: 3, minViews: 100, sort: 'date' }), false);
	assert.equal(clipPagingDone(page, { limit: 2, minViews: 100, sort: 'date' }), true);
	assert.equal(clipPagingDone([], { limit: 1 }), false);
});

// --- Kick: paging the web API ----------------------------------------------------

/** A stand-in for the web API: pages of clips, the next cursor, and failures on cue. */
function fakeKick(pages, { failures = {} } = {}) {
	const calls = [];
	const fetchPage = async (cursor) => {
		calls.push(cursor);
		const index = cursor == null ? 0 : Number(cursor);
		if (failures[calls.length] != null) {
			const error = new Error(`HTTP ${failures[calls.length]}`);
			error.status = failures[calls.length];
			throw error;
		}
		return { clips: pages[index], cursor: index + 1 < pages.length ? String(index + 1) : null };
	};
	return { fetchPage, calls };
}

const noWait = async () => {};

test('pageClips follows the cursor to the end, through empty pages, without duplicates', async () => {
	const { fetchPage, calls } = fakeKick([[clip('a', 9, null)], [], [clip('b', 8, null), clip('a', 9, null)]]);
	const clips = await pageClips({ fetchPage, wait: noWait });
	assert.deepEqual(ids(clips), ['a', 'b']);
	assert.deepEqual(calls, [null, '1', '2']);
});

test('pageClips ends when the site hands out the same cursor again', async () => {
	let asked = 0;
	const fetchPage = async () => {
		asked += 1;
		if (asked > 5) throw new Error('still asking');
		return { clips: [{ id: 'a' }], cursor: asked % 2 ? 'one' : 'two' };
	};
	assert.equal((await pageClips({ fetchPage, wait: noWait })).length, 1);
	assert.equal(asked, 3);
});

test('pageClips stops early once nothing further can qualify', async () => {
	const pages = [[clip('a', 900, null), clip('b', 700, null)], [clip('c', 400, null)], [clip('d', 100, null)]];
	const { fetchPage, calls } = fakeKick(pages);
	const clips = await pageClips({ fetchPage, minViews: 500, wait: noWait });
	assert.deepEqual(ids(clips), ['a', 'b', 'c'], 'the page that crossed the floor is kept; filtering comes later');
	assert.equal(calls.length, 2);
});

test('pageClips waits out a 429 and carries on', async () => {
	const waits = [];
	const { fetchPage } = fakeKick([[clip('a', 9, null)], [clip('b', 8, null)]], { failures: { 2: 429 } });
	const clips = await pageClips({ fetchPage, wait: async (ms) => waits.push(ms), pauseMs: 1, rateLimitWaits: [10, 20] });
	assert.deepEqual(ids(clips), ['a', 'b']);
	// The pause after the first page, then the first rate-limit wait.
	assert.deepEqual(waits, [1, 10]);
});

test('pageClips keeps what it has and says so when Kick keeps refusing', async () => {
	const limits = [];
	const { fetchPage } = fakeKick([[clip('a', 9, null)], [clip('b', 8, null)]], { failures: { 2: 429, 3: 429, 4: 429 } });
	const clips = await pageClips({ fetchPage, wait: noWait, rateLimitWaits: [1, 1], onLimit: (message) => limits.push(message) });
	assert.deepEqual(ids(clips), ['a']);
	assert.equal(limits.length, 1);
	assert.match(limits[0], /Kick stopped answering after 1 pages \(HTTP 429, too many requests\): 1 clips were listed/);
});

test('pageClips fails plainly when Kick refuses the very first page', async () => {
	const { fetchPage } = fakeKick([[clip('a', 9, null)]], { failures: { 1: 429, 2: 429 } });
	await assert.rejects(pageClips({ fetchPage, wait: noWait, rateLimitWaits: [1] }), /Kick is refusing to list clips right now/);
});

test('pageClips passes any other failure straight on, and any on the first page', async () => {
	const refused = fakeKick([[clip('a', 9, null)]], { failures: { 1: 400 } });
	await assert.rejects(pageClips({ fetchPage: refused.fetchPage, wait: noWait }), /HTTP 400/);
	assert.equal(refused.calls.length, 1);
	// With nothing listed yet there is nothing to lose, and the failure is said at once.
	const down = fakeKick([[clip('a', 9, null)]], { failures: { 1: 500 } });
	await assert.rejects(pageClips({ fetchPage: down.fetchPage, wait: noWait }), /HTTP 500/);
	assert.equal(down.calls.length, 1);
});

test('pageClips does not lose a long listing to a server error or a dropped connection', async () => {
	const once = fakeKick([[clip('a', 9, null)], [clip('b', 8, null)]], { failures: { 2: 502 } });
	assert.deepEqual(ids(await pageClips({ fetchPage: once.fetchPage, wait: noWait })), ['a', 'b']);

	const limits = [];
	let asked = 0;
	const fetchPage = async () => {
		asked += 1;
		if (asked > 1) throw Object.assign(new Error('Could not reach kick'), { noAnswer: true });
		return { clips: [{ id: 'a' }], cursor: '1' };
	};
	assert.deepEqual(ids(await pageClips({ fetchPage, wait: noWait, rateLimitWaits: [1], onLimit: (message) => limits.push(message) })), ['a']);
	assert.match(limits[0], /stopped answering after 1 pages \(no answer\)/);
});

test('normalizeClip reads both of Kick\'s clip shapes', () => {
	const web = normalizeClip(
		{
			id: 'clip_1',
			title: ' trifugal force ',
			created_at: '2026-12-23T07:21:40.256862Z',
			duration: 30,
			views_count: 43,
			category: { name: 'Just Chatting' },
			channel: { slug: 'xqc' },
			playback_url: 'https://clips.kick.com/clips/e6/clip_1/master.m3u8',
		},
		'xqc'
	);
	assert.equal(web.views, 43);
	assert.equal(web.title, 'trifugal force');
	// Handed to ffmpeg whole, never to the segment downloader: a clip's segments
	// are byte ranges of one file.
	assert.equal(web.directUrl, 'https://clips.kick.com/clips/e6/clip_1/master.m3u8');
	assert.equal(web.masterUrl, null);

	const old = normalizeClip({ id: 'clip_2', views: 355615, clip_url: 'https://clips.kick.com/clips/dh/clip_2/playlist.m3u8' }, 'xqc');
	assert.equal(old.views, 355615);
	assert.equal(old.directUrl, 'https://clips.kick.com/clips/dh/clip_2/playlist.m3u8');
	assert.equal(old.masterUrl, null);
});

// --- names and skipping --------------------------------------------------------

test('the bulk clip name tells apart two clips with the same title and date', () => {
	const one = clip('clip_01AAA', 5, '2026-12-23T07:00:00Z', 'LOL');
	const two = clip('clip_01BBB', 7, '2026-12-23T08:00:00Z', 'LOL');
	const a = expandTemplate(BULK_CLIP_TEMPLATE, one);
	const b = expandTemplate(BULK_CLIP_TEMPLATE, two);
	assert.equal(a, 'c - 2026-12-23 - LOL [clip_01AAA].mp4');
	assert.notEqual(a, b);
});

test('a clip already on disk under its bulk name is skipped without a request', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-clips-'));
	const original = process.stderr.write;
	process.stderr.write = () => true;
	try {
		const saved = clip('clip_01AAA', 5, '2026-12-23T07:00:00Z', 'LOL');
		const fresh = clip('clip_01BBB', 7, '2026-12-23T08:00:00Z', 'LOL');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, expandTemplate(BULK_CLIP_TEMPLATE, saved)), 'x');

		// A provider that fails the moment anything is asked of it: skipping must
		// be decided from the listing entry alone.
		const provider = {
			key: 'test',
			label: 'Test',
			webUrl: () => 'https://example.invalid/',
			resolvePlayable: async () => {
				throw new Error('looked up');
			},
		};
		const options = { dir, outputTemplate: BULK_CLIP_TEMPLATE, yes: true, progress: 'none', split: null };
		const batch = { index: 1, shouldStop: () => false };

		const skipped = await downloadMedia(saved, provider, options, { from: null, to: null, batch });
		assert.equal(skipped.status, 'skipped');
		assert.ok(alreadySaved(skipped.file));

		// The other "LOL" of the same day is not mistaken for it.
		await assert.rejects(downloadMedia(fresh, provider, options, { from: null, to: null, batch }), /looked up/);
	} finally {
		process.stderr.write = original;
		rmSync(dir, { recursive: true, force: true });
	}
});
