import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
	agoToIso,
	chaptersFromDescription,
	chaptersFromNext,
	feedTimes,
	listingEntry,
	matchUrl,
	normalizeVideo,
	PARTIAL_SERVING,
	parseTarget,
	pickAudio,
	refusalFor,
	servedInFull,
	videoFromResponses,
	videoVariants,
	viewsFromText,
	webUrl,
} from '../src/providers/youtube.js';

// Recorded answers, trimmed: stream URLs replaced, tokens and tracking ids gone.
const fixture = (name) => JSON.parse(readFileSync(new URL(`../scripts/fixtures/youtube/${name}.json`, import.meta.url), 'utf8'));
const landscape = fixture('player-landscape');
const short = fixture('player-short');
const web = fixture('web-landscape');
const next = fixture('next-chapters');
const refusals = fixture('refusals');
const browse = fixture('browse-videos');

const ID = 'aqz-KE-bpKQ';

test('parseTarget reads every form of a video link', () => {
	for (const link of [
		`https://www.youtube.com/watch?v=${ID}`,
		`https://youtube.com/watch?v=${ID}&t=42s`,
		`https://m.youtube.com/watch?v=${ID}`,
		`https://music.youtube.com/watch?v=${ID}`,
		`https://youtu.be/${ID}`,
		`https://youtu.be/${ID}?si=abc`,
		`https://www.youtube.com/shorts/${ID}`,
		`https://www.youtube.com/live/${ID}`,
		`https://www.youtube.com/embed/${ID}`,
		`https://www.youtube-nocookie.com/embed/${ID}`,
		`https://www.youtube.com/watch?v=${ID}&list=PL123`,
	]) {
		assert.deepEqual(parseTarget(link), { type: 'video', id: ID }, link);
	}
});

test('parseTarget reads channel links and their tabs', () => {
	assert.deepEqual(parseTarget('https://www.youtube.com/@BlenderOfficial'), { type: 'channel', channel: '@BlenderOfficial' });
	assert.deepEqual(parseTarget('https://www.youtube.com/@BlenderOfficial/videos'), { type: 'channel', channel: '@BlenderOfficial' });
	assert.deepEqual(parseTarget('https://www.youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg'), {
		type: 'channel',
		channel: 'UCSMOQeBJ2RAnuFungnQOxLg',
	});
	assert.deepEqual(parseTarget('https://www.youtube.com/c/SomeName'), { type: 'channel', channel: 'c/SomeName' });
	assert.deepEqual(parseTarget('https://www.youtube.com/user/SomeName'), { type: 'channel', channel: 'user/SomeName' });
});

test('parseTarget reads bare ids and handles', () => {
	assert.deepEqual(parseTarget(ID), { type: 'video', id: ID });
	assert.deepEqual(parseTarget('@BlenderOfficial'), { type: 'channel', channel: '@BlenderOfficial' });
	assert.deepEqual(parseTarget('BlenderOfficial'), { type: 'channel', channel: '@BlenderOfficial' });
	assert.deepEqual(parseTarget('UCSMOQeBJ2RAnuFungnQOxLg'), { type: 'channel', channel: 'UCSMOQeBJ2RAnuFungnQOxLg' });
	// Eleven characters is a video id; a handle that long needs its "@".
	assert.deepEqual(parseTarget('@abcdefghijk'), { type: 'channel', channel: '@abcdefghijk' });
});

test('parseTarget refuses playlists and what it cannot read', () => {
	assert.throws(() => parseTarget('https://www.youtube.com/playlist?list=PL123'), /playlists are not supported/i);
	assert.throws(() => parseTarget('https://www.youtube.com/feed/trending'), /could not tell/i);
	assert.throws(() => parseTarget('https://youtu.be/'), /could not find a video id/i);
	assert.throws(() => parseTarget('not a handle!'), /neither/i);
	assert.deepEqual(parseTarget('https://www.youtube.com/clip/UgkxAbc'), { type: 'clip', id: 'UgkxAbc' });
});

test('matchUrl knows YouTube hosts and nothing else', () => {
	for (const host of ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com']) {
		assert.ok(matchUrl(new URL(`https://${host}/x`)), host);
	}
	for (const host of ['notyoutube.com', 'youtube.com.example.org', 'twitch.tv']) {
		assert.ok(!matchUrl(new URL(`https://${host}/x`)), host);
	}
	assert.equal(webUrl({ id: ID }), `https://www.youtube.com/watch?v=${ID}`);
});

test('videoVariants offers H.264 qualities only, best first, each with the AAC audio', () => {
	const variants = videoVariants(landscape.streamingData);
	assert.deepEqual(
		variants.map((v) => v.name),
		['1080p60', '720p60', '480p30', '360p30', '240p30', '144p30']
	);
	assert.equal(variants[0].itag, 299);
	assert.equal(variants[0].width, 1920);
	assert.equal(variants[0].height, 1080);
	assert.equal(variants[0].frameRate, 60);
	for (const variant of variants) {
		assert.equal(variant.audioItag, 140, 'AAC, not Opus, and not the DRC copy');
		assert.match(variant.audioUrl, /itag=140$/);
		assert.ok(variant.bandwidth > 0);
	}
});

test('videoVariants works out the rate from the exact size, not the peak', () => {
	const [best] = videoVariants(landscape.streamingData);
	const video = landscape.streamingData.adaptiveFormats.find((f) => f.itag === 299);
	assert.ok(best.bandwidth < Number(video.bitrate), 'average below the stated peak');
});

test('videoVariants names a vertical Short by its shorter side', () => {
	const [best] = videoVariants(short.streamingData);
	assert.equal(best.name, '1080p30');
	assert.equal(best.height, 1080);
	assert.equal(best.width, null);
});

test('videoVariants falls back to single-file formats when there is no separate audio', () => {
	const variants = videoVariants({
		formats: [{ itag: 18, url: 'https://x/18', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', width: 640, height: 360, qualityLabel: '360p', fps: 30, bitrate: 500000 }],
		adaptiveFormats: [{ itag: 137, url: 'https://x/137', mimeType: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080, fps: 30 }],
	});
	assert.deepEqual(variants.map((v) => [v.name, v.audioUrl]), [['360p30', undefined]]);
});

test('videoVariants ignores formats that need the web player to unscramble', () => {
	assert.deepEqual(videoVariants({ adaptiveFormats: [{ itag: 137, signatureCipher: 's=abc', mimeType: 'video/mp4; codecs="avc1"' }] }), []);
});

test('pickAudio prefers the original stereo track', () => {
	const chosen = pickAudio([
		{ itag: 140, url: 'a', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, audioTrack: { audioIsDefault: false, displayName: 'Dubbed' } },
		{ itag: 258, url: 'b', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 390000, audioChannels: 6, audioTrack: { audioIsDefault: true } },
		{ itag: 140, url: 'c', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, audioChannels: 2, audioTrack: { audioIsDefault: true } },
		{ itag: 251, url: 'd', mimeType: 'audio/webm; codecs="opus"', bitrate: 150000 },
	]);
	assert.equal(chosen.url, 'c');
});

test('refusalFor maps recorded refusals to plain explanations', () => {
	assert.match(refusalFor(refusals.ageIos).message, /age-restricted/);
	assert.match(refusalFor(refusals.ageWeb).message, /age-restricted/);
	assert.match(refusalFor(refusals.botCheck).message, /not a bot/);
	assert.match(refusalFor(refusals.botCheck).hint, /signing in/);
	const gone = refusalFor(refusals.unavailable);
	assert.equal(gone.message, 'YouTube: This video is unavailable.', 'the reason once, not twice');
});

test('refusalFor covers the cases that have no public example to record', () => {
	const cases = [
		[{ status: 'LOGIN_REQUIRED', reason: 'This video is private' }, /private/],
		[{ status: 'UNPLAYABLE', reason: 'Join this channel to get access to members-only content like this video, and other exclusive perks.' }, /members only/],
		[{ status: 'UNPLAYABLE', reason: 'The uploader has not made this video available in your country' }, /your country/],
		[{ status: 'ERROR', reason: 'This video has been removed by the uploader' }, /removed by the uploader/],
		[{ status: 'LIVE_STREAM_OFFLINE', reason: 'Premieres in 2 hours' }, /not started yet/],
		[{ status: 'UNPLAYABLE', reason: 'Something new' }, /will not play this video: Something new/],
	];
	for (const [status, expected] of cases) assert.match(refusalFor(status).message, expected, status.reason);

	assert.match(refusalFor({ status: 'OK' }, { isLive: true }).message, /live stream/);
	assert.match(refusalFor({ status: 'OK' }, { isUpcoming: true }).message, /not started/);
	assert.match(refusalFor({ status: 'OK' }, { isPostLiveDvr: true }).message, /still processing/);
	assert.equal(refusalFor({ status: 'OK' }, {}), null);
});

test('videoFromResponses builds the item from the three answers', () => {
	// The chapters were recorded from a longer video than the formats were.
	const player = { ...landscape, videoDetails: { ...landscape.videoDetails, lengthSeconds: '15550' } };
	const media = videoFromResponses({ id: ID, player, web, next });
	assert.equal(media.kind, 'vod');
	assert.equal(media.id, ID);
	assert.equal(media.channel, 'BlenderOfficial', 'the handle, as the other sites use a login');
	assert.equal(media.startTime, '2014-11-10T14:05:55Z');
	assert.equal(media.durationSec, 15550);
	assert.equal(media.category, 'Film & Animation');
	assert.ok(media.views > 0);
	assert.equal(media.variants[0].name, '1080p60');
	assert.equal(media.chapters.length, 8, 'chapters from the watch page');
});

test('videoFromResponses still works with only the app answer', () => {
	const media = videoFromResponses({ id: 'd29ODTeZDUQ', player: short });
	assert.equal(media.channel, 'YouTube', 'the display name when no handle is known');
	assert.equal(media.startTime, null);
	assert.deepEqual(media.chapters, []);
});

test('videoFromResponses throws the refusal, preferring the web player over a bot check', () => {
	assert.throws(() => videoFromResponses({ id: 'x', player: { playabilityStatus: refusals.ageIos } }), /age-restricted/);
	assert.throws(
		() => videoFromResponses({ id: 'x', player: { playabilityStatus: refusals.botCheck }, web: { playabilityStatus: refusals.ageWeb } }),
		/age-restricted/
	);
	assert.throws(
		() => videoFromResponses({ id: 'x', player: { playabilityStatus: refusals.botCheck }, web: { playabilityStatus: { status: 'UNPLAYABLE', reason: 'The page needs to be reloaded.' } } }),
		/not a bot/
	);
});

test('videoFromResponses refuses a video with nothing an MP4 can hold', () => {
	const vp9Only = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'x' }, streamingData: { adaptiveFormats: [{ itag: 248, url: 'u', mimeType: 'video/webm; codecs="vp9"' }] } };
	assert.throws(() => videoFromResponses({ id: 'x', player: vp9Only }), /MP4 without re-encoding/);
});

test('chaptersFromNext reads the progress bar markers, each running to the next', () => {
	const chapters = chaptersFromNext(next, 15550);
	assert.deepEqual(chapters[0], { title: 'Part 1 The Basics', startSec: 0, durationSec: 1696 });
	assert.equal(chapters.at(-1).startSec + chapters.at(-1).durationSec, 15550);
	assert.deepEqual(chaptersFromNext({}, 100), []);
});

test('chaptersFromDescription follows YouTube\'s own rule', () => {
	const description = ['Intro text', '0:00 Intro', '1:30 - First part', '(12:05) Second part', '1:02:03 Ending', 'Credits 1:10:00'].join('\n');
	assert.deepEqual(chaptersFromDescription(description, 4500), [
		{ title: 'Intro', startSec: 0, durationSec: 90 },
		{ title: 'First part', startSec: 90, durationSec: 635 },
		{ title: 'Second part', startSec: 725, durationSec: 2998 },
		{ title: 'Ending', startSec: 3723, durationSec: 477 },
		{ title: 'Credits', startSec: 4200, durationSec: 300 },
	]);
	// Not from zero, too few, or too close together: not a chapter list.
	assert.deepEqual(chaptersFromDescription('0:05 a\n1:00 b\n2:00 c', 300), []);
	assert.deepEqual(chaptersFromDescription('0:00 a\n1:00 b', 300), []);
	assert.deepEqual(chaptersFromDescription('0:00 a\n0:05 b\n2:00 c', 300), []);
	assert.deepEqual(chaptersFromDescription('', 300), []);
});

test('normalizeVideo keeps the handle without its @ and drops milliseconds', () => {
	const media = normalizeVideo({
		id: 'abc',
		details: { title: ' T ', lengthSeconds: '10', viewCount: '5', author: 'Name' },
		microformat: { ownerProfileUrl: 'http://www.youtube.com/@Some.Handle', publishDate: '2026-01-02T03:04:05-08:00' },
	});
	assert.equal(media.channel, 'Some.Handle');
	assert.equal(media.title, 'T');
	assert.equal(media.startTime, '2026-01-02T11:04:05Z');
});

test('listingEntry reads the Videos tab entries', () => {
	const now = new Date('2026-12-24T12:00:00Z');
	const grid = browse.videos.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
	const entries = grid.map((item) => listingEntry(item.richItemRenderer?.content, 'BlenderOfficial', now)).filter(Boolean);
	assert.equal(entries.length, 3);
	for (const entry of entries) {
		assert.match(entry.id, /^[\w-]{11}$/);
		assert.ok(entry.title.length > 0);
		assert.ok(entry.durationSec > 0, 'duration from the thumbnail badge');
		assert.ok(entry.views > 0);
		assert.match(entry.startTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
		assert.equal(entry.channel, 'BlenderOfficial');
		assert.equal(entry.kind, 'vod');
	}
	assert.equal(listingEntry({ lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' } }, 'x'), null);
});

test('listingEntry reads the older videoRenderer shape too', () => {
	const entry = listingEntry(
		{ videoRenderer: { videoId: ID, title: { runs: [{ text: 'Old' }] }, lengthText: { simpleText: '1:02:03' }, viewCountText: { simpleText: '12,345 views' }, publishedTimeText: { simpleText: '2 days ago' } } },
		'c',
		new Date('2026-12-24T12:00:00Z')
	);
	assert.deepEqual([entry.id, entry.title, entry.durationSec, entry.views, entry.startTime], [ID, 'Old', 3723, 12345, '2026-12-22T12:00:00Z']);
});

test('agoToIso and viewsFromText read the listing\'s rough numbers', () => {
	const now = new Date('2026-12-24T12:00:00Z');
	assert.equal(agoToIso('Streamed 3 hours ago', now), '2026-12-24T09:00:00Z');
	assert.equal(agoToIso('1 week ago', now), '2026-12-17T12:00:00Z');
	assert.equal(agoToIso('yesterday', now), null);
	assert.equal(viewsFromText('1.2M views'), 1200000);
	assert.equal(viewsFromText('372K views'), 372000);
	assert.equal(viewsFromText('12,345 views'), 12345);
	assert.equal(viewsFromText('1 view'), 1);
	assert.equal(viewsFromText('No views'), 0);
});

test('feedTimes reads exact times from the channel feed', () => {
	const xml = '<feed><entry><yt:videoId>aaaaaaaaaaa</yt:videoId><published>2026-11-10T16:07:35+00:00</published></entry><entry><yt:videoId>bbbbbbbbbbb</yt:videoId></entry></feed>';
	const times = feedTimes(xml);
	assert.equal(times.get('aaaaaaaaaaa'), '2026-11-10T16:07:35Z');
	assert.equal(times.has('bbbbbbbbbbb'), false);
	assert.equal(feedTimes(null).size, 0);
});

test('servedInFull asks for the last bytes and reads the answer', async () => {
	const format = { url: 'https://rr.example/videoplayback?itag=140', contentLength: '1000000' };
	let asked;
	const answer = (status) => async (url) => {
		asked = url;
		return { ok: status < 300, status, arrayBuffer: async () => new ArrayBuffer(0) };
	};
	assert.equal(await servedInFull(format, { fetchImpl: answer(200) }), true);
	assert.equal(asked.searchParams.get('range'), '934464-999999');
	assert.equal(await servedInFull(format, { fetchImpl: answer(403) }), false);
	assert.equal(await servedInFull(format, { fetchImpl: answer(500) }), null, 'a failure is not evidence');
	assert.equal(
		await servedInFull(format, {
			fetchImpl: async () => {
				throw new Error('offline');
			},
		}),
		null
	);
	assert.equal(await servedInFull({ url: 'https://x' }), null, 'no size, nothing to ask');
	assert.match(PARTIAL_SERVING.message, /first minute/);
});
