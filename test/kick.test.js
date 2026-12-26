import assert from 'node:assert/strict';
import test from 'node:test';

import { ivsMasterFromSegment, masterUrlFromPlayback, normalizeLive, normalizeClip,
	normalizeVod, parseTarget, playbackRequestBody, webUrl } from '../src/providers/kick.js';

test('parseTarget reads a channel VOD link', () => {
	assert.deepEqual(parseTarget('https://kick.com/xmerghani/videos/019fdd44-f600-7184-bf35-ff795a9b372c'), {
		type: 'video',
		id: '019fdd44-f600-7184-bf35-ff795a9b372c',
		channel: 'xmerghani',
	});
});

test('parseTarget reads a channel-less VOD link', () => {
	assert.deepEqual(parseTarget('https://kick.com/video/d3498feb-7e9a-413e-a5b0-f006f3b2c902'), {
		type: 'video',
		id: 'd3498feb-7e9a-413e-a5b0-f006f3b2c902',
		channel: undefined,
	});
});

test('parseTarget reads a clip given as a query parameter', () => {
	assert.deepEqual(parseTarget('https://kick.com/xmerghani?clip=clip_01ABCDEF'), {
		type: 'clip',
		id: 'clip_01ABCDEF',
	});
});

test('parseTarget reads a clip given as a path', () => {
	assert.deepEqual(parseTarget('https://kick.com/xmerghani/clips/clip_01ABCDEF'), {
		type: 'clip',
		id: 'clip_01ABCDEF',
		channel: 'xmerghani',
	});
});

test('parseTarget reads a bare channel link', () => {
	assert.deepEqual(parseTarget('https://kick.com/xmerghani'), { type: 'channel', channel: 'xmerghani' });
});

test('parseTarget accepts www and trailing slashes', () => {
	assert.deepEqual(parseTarget('https://www.kick.com/xmerghani/'), { type: 'channel', channel: 'xmerghani' });
});

test('parseTarget accepts a bare channel name', () => {
	assert.deepEqual(parseTarget('xmerghani'), { type: 'channel', channel: 'xmerghani' });
	assert.deepEqual(parseTarget('@xmerghani'), { type: 'channel', channel: 'xmerghani' });
});

test('parseTarget accepts a bare uuid', () => {
	assert.deepEqual(parseTarget('d3498feb-7e9a-413e-a5b0-f006f3b2c902'), {
		type: 'video',
		id: 'd3498feb-7e9a-413e-a5b0-f006f3b2c902',
	});
});

test('parseTarget accepts a bare clip id', () => {
	assert.deepEqual(parseTarget('clip_01ABCDEF'), { type: 'clip', id: 'clip_01ABCDEF' });
});

test('parseTarget rejects links to other sites', () => {
	assert.throws(() => parseTarget('https://youtube.com/watch?v=abc'), /Not a kick\.com link/);
	// A lookalike domain must not slip through the hostname check.
	assert.throws(() => parseTarget('https://notkick.com/someone'), /Not a kick\.com link/);
});

test('parseTarget rejects empty and malformed input', () => {
	assert.throws(() => parseTarget(''), /No channel or link given/);
	assert.throws(() => parseTarget('   '), /No channel or link given/);
	assert.throws(() => parseTarget('some channel name'), /neither a valid Kick link nor a channel name/);
});

test('masterUrlFromPlayback takes the plain IVS playlist next to the thumbnails', () => {
	const playback = {
		playback_url: {
			thumbnail:
				'https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/xIvQ0qriELLr/2026/11/21/15/7/VJ2TVmmzCKu0/media/thumbnails/thumbnail-sheet-{index}.webp',
			vod: 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=abc',
		},
	};
	assert.equal(
		masterUrlFromPlayback(playback),
		'https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/xIvQ0qriELLr/2026/11/21/15/7/VJ2TVmmzCKu0/media/hls/master.m3u8'
	);
});

test('masterUrlFromPlayback returns null when the thumbnail is missing or has another shape', () => {
	// Seen on real VODs: an empty thumbnail. The proxy is read instead.
	assert.equal(masterUrlFromPlayback({ playback_url: { thumbnail: '', vod: 'https://web.kick.com/m.m3u8?init=abc' } }), null);
	assert.equal(masterUrlFromPlayback({ playback_url: { thumbnail: 'https://example.test/x.webp' } }), null);
	assert.equal(masterUrlFromPlayback({}), null);
});

test('ivsMasterFromSegment finds the recording from a segment the proxy points at', () => {
	assert.equal(
		ivsMasterFromSegment('https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/DsuAwCgUc9Bh/2026/12/19/19/34/vdzLpEZjMQAb/media/hls/1080p60/0.ts'),
		'https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/DsuAwCgUc9Bh/2026/12/19/19/34/vdzLpEZjMQAb/media/hls/master.m3u8'
	);
	assert.equal(ivsMasterFromSegment('https://ads.example.test/creative/seg1.ts'), null);
	assert.equal(ivsMasterFromSegment(null), null);
});

test('playbackRequestBody carries the sections the endpoint refuses to do without', () => {
	const body = playbackRequestBody('01a1fea6-0aa8-70d0-9d93-735aa4f9ee8d', 'xmerghani');
	assert.deepEqual(Object.keys(body), ['video_player', 'video_session', 'user_session']);
	assert.equal(body.video_session.url_path, 'xmerghani/videos/01a1fea6-0aa8-70d0-9d93-735aa4f9ee8d');
	assert.equal(body.video_player.player.player_software, 'IVS Player');
});

test('normalizeVod reads a web API listing entry, where duration is in seconds', () => {
	const vod = normalizeVod(
		{
			id: '01a1fea6-0aa8-70d0-9d93-735aa4f9ee8d',
			title: ' GTA VI MARATHON [DAY 4] ',
			channel: { slug: 'xmerghani' },
			start_time: '2026-11-21T15:07:37Z',
			duration: 55200,
			viewer_count: 157683,
			category: { name: 'Just Sleeping' },
		},
		'fallback'
	);
	assert.deepEqual(vod, {
		kind: 'vod',
		id: '01a1fea6-0aa8-70d0-9d93-735aa4f9ee8d',
		title: 'GTA VI MARATHON [DAY 4]',
		channel: 'xmerghani',
		startTime: '2026-11-21T15:07:37Z',
		durationSec: 55200,
		views: 157683,
		category: 'Just Sleeping',
		masterUrl: null,
	});
});

test('normalizeLive shapes the livestream answer, with the IVS playlist as it comes', () => {
	const media = normalizeLive(
		{
			id: 145163870,
			session_title: 'Back home',
			created_at: '2026-12-22T17:56:53.000000Z',
			viewers: 24550,
			category: { name: 'Just Chatting' },
			playback_url: 'https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/x.m3u8?token=t',
		},
		'somechannel'
	);
	assert.deepEqual(media, {
		kind: 'live',
		id: '145163870',
		title: 'Back home',
		channel: 'somechannel',
		startTime: '2026-12-22T17:56:53Z',
		durationSec: null,
		views: 24550,
		category: 'Just Chatting',
		masterUrl: 'https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/x.m3u8?token=t',
	});
	assert.equal(webUrl(media), 'https://kick.com/somechannel');
});

test('every start time is UTC and says so, whichever way Kick writes it', () => {
	assert.equal(normalizeVod({ id: '1', start_time: '2026-12-01 10:00:00' }, 'x').startTime, '2026-12-01T10:00:00Z');
	assert.equal(normalizeVod({ id: '1', start_time: '2026-12-01T10:00:00+00:00' }, 'x').startTime, '2026-12-01T10:00:00Z');
	assert.equal(normalizeVod({ id: '1' }, 'x').startTime, null);
	assert.equal(normalizeClip({ id: '1', created_at: '2026-12-01T10:00:00.250Z' }, 'x').startTime, '2026-12-01T10:00:00.250Z');
});
