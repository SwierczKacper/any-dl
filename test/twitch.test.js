import assert from 'node:assert/strict';
import test from 'node:test';

import { chaptersFromMoments, clipVariants, matchUrl, normalizeLive, parseTarget, webUrl } from '../src/providers/twitch.js';

test('parseTarget reads a VOD link', () => {
	assert.deepEqual(parseTarget('https://www.twitch.tv/videos/2832871456'), {
		type: 'video',
		id: '2832871456',
	});
});

test('parseTarget reads the older per-channel VOD links', () => {
	assert.deepEqual(parseTarget('https://www.twitch.tv/somechannel/v/2832871456'), {
		type: 'video',
		id: '2832871456',
	});
	assert.deepEqual(parseTarget('https://www.twitch.tv/somechannel/video/2832871456'), {
		type: 'video',
		id: '2832871456',
	});
});

test('parseTarget reads a player link, whose ids carry a v prefix', () => {
	assert.deepEqual(parseTarget('https://player.twitch.tv/?video=v2832871456&parent=example.com'), {
		type: 'video',
		id: '2832871456',
	});
});

test('parseTarget accepts every host Twitch answers on', () => {
	for (const host of ['twitch.tv', 'www.twitch.tv', 'm.twitch.tv', 'go.twitch.tv']) {
		assert.deepEqual(parseTarget(`https://${host}/videos/2832871456`), { type: 'video', id: '2832871456' });
	}
});

test('parseTarget reads a clip on its own domain', () => {
	assert.deepEqual(parseTarget('https://clips.twitch.tv/SomeSlugMadeOfWords-aBcD1234'), {
		type: 'clip',
		id: 'SomeSlugMadeOfWords-aBcD1234',
	});
});

test('parseTarget reads an embedded clip', () => {
	assert.deepEqual(parseTarget('https://clips.twitch.tv/embed?clip=SomeSlugMadeOfWords-aBcD1234&parent=x.com'), {
		type: 'clip',
		id: 'SomeSlugMadeOfWords-aBcD1234',
	});
});

test('parseTarget reads a clip under a channel', () => {
	assert.deepEqual(parseTarget('https://www.twitch.tv/somechannel/clip/SomeSlugMadeOfWords-aBcD1234'), {
		type: 'clip',
		id: 'SomeSlugMadeOfWords-aBcD1234',
		channel: 'somechannel',
	});
});

test('parseTarget reads a channel page, and its tabs', () => {
	for (const path of ['', '/videos', '/clips', '/about']) {
		assert.deepEqual(parseTarget(`https://www.twitch.tv/somechannel${path}`), {
			type: 'channel',
			channel: 'somechannel',
		});
	}
});

test('parseTarget lowercases a channel, since a login is case-insensitive', () => {
	assert.deepEqual(parseTarget('https://www.twitch.tv/SomeChannel'), { type: 'channel', channel: 'somechannel' });
	assert.deepEqual(parseTarget('SomeChannel'), { type: 'channel', channel: 'somechannel' });
});

test('parseTarget reads a bare channel name, with or without an @', () => {
	assert.deepEqual(parseTarget('somechannel'), { type: 'channel', channel: 'somechannel' });
	assert.deepEqual(parseTarget('@somechannel'), { type: 'channel', channel: 'somechannel' });
});

test('parseTarget reads a bare video id', () => {
	assert.deepEqual(parseTarget('2832871456'), { type: 'video', id: '2832871456' });
	assert.deepEqual(parseTarget('v2832871456'), { type: 'video', id: '2832871456' });
});

test('parseTarget takes a bare clip slug for what it is', () => {
	// Longer than a login may be, so it cannot be a channel.
	assert.deepEqual(parseTarget('SomeVeryLongSlugMadeOfSeveralWords-aBcD1234'), {
		type: 'clip',
		id: 'SomeVeryLongSlugMadeOfSeveralWords-aBcD1234',
	});
});

test('parseTarget refuses a link to another site', () => {
	assert.throws(() => parseTarget('https://kick.com/somechannel'), /Not a twitch\.tv link/);
});

test('parseTarget refuses input that is neither a link nor a name', () => {
	assert.throws(() => parseTarget('not a channel!'), /neither a valid Twitch link nor a channel name/);
	assert.throws(() => parseTarget('   '), /No channel or link given/);
});

test('parseTarget refuses a link it cannot place', () => {
	assert.throws(() => parseTarget('https://www.twitch.tv/directory/game/Just%20Chatting/clips'), /Could not tell/);
});

test('matchUrl accepts twitch.tv and its subdomains, and nothing else', () => {
	assert.ok(matchUrl(new URL('https://twitch.tv/x')));
	assert.ok(matchUrl(new URL('https://www.twitch.tv/x')));
	assert.ok(matchUrl(new URL('https://clips.twitch.tv/x')));
	assert.ok(!matchUrl(new URL('https://kick.com/x')));
	// The trick this guards against: a hostname that merely ends in the name.
	assert.ok(!matchUrl(new URL('https://nottwitch.tv/x')));
	assert.ok(!matchUrl(new URL('https://twitch.tv.example.com/x')));
});

test('webUrl builds the page a viewer would open', () => {
	assert.equal(
		webUrl({ kind: 'vod', id: '2832871456', channel: 'somechannel' }),
		'https://www.twitch.tv/videos/2832871456'
	);
	assert.equal(
		webUrl({ kind: 'clip', id: 'SomeSlug-aBcD', channel: 'somechannel' }),
		'https://www.twitch.tv/somechannel/clip/SomeSlug-aBcD'
	);
});

const CLIP_WITH_QUALITIES = {
	playbackAccessToken: { value: 'TOKEN', signature: 'SIG' },
	videoQualities: [
		{ quality: '480', frameRate: 30, sourceURL: 'https://cdn.example.net/clip/480/index.mp4' },
		{ quality: '1080', frameRate: 59.866, sourceURL: 'https://cdn.example.net/clip/1080/index.mp4' },
		{ quality: '720', frameRate: 0, sourceURL: 'https://cdn.example.net/clip/720/index.mp4' },
	],
};

test('clipVariants orders a clip tallest first', () => {
	const variants = clipVariants(CLIP_WITH_QUALITIES);
	assert.deepEqual(
		variants.map((variant) => variant.height),
		[1080, 720, 480]
	);
});

test('clipVariants names a size the way --quality is written', () => {
	const [best, middle, worst] = clipVariants(CLIP_WITH_QUALITIES);
	// 59.866 is what Twitch really reports; nobody types "1080p59.866".
	assert.equal(best.name, '1080p60');
	// A frame rate of 0 means "not stated", not zero frames a second.
	assert.equal(middle.name, '720p');
	assert.equal(worst.name, '480p30');
});

test('clipVariants signs every URL', () => {
	for (const variant of clipVariants(CLIP_WITH_QUALITIES)) {
		const url = new URL(variant.url);
		assert.equal(url.searchParams.get('sig'), 'SIG');
		assert.equal(url.searchParams.get('token'), 'TOKEN');
	}
});

test('clipVariants leaves width and bitrate unknown rather than inventing them', () => {
	// Twitch states neither, and a guessed bitrate would drive a size estimate
	// and a disk-space warning that were never measured.
	const [best] = clipVariants(CLIP_WITH_QUALITIES);
	assert.equal(best.width, null);
	assert.equal(best.bandwidth, 0);
});

test('clipVariants skips an entry with nothing to download', () => {
	const variants = clipVariants({
		videoQualities: [{ quality: '1080', sourceURL: null }, ...CLIP_WITH_QUALITIES.videoQualities],
	});
	assert.equal(variants.length, 3);
});

test('clipVariants copes with a clip that has no qualities at all', () => {
	assert.deepEqual(clipVariants({}), []);
});

// Real answers from gql.twitch.tv (moments, VIDEO_CHAPTER_MARKERS), trimmed.
function moment(position, duration, game, description = game) {
	return {
		node: {
			positionMilliseconds: position,
			durationMilliseconds: duration,
			description,
			details: { game: { name: game, displayName: game } },
		},
	};
}

test('chaptersFromMoments reads the game changes in seconds', () => {
	const moments = {
		edges: [
			moment(0, 6532000, 'Fortnite'),
			moment(6532000, 5322000, 'Exodus', 'EXODUS'),
			moment(11854000, 120000, 'Just Chatting'),
		],
	};

	assert.deepEqual(chaptersFromMoments(moments, 11974), [
		{ title: 'Fortnite', startSec: 0, durationSec: 6532 },
		// The game's own name, not the streamer's capitalisation of it.
		{ title: 'Exodus', startSec: 6532, durationSec: 5322 },
		{ title: 'Just Chatting', startSec: 11854, durationSec: 120 },
	]);
});

test('chaptersFromMoments runs a last marker with no length to the end of the video', () => {
	// Exactly what Twitch returned for a VOD that went back to its first game.
	const moments = {
		edges: [moment(0, 6864000, 'ROB RUN'), moment(6864000, 7115000, 'DayZ'), moment(13979000, 0, 'ROB RUN')],
	};

	assert.deepEqual(chaptersFromMoments(moments, 30076).at(-1), { title: 'ROB RUN', startSec: 13979, durationSec: 16097 });
});

test('chaptersFromMoments takes a missing length from the next marker', () => {
	const moments = { edges: [moment(0, 0, 'A'), moment(60000, 0, 'B')] };
	assert.deepEqual(chaptersFromMoments(moments, 100), [
		{ title: 'A', startSec: 0, durationSec: 60 },
		{ title: 'B', startSec: 60, durationSec: 40 },
	]);
});

test('chaptersFromMoments sorts the markers and keeps them inside the video', () => {
	const moments = { edges: [moment(60000, 0, 'B'), moment(0, 60000, 'A'), moment(90000, 500000, 'C')] };
	assert.deepEqual(
		chaptersFromMoments(moments, 100).map((c) => [c.title, c.startSec, c.durationSec]),
		[
			['A', 0, 60],
			['B', 60, 30],
			['C', 90, 10],
		]
	);
});

test('chaptersFromMoments falls back to the description when there is no game', () => {
	const moments = { edges: [{ node: { positionMilliseconds: 0, durationMilliseconds: 1000, description: 'Something' } }] };
	assert.equal(chaptersFromMoments(moments, 10)[0].title, 'Something');
});

test('chaptersFromMoments gives nothing for a VOD that stayed on one game', () => {
	assert.deepEqual(chaptersFromMoments({ edges: [] }, 22240), []);
	assert.deepEqual(chaptersFromMoments(null, 22240), []);
	assert.deepEqual(chaptersFromMoments(undefined), []);
});

const LIVE_TOKEN = {
	value: JSON.stringify({ authorization: { forbidden: false, reason: '' }, channel: 'somechannel' }),
	signature: 'abc123',
};

test('normalizeLive shapes the current broadcast, with the channel endpoint of usher as its playlist', () => {
	const media = normalizeLive(
		{
			login: 'somechannel',
			stream: { id: '322022794592', title: ' Jail Time ', createdAt: '2026-12-23T04:44:39Z', viewersCount: 14187, game: { name: 'ROB RUN' } },
		},
		LIVE_TOKEN
	);
	assert.equal(media.kind, 'live');
	assert.equal(media.id, '322022794592');
	assert.equal(media.title, 'Jail Time');
	assert.equal(media.channel, 'somechannel');
	assert.equal(media.durationSec, null);
	assert.equal(media.views, 14187);
	assert.equal(media.category, 'ROB RUN');
	const url = new URL(media.masterUrl);
	assert.equal(url.origin + url.pathname, 'https://usher.ttvnw.net/api/channel/hls/somechannel.m3u8');
	assert.equal(url.searchParams.get('sig'), 'abc123');
	assert.equal(webUrl(media), 'https://www.twitch.tv/somechannel');
});

test('normalizeLive explains a refused live token instead of handing back a URL that will 403', () => {
	const token = { value: JSON.stringify({ authorization: { forbidden: true, reason: 'geoblocked' } }), signature: 's' };
	assert.throws(
		() => normalizeLive({ login: 'c', stream: { id: '1' } }, token),
		/will not play channel c: geoblocked/
	);
});
