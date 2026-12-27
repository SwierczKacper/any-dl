import assert from 'node:assert/strict';
import test from 'node:test';

import { parseMediaPlaylist, selectSegmentRange } from '../src/segments.js';
import { UserFacingError } from '../src/util.js';

const PLAYLIST_URL = 'https://cdn.example.net/vod/720p60/index-muted-ABC.m3u8';

// Shortened from a real Twitch VOD playlist, including a -muted segment: Twitch
// renames segments whose audio was removed, and only the URI says so.
const TWITCH_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:13
#ID3-EQUIV-TDTG:2026-08-10T07:09:35
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-TWITCH-ELAPSED-SECS:0.000
#EXT-X-TWITCH-TOTAL-SECS:32624.417
#EXTINF:10.000,
0.ts
#EXTINF:10.000,
1.ts
#EXTINF:10.000,
2-muted.ts
#EXTINF:4.500,
3.ts
#EXT-X-ENDLIST
`;

// Kick runs on AWS IVS, which came out of Twitch: the same tags, plus a
// program date time before every segment.
const KICK_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:13
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-TWITCH-TOTAL-SECS:32621.817
#EXT-X-PROGRAM-DATE-TIME:2026-08-09T22:05:47.225Z
#EXTINF:10.000,
0.ts
#EXT-X-PROGRAM-DATE-TIME:2026-08-09T22:05:57.225Z
#EXTINF:10.000,
1.ts
#EXT-X-ENDLIST
`;

test('parseMediaPlaylist reads every segment with its position in the stream', () => {
	const { segments, totalSeconds, complete } = parseMediaPlaylist(TWITCH_PLAYLIST, PLAYLIST_URL);

	assert.equal(segments.length, 4);
	assert.equal(complete, true);
	assert.equal(totalSeconds, 34.5);
	assert.deepEqual(
		segments.map((segment) => segment.start),
		[0, 10, 20, 30]
	);
	assert.equal(segments[0].url, 'https://cdn.example.net/vod/720p60/0.ts');
	assert.equal(segments[2].url, 'https://cdn.example.net/vod/720p60/2-muted.ts');
	assert.equal(segments[3].seconds, 4.5);
});

test('parseMediaPlaylist ignores the tags Kick adds around each segment', () => {
	const { segments, totalSeconds } = parseMediaPlaylist(KICK_PLAYLIST, PLAYLIST_URL);

	assert.equal(segments.length, 2);
	assert.equal(totalSeconds, 20);
});

test('parseMediaPlaylist reports a still-running broadcast as incomplete', () => {
	const live = TWITCH_PLAYLIST.replace('#EXT-X-ENDLIST\n', '');
	assert.equal(parseMediaPlaylist(live, PLAYLIST_URL).complete, false);
});

test('parseMediaPlaylist resolves absolute segment URIs unchanged', () => {
	const absolute = `#EXTM3U
#EXTINF:10.000,
https://other.example.net/vod/0.ts
#EXT-X-ENDLIST
`;
	const { segments } = parseMediaPlaylist(absolute, PLAYLIST_URL);
	assert.equal(segments[0].url, 'https://other.example.net/vod/0.ts');
});

test('parseMediaPlaylist refuses an encrypted playlist rather than writing noise', () => {
	const encrypted = TWITCH_PLAYLIST.replace(
		'#EXTINF:10.000,\n0.ts',
		'#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.net/key"\n#EXTINF:10.000,\n0.ts'
	);
	assert.throws(() => parseMediaPlaylist(encrypted, PLAYLIST_URL), UserFacingError);
});

test('parseMediaPlaylist accepts METHOD=NONE, which means exactly "not encrypted"', () => {
	const declared = TWITCH_PLAYLIST.replace(
		'#EXTINF:10.000,\n0.ts',
		'#EXT-X-KEY:METHOD=NONE\n#EXTINF:10.000,\n0.ts'
	);
	assert.equal(parseMediaPlaylist(declared, PLAYLIST_URL).segments.length, 4);
});

test('parseMediaPlaylist refuses segments packed into one file by byte range', () => {
	const ranged = TWITCH_PLAYLIST.replace('#EXTINF:10.000,\n0.ts', '#EXTINF:10.000,\n#EXT-X-BYTERANGE:75232@0\n0.ts');
	assert.throws(() => parseMediaPlaylist(ranged, PLAYLIST_URL), UserFacingError);
});

test('parseMediaPlaylist reports no init segment for MPEG-TS', () => {
	assert.equal(parseMediaPlaylist(TWITCH_PLAYLIST, PLAYLIST_URL).init, null);
	assert.equal(parseMediaPlaylist(KICK_PLAYLIST, PLAYLIST_URL).init, null);
});

// Shortened from a real Twitch VOD playlist of December 2026: HLS version 6,
// one #EXT-X-MAP at the top, .mp4 fragments instead of .ts segments.
const TWITCH_FMP4_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:10
#ID3-EQUIV-TDTG:2026-12-19T10:11:16
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-TWITCH-ELAPSED-SECS:0.000
#EXT-X-TWITCH-TOTAL-SECS:50077.734
#EXT-X-MAP:URI="init-0.mp4"
#EXT-X-PROGRAM-DATE-TIME:2026-12-18T20:16:33.656Z
#EXTINF:10.000,
0.mp4
#EXT-X-PROGRAM-DATE-TIME:2026-12-18T20:16:43.656Z
#EXTINF:10.000,
1.mp4
#EXT-X-PROGRAM-DATE-TIME:2026-12-18T20:16:53.656Z
#EXTINF:7.734,
2.mp4
#EXT-X-ENDLIST
`;

test('parseMediaPlaylist reads a fragmented MP4 playlist and its init segment', () => {
	const { segments, totalSeconds, complete, init } = parseMediaPlaylist(TWITCH_FMP4_PLAYLIST, PLAYLIST_URL);

	assert.deepEqual(init, { url: 'https://cdn.example.net/vod/720p60/init-0.mp4', byteRange: null });
	assert.deepEqual(
		segments.map((segment) => segment.url),
		['0.mp4', '1.mp4', '2.mp4'].map((name) => `https://cdn.example.net/vod/720p60/${name}`)
	);
	assert.equal(segments[2].start, 20);
	assert.ok(Math.abs(totalSeconds - 27.734) < 1e-9);
	assert.equal(complete, true);
});

test('parseMediaPlaylist reads a byte range on the init segment', () => {
	const ranged = TWITCH_FMP4_PLAYLIST.replace('URI="init-0.mp4"', 'URI="all.mp4",BYTERANGE="1124@0"');
	assert.deepEqual(parseMediaPlaylist(ranged, PLAYLIST_URL).init, {
		url: 'https://cdn.example.net/vod/720p60/all.mp4',
		byteRange: { offset: 0, length: 1124 },
	});

	const offset = TWITCH_FMP4_PLAYLIST.replace('URI="init-0.mp4"', 'URI="all.mp4",BYTERANGE="720@64"');
	assert.deepEqual(parseMediaPlaylist(offset, PLAYLIST_URL).init.byteRange, { offset: 64, length: 720 });

	const garbled = TWITCH_FMP4_PLAYLIST.replace('URI="init-0.mp4"', 'URI="all.mp4",BYTERANGE="lots"');
	assert.throws(() => parseMediaPlaylist(garbled, PLAYLIST_URL), UserFacingError);
});

test('parseMediaPlaylist accepts the same map repeated, as after a discontinuity', () => {
	const repeated = TWITCH_FMP4_PLAYLIST.replace(
		'#EXTINF:7.734,',
		'#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init-0.mp4"\n#EXTINF:7.734,'
	);
	const { segments, init } = parseMediaPlaylist(repeated, PLAYLIST_URL);
	assert.equal(segments.length, 3);
	assert.equal(init.url, 'https://cdn.example.net/vod/720p60/init-0.mp4');
});

test('parseMediaPlaylist says which segments come under another map', () => {
	const changed = TWITCH_FMP4_PLAYLIST.replace('#EXTINF:7.734,', '#EXT-X-MAP:URI="init-1.mp4"\n#EXTINF:7.734,');
	const { segments, init } = parseMediaPlaylist(changed, PLAYLIST_URL);
	assert.match(init.url, /init-0\.mp4$/);
	const own = segments.map((segment) => segment.init?.url.split('/').at(-1));
	assert.equal(own[0], undefined);
	assert.equal(own.at(-1), 'init-1.mp4');
});

test('parseMediaPlaylist refuses a switch from TS to fragmented MP4 mid-stream', () => {
	const switched = TWITCH_PLAYLIST.replace('#EXTINF:4.500,', '#EXT-X-MAP:URI="init-0.mp4"\n#EXTINF:4.500,');
	assert.throws(() => parseMediaPlaylist(switched, PLAYLIST_URL), /switches from MPEG-TS/);
});

test('parseMediaPlaylist refuses a map without a URI', () => {
	const bare = TWITCH_FMP4_PLAYLIST.replace('URI="init-0.mp4"', 'BYTERANGE="1124@0"');
	assert.throws(() => parseMediaPlaylist(bare, PLAYLIST_URL), UserFacingError);
});

test('parseMediaPlaylist still refuses an encrypted fragmented MP4 stream', () => {
	const encrypted = TWITCH_FMP4_PLAYLIST.replace(
		'#EXT-X-MAP:',
		'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"\n#EXT-X-MAP:'
	);
	assert.throws(() => parseMediaPlaylist(encrypted, PLAYLIST_URL), /encrypted \(SAMPLE-AES\)/);
});

test('parseMediaPlaylist rejects a playlist with nothing in it', () => {
	assert.throws(() => parseMediaPlaylist('#EXTM3U\n#EXT-X-ENDLIST\n', PLAYLIST_URL), UserFacingError);
});

const RANGE_SEGMENTS = parseMediaPlaylist(TWITCH_PLAYLIST, PLAYLIST_URL).segments;

test('selectSegmentRange takes everything when no range was asked for', () => {
	const { segments, leadingSeconds } = selectSegmentRange(RANGE_SEGMENTS);
	assert.equal(segments.length, 4);
	assert.equal(leadingSeconds, 0);
});

test('selectSegmentRange keeps the segment a cut lands inside, and says how far in', () => {
	const { segments, leadingSeconds } = selectSegmentRange(RANGE_SEGMENTS, { from: 14 });

	assert.deepEqual(
		segments.map((segment) => segment.index),
		[1, 2, 3]
	);
	// The wanted range starts 4s into segment 1, which begins at 10s.
	assert.equal(leadingSeconds, 4);
});

test('selectSegmentRange stops at the last segment the range touches', () => {
	const { segments } = selectSegmentRange(RANGE_SEGMENTS, { from: 5, to: 21 });
	assert.deepEqual(
		segments.map((segment) => segment.index),
		[0, 1, 2]
	);
});

test('selectSegmentRange does not drag in a segment that merely ends on the cut', () => {
	// from: 10 begins exactly where segment 1 does, so segment 0 is not wanted.
	const { segments, leadingSeconds } = selectSegmentRange(RANGE_SEGMENTS, { from: 10 });
	assert.equal(segments[0].index, 1);
	assert.equal(leadingSeconds, 0);
});

test('selectSegmentRange refuses a range beyond the end of the video', () => {
	assert.throws(() => selectSegmentRange(RANGE_SEGMENTS, { from: 600 }), UserFacingError);
});
