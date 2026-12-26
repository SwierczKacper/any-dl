import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import * as facebook from '../src/providers/facebook.js';
import { providerFor, resolveProvider } from '../src/providers/index.js';

/**
 * Facebook, against pages recorded in December 2026 and trimmed to the parts
 * the provider reads: the JSON blocks about the video, the owner and the meta
 * tags. Names other than the video's own are replaced, ids other than the
 * video's are fake, and CDN addresses are cut down to what carries meaning.
 */
const fixture = (name) => readFileSync(new URL(`../scripts/fixtures/facebook/${name}`, import.meta.url), 'utf8');

const VIDEO_ID = '350516239033939';
const REEL_ID = '1104865445899822';
const GONE_ID = '2094972104003231';

// --- Links ---------------------------------------------------------------------

test('Facebook links are routed to Facebook', () => {
	for (const link of [
		'https://www.facebook.com/watch/?v=1',
		'https://m.facebook.com/watch/?v=1',
		'https://web.facebook.com/reel/1',
		'https://fb.watch/abcDEF/',
		'https://facebook.com/somepage/videos/1/',
	]) {
		assert.equal(providerFor(link).key, 'facebook', link);
	}
});

test('every form of a video link gives the video id', () => {
	const cases = {
		'https://www.facebook.com/watch/?v=350516239033939': VIDEO_ID,
		'https://www.facebook.com/watch?v=350516239033939&ref=sharing': VIDEO_ID,
		'https://www.facebook.com/watch/live/?v=350516239033939': VIDEO_ID,
		'https://www.facebook.com/NASA/videos/350516239033939/': VIDEO_ID,
		'https://www.facebook.com/NASA/videos/we-are-nasa/350516239033939/': VIDEO_ID,
		'https://www.facebook.com/61597426395919/videos/1104865445899822/': REEL_ID,
		'https://www.facebook.com/reel/1104865445899822': REEL_ID,
		'https://www.facebook.com/reel/1104865445899822/?rdid=x&share_url=y': REEL_ID,
		'https://m.facebook.com/watch/?v=350516239033939': VIDEO_ID,
		'https://en-gb.facebook.com/NASA/videos/350516239033939/': VIDEO_ID,
		'https://www.facebook.com/video.php?v=350516239033939': VIDEO_ID,
		'https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fwww.facebook.com%2FNASA%2Fvideos%2F350516239033939%2F': VIDEO_ID,
	};
	for (const [link, id] of Object.entries(cases)) {
		assert.deepEqual(facebook.parseTarget(link), { type: 'video', id }, link);
	}
});

test('a short or share link is carried whole, to be opened later', () => {
	for (const link of ['https://fb.watch/abcDEF/', 'https://www.facebook.com/share/v/1AbCdEf/', 'https://www.facebook.com/share/r/1AbCdEf/']) {
		assert.deepEqual(facebook.parseTarget(link), { type: 'video', id: link });
	}
});

test('a post link is refused with a way forward', () => {
	assert.throws(
		() => facebook.parseTarget('https://www.facebook.com/story.php?story_fbid=1&id=2'),
		(error) => /post, not to a video/.test(error.message) && /copy its link/.test(error.hint)
	);
});

test('a page, a bare id and a bare name', () => {
	assert.deepEqual(facebook.parseTarget('https://www.facebook.com/NASA'), { type: 'channel', channel: 'NASA' });
	assert.deepEqual(facebook.parseTarget('https://www.facebook.com/NASA/videos/'), { type: 'channel', channel: 'NASA' });
	assert.deepEqual(facebook.parseTarget(VIDEO_ID), { type: 'video', id: VIDEO_ID });
	assert.deepEqual(facebook.parseTarget('NASA'), { type: 'channel', channel: 'NASA' });
});

test('the web link is one that opens any video, reel or not', () => {
	assert.equal(facebook.webUrl({ id: REEL_ID }), `https://www.facebook.com/watch/?v=${REEL_ID}`);
});

// --- Pages ---------------------------------------------------------------------

test('a page video: title, owner, time, length, views and both files', () => {
	const found = facebook.videoFromPage(fixture('video-page.html'), VIDEO_ID);
	assert.equal(found.title, 'We Are NASA');
	assert.equal(found.ownerName, 'Example Space Agency');
	assert.equal(found.startTime, '2018-11-17T16:01:01.000Z');
	assert.equal(found.durationSec, 143);
	assert.equal(found.views, 1082279);
	assert.equal(found.isLive, false);
	assert.equal(found.sources.length, 2);
	assert.match(found.sources[0], /AQMkH6fj1GlW/, 'the HD file first');
});

test('a reel: no title of its own, so the first line of its text', () => {
	const html = fixture('reel-page.html');
	const media = facebook.mediaFromPage(html, REEL_ID);
	assert.equal(media.title, '🌹✨ A ROSE THAT BLOOMS INTO 2027! 🎆❤️');
	assert.equal(media.channel, 'Example Reels', 'owner name looked up by the owner id');
	assert.equal(media.startTime, new Date(1797965892 * 1000).toISOString(), 'from the story around it');
	assert.equal(media.durationSec, 10);
	assert.equal(media.views, 0, 'this page carries no view count');
	assert.equal(media.kind, 'vod');
	assert.ok(media.aspect < 1, 'vertical');
});

test('only the requested video is read when the page holds others too', () => {
	const both = fixture('video-page.html') + fixture('reel-page.html');
	assert.match(facebook.videoFromPage(both, REEL_ID).sources[0], /AQPxHaVUNvdQ/);
	assert.match(facebook.videoFromPage(both, VIDEO_ID).sources[0], /AQMkH6fj1GlW/);
	assert.equal(facebook.videoFromPage(both, VIDEO_ID).ownerName, 'Example Space Agency');
});

test('a page with nothing about the video is refused as not shown', () => {
	assert.equal(facebook.videoFromPage(fixture('unavailable-page.html'), GONE_ID), null);
	assert.throws(
		() => facebook.mediaFromPage(fixture('unavailable-page.html'), GONE_ID),
		(error) => /not logged in/.test(error.message) && /live broadcast/.test(error.hint)
	);
});

test('a live broadcast is refused as such', () => {
	const live = `<script type="application/json">${JSON.stringify({
		video: { id: '5', is_live_streaming: true, broadcast_status: 'LIVE', browser_native_hd_url: 'https://x.test/a.mp4' },
	})}</script>`;
	assert.throws(() => facebook.mediaFromPage(live, '5'), /live broadcast/);
});

test('a video described but without files is refused as not shown', () => {
	const bare = `<script type="application/json">${JSON.stringify({ video: { id: '5', playable_duration_in_ms: 1000 } })}</script>`;
	assert.throws(() => facebook.mediaFromPage(bare, '5'), /not logged in/);
});

test('a malformed block does not hide the others', () => {
	const html = `<script type="application/json">{nope</script>${fixture('reel-page.html')}`;
	assert.equal(facebook.videoFromPage(html, REEL_ID).durationSec, 10);
});

test('titles: the og:title loses its counts and its page name', () => {
	const html = '<meta property="og:title" content="4.2M reactions &#xb7; 286K shares | A rose &amp; more | Some Page" />';
	assert.equal(facebook.titleFrom({ title: null }, html), 'A rose & more');
	assert.equal(facebook.titleFrom({ title: '' }, '<meta property="og:description" content="First line\n\n#tags" />'), 'First line');
	assert.equal(facebook.titleFrom({ title: null }, '<meta property="og:title" content="Facebook" />'), null);
});

// --- Sizes ---------------------------------------------------------------------

function box(type, ...parts) {
	const body = Buffer.concat(parts);
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length + 8);
	header.write(type, 4, 'latin1');
	return Buffer.concat([header, body]);
}

function tkhd(width, height) {
	const body = Buffer.alloc(84);
	body.writeUInt32BE(width * 65536, 76);
	body.writeUInt32BE(height * 65536, 80);
	return box('tkhd', body);
}

function stsd(code) {
	const entry = Buffer.alloc(16);
	entry.writeUInt32BE(1, 4);
	entry.writeUInt32BE(16, 8);
	entry.write(code, 12, 'latin1');
	return box('stsd', entry);
}

function mp4({ width, height, code, mdatFirst = false }) {
	const video = box('trak', tkhd(width, height), box('mdia', box('minf', box('stbl', stsd(code)))));
	const audio = box('trak', tkhd(0, 0), box('mdia', box('minf', box('stbl', stsd('mp4a')))));
	const moov = box('moov', video, audio);
	const ftyp = box('ftyp', Buffer.from('isom'));
	const mdat = box('mdat', Buffer.alloc(32));
	return mdatFirst ? Buffer.concat([ftyp, mdat]) : Buffer.concat([ftyp, moov, mdat]);
}

test('an MP4 header gives the picture size and codec', () => {
	assert.deepEqual(facebook.mp4VideoInfo(mp4({ width: 1280, height: 720, code: 'avc1' })), { width: 1280, height: 720, codec: 'avc1' });
	assert.deepEqual(facebook.mp4VideoInfo(mp4({ width: 480, height: 854, code: 'vp09' })), { width: 480, height: 854, codec: 'vp09' });
});

test('an MP4 whose header is not at the start, or is cut short, gives what it can', () => {
	assert.deepEqual(facebook.mp4VideoInfo(mp4({ width: 1280, height: 720, code: 'avc1', mdatFirst: true })), { width: null, height: null, codec: null });
	const whole = mp4({ width: 1280, height: 720, code: 'avc1' });
	assert.doesNotThrow(() => facebook.mp4VideoInfo(whole.subarray(0, 40)));
	assert.deepEqual(facebook.mp4VideoInfo(Buffer.alloc(0)), { width: null, height: null, codec: null });
});

const efgUrl = (tag, bitrate) =>
	`https://video.test/v.mp4?efg=${encodeURIComponent(Buffer.from(JSON.stringify({ vencode_tag: tag })).toString('base64'))}&bitrate=${bitrate}`;

test('qualities are named by the shorter side, best first, with bitrates', () => {
	const hd = efgUrl('xpv_progressive.FACEBOOK..C3.1280.sve_hd', 1044917);
	const sd = efgUrl('xpv_progressive.FACEBOOK..C3.400.sve_sd', 213082);
	const variants = facebook.variantsFrom([sd, hd], [{ width: 400, height: 224, codec: 'avc1' }, { width: 1280, height: 720, codec: 'avc1' }]);
	assert.deepEqual(
		variants.map((v) => [v.name, v.width, v.height, v.bandwidth]),
		[
			['720p', 1280, 720, 1044917],
			['224p', 400, 224, 213082],
		]
	);
});

test('a vertical video is named like a landscape one and shows no width', () => {
	const [variant] = facebook.variantsFrom(['https://video.test/a.mp4'], [{ width: 720, height: 1280, codec: 'avc1' }]);
	assert.equal(variant.name, '720p');
	assert.equal(variant.height, 720, 'what --quality 720 matches');
	assert.equal(variant.width, null);
});

test('a file that is not H.264 says so in its name and yields to H.264 at the same size', () => {
	const variants = facebook.variantsFrom(
		['https://video.test/a.mp4', 'https://video.test/b.mp4', 'https://video.test/c.mp4'],
		[{ width: 854, height: 480, codec: 'vp09' }, { width: 854, height: 480, codec: 'avc1' }, { width: 426, height: 238, codec: 'avc1' }]
	);
	assert.deepEqual(variants.map((v) => v.name), ['480p', '480p-vp9', '238p']);
});

test('a failed probe falls back to the width in the address and the page aspect', () => {
	const url = efgUrl('xpv_progressive.FACEBOOK..C3.720.dash_h264-basic-gen2_720p', 2557554);
	const [variant] = facebook.variantsFrom([url], [{}], 720 / 1280);
	assert.equal(variant.name, '720p');
	const [unknown] = facebook.variantsFrom(['https://video.test/a.mp4'], [{}], null);
	assert.equal(unknown.name, 'hd');
});

test('the same size twice is listed once', () => {
	const variants = facebook.variantsFrom(['https://video.test/a.mp4', 'https://video.test/b.mp4'], [{ width: 640, height: 360, codec: 'avc1' }, { width: 640, height: 360, codec: 'avc1' }]);
	assert.equal(variants.length, 1);
});

// --- Larger sizes --------------------------------------------------------------

const representation = ({ codecs, width, height, bandwidth, url }) =>
	`<Representation id="1" bandwidth="${bandwidth}" codecs="${codecs}" mimeType="x/mp4"${width ? ` width="${width}" height="${height}"` : ''} FBQualityLabel="360p"><BaseURL>${url}</BaseURL><SegmentBase indexRange="1-2"/></Representation>`;
const manifest = (...list) => `<?xml version="1.0"?><MPD type="static"><Period><AdaptationSet>${list.map(representation).join('')}</AdaptationSet></Period></MPD>`;
const AAC = { codecs: 'mp4a.40.5', bandwidth: 50_000, url: 'https://video.xx.fbcdn.net/a.mp4?x=1&amp;y=2' };
const vp9 = (width, height, bandwidth, name = height) => ({ codecs: 'vp09.00.40.08.00', width, height, bandwidth, url: `https://video.xx.fbcdn.net/${name}.mp4` });
const av1 = (width, height, bandwidth, name) => ({ codecs: 'av01.0.05M.08', width, height, bandwidth, url: `https://video.xx.fbcdn.net/${name}.mp4` });

test('a manifest gives the VP9 sizes above the ordinary ones, with their sound', () => {
	const variants = facebook.largerFromManifest(manifest(vp9(1920, 1080, 3_290_000), vp9(1280, 720, 2_540_000), AAC), { above: 720 });
	assert.equal(variants.length, 1);
	assert.deepEqual(variants[0], {
		name: '1080p-vp9',
		width: 1920,
		height: 1080,
		codec: 'vp9',
		frameRate: null,
		bandwidth: 3_340_000,
		url: 'https://video.xx.fbcdn.net/1080.mp4',
		optIn: true,
		sound: { url: 'https://video.xx.fbcdn.net/a.mp4?x=1&y=2' },
	});
});

test('AV1 sizes are named by the picture, not by the label, and the best of each is kept', () => {
	const list = [av1(720, 1280, 1_010_000, 'q30'), av1(1080, 1920, 4_170_000, 'q80'), av1(1080, 1920, 3_000_000, 'q75'), av1(1440, 2560, 4_500_000, 'q90'), AAC];
	const variants = facebook.largerFromManifest(manifest(...list), { above: 720 });
	assert.deepEqual(variants.map(({ name, width, url }) => [name, width, url.slice(-7)]), [
		['1440p-av1', null, 'q90.mp4'],
		['1080p-av1', null, 'q80.mp4'],
	]);
});

test('a manifest without sound offers nothing, unless the video has none', () => {
	const mute = manifest(vp9(1920, 1080, 3_000_000));
	assert.deepEqual(facebook.largerFromManifest(mute, { above: 720 }), []);
	const [silent] = facebook.largerFromManifest(mute, { above: 720, silent: true });
	assert.equal(silent.sound, null);
	assert.equal(silent.optIn, true);
});

test('H.264 in a manifest and a broken manifest offer nothing', () => {
	assert.deepEqual(facebook.largerFromManifest(manifest({ ...vp9(3840, 1536, 1), codecs: 'avc1.4D402A' }, AAC)), []);
	for (const text of ['', '<MPD', '<Representation '.repeat(1000), '<Representation codecs="vp09" width="1920" height="1080"><BaseURL>']) {
		assert.deepEqual(facebook.largerFromManifest(text), []);
	}
});

test('sound: the best bitrate, and xHE-AAC only when there is nothing else', () => {
	const xhe = { codecs: 'mp4a.40.42', bandwidth: 90_000, url: 'https://video.xx.fbcdn.net/xhe.mp4' };
	const low = { ...AAC, bandwidth: 20_000, url: 'https://video.xx.fbcdn.net/low.mp4' };
	const soundOf = (...sounds) => facebook.largerFromManifest(manifest(vp9(1920, 1080, 1), ...sounds))[0].sound.url;
	assert.match(soundOf(low, xhe, AAC), /\/a\.mp4/);
	assert.match(soundOf(xhe), /xhe/);
});

const browserPage = (fields) => `<script type="application/json">${JSON.stringify({ video: { id: '55555', ...fields } })}</script>`;
const ORDINARY = { id: '55555', durationSec: 100, variants: [{ name: '720p', height: 720, url: 'https://video.xx.fbcdn.net/hd.mp4?sig=1' }] };

/** moreQualities against a page with these fields; every file is `sizes[path]` bytes long and VP9. */
async function more(fields, sizes = {}, media = ORDINARY) {
	return withFetch(
		(call) => {
			if (call.url.startsWith('https://www.facebook.com/')) {
				assert.match(call.headers['user-agent'], /Firefox/, 'the bare one is shown H.264 only');
				return landed(browserPage(fields), call.url);
			}
			const { pathname } = new URL(call.url);
			return new Response(mp4({ width: 1920, height: 1080, code: 'vp09' }), { status: 206, headers: { 'content-range': `bytes 0-99/${sizes[pathname] ?? 1000}` } });
		},
		(calls) => facebook.moreQualities(media).then((variants) => ({ variants, calls }))
	);
}

test('moreQualities: the bitrate comes from the size of the files, not from the peak in the manifest', async () => {
	const { variants } = await more({ dash_manifest_xml_string: manifest(vp9(1920, 1080, 9_000_000), AAC) }, { '/1080.mp4': 12_000_000, '/a.mp4': 500_000 });
	assert.deepEqual(variants.map(({ name, bandwidth }) => [name, bandwidth]), [['1080p-vp9', 1_000_000]]);
});

test('moreQualities: a finished VP9 file is preferred to joining, and a known one is not looked at', async () => {
	const { variants, calls } = await more({
		browser_native_hd_url: 'https://video.xx.fbcdn.net/source.mp4',
		browser_native_sd_url: 'https://video.xx.fbcdn.net/hd.mp4?sig=2',
		dash_manifest_xml_string: manifest(vp9(1920, 1080, 9_000_000), AAC),
	});
	assert.deepEqual(variants.map(({ name, optIn, sound }) => [name, optIn, sound]), [['1080p-vp9', true, undefined]]);
	assert.equal(calls.length, 2, 'the page and the one new file');
});

test('moreQualities: nothing for a 360-degree video or one with nothing larger, an error for a page without the video', async () => {
	const big = manifest(vp9(1920, 1080, 9_000_000), AAC);
	assert.deepEqual((await more({ is_spherical: true, dash_manifest_xml_string: big })).variants, []);
	await assert.rejects(more({ dash_manifest_xml_string: big }, {}, { ...ORDINARY, id: '66666' }), { name: 'UserFacingError', message: /without the video/ });
	assert.deepEqual((await more({ dash_manifest_xml_string: manifest(vp9(1280, 720, 1), AAC) })).variants, []);
});

// --- Requests ------------------------------------------------------------------

async function withFetch(answer, run) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const call = { url: String(url), headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])) };
		calls.push(call);
		const reply = await answer(call);
		if (reply === undefined) throw new Error(`unexpected request: ${call.url}`);
		return reply;
	};
	try {
		return await run(calls);
	} finally {
		globalThis.fetch = original;
	}
}

/** A Response that says it came from `url`, as one after redirects does. */
function landed(body, url) {
	const response = new Response(body);
	Object.defineProperty(response, 'url', { value: url });
	return response;
}

test('getVideo reads the page with a plain user-agent and probes each file', async () => {
	const header = mp4({ width: 720, height: 1280, code: 'avc1' });
	await withFetch(
		(call) => {
			if (call.url.startsWith('https://www.facebook.com/watch/')) return landed(fixture('reel-page.html'), `https://www.facebook.com/reel/${REEL_ID}/`);
			if (call.url.startsWith('https://video.xx.fbcdn.net/')) return new Response(header, { status: 206 });
			return undefined;
		},
		async (calls) => {
			const media = await facebook.getVideo(REEL_ID);
			assert.equal(calls[0].url, `https://www.facebook.com/watch/?v=${REEL_ID}`);
			assert.equal(calls[0].headers['user-agent'], 'Mozilla/5.0', 'a Chrome user-agent is sometimes answered with 400');
			assert.equal(calls[0].headers['sec-fetch-mode'], 'navigate');
			const probes = calls.filter((call) => call.url.includes('fbcdn'));
			assert.equal(probes.length, 2);
			assert.match(probes[0].headers.range, /^bytes=0-\d+$/);
			assert.equal(media.variants[0].name, '720p');
			assert.equal(media.directUrl, media.variants[0].url);
			assert.equal(media.sources, undefined, 'internal fields stay internal');
		}
	);
});

test('a share link is followed, and the page it lands on is used as is', async () => {
	await withFetch(
		(call) => {
			if (call.url === 'https://www.facebook.com/share/r/1AbCdEf/') return landed(fixture('reel-page.html'), `https://www.facebook.com/reel/${REEL_ID}/?rdid=x`);
			if (call.url.includes('fbcdn')) return new Response(Buffer.alloc(0), { status: 206 });
			return undefined;
		},
		async (calls) => {
			const media = await facebook.getVideo('https://www.facebook.com/share/r/1AbCdEf/');
			assert.equal(media.id, REEL_ID);
			assert.equal(calls.filter((call) => call.url.includes('facebook.com')).length, 1, 'no second page request');
		}
	);
});

test('a share link that lands on the login page is refused when it names no video', async () => {
	await withFetch(
		() => landed('<html></html>', 'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fstory.php%3Fstory_fbid%3D1'),
		async () => {
			await assert.rejects(facebook.getVideo('https://www.facebook.com/share/v/1AbCdEf/'), /would not say which video/);
		}
	);
});

test('a share link that lands on the login page with a video in it opens that video', async () => {
	await withFetch(
		(call) => {
			if (call.url === 'https://fb.watch/abc/') return landed('', `https://www.facebook.com/login/?next=${encodeURIComponent(`https://www.facebook.com/reel/${REEL_ID}/`)}`);
			if (call.url.includes('/watch/')) return landed(fixture('reel-page.html'), `https://www.facebook.com/reel/${REEL_ID}/`);
			if (call.url.includes('fbcdn')) return new Response(Buffer.alloc(0), { status: 206 });
			return undefined;
		},
		async () => {
			assert.equal((await facebook.getVideo('https://fb.watch/abc/')).id, REEL_ID);
		}
	);
});

test('a video page that redirects to the login page is refused as not shown', async () => {
	await withFetch(
		() => landed('', 'https://www.facebook.com/login/?next=x'),
		async () => {
			await assert.rejects(facebook.getVideo(VIDEO_ID), /not logged in/);
		}
	);
});

test('channel listings are refused, saying why', async () => {
	await assert.rejects(facebook.getChannelVods('NASA'), (error) => /not logged in/.test(error.message) && /reel/.test(error.hint));
	await assert.rejects(facebook.getChannelClips('NASA'), /nothing to list/);
});

test('a bare name is not offered Facebook, which has no channels', async () => {
	let offered = null;
	await resolveProvider({
		target: 'somechannel',
		chooseSite: (providers) => {
			offered = providers.map((p) => p.key);
			return providers[0];
		},
	});
	assert.ok(offered && !offered.includes('facebook'));
	assert.ok(offered.includes('kick') && offered.includes('twitch'));
	// Named explicitly, it is still reachable, and says why it cannot list.
	assert.equal((await resolveProvider({ target: 'somechannel', provider: 'facebook' })).key, 'facebook');
});

// The page is the site's to shape: each of these used to be quadratic, or throw.
test('a hostile page is read in linear time and without throwing', () => {
	const started = Date.now();
	assert.deepEqual(facebook.pageJsonBlocks('<script type="application/json">'.repeat(200_000)), []);
	assert.deepEqual(facebook.pageJsonBlocks('<script type="application/json" a>{"a":1}</script>x<script type="application/json">[2]</script>'), [{ a: 1 }, [2]]);
	const spaces = `<meta property="og:title" content="Title${' '.repeat(500_000)}x">`;
	assert.equal(facebook.titleFrom({}, spaces), `Title${' '.repeat(500_000)}x`);
	const words = `<meta property="og:title" content="${'views '.repeat(100_000)}">`;
	assert.ok(facebook.titleFrom({}, words));
	assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);

	assert.equal(facebook.metaContent('<meta property="og:title" content="a &#x110000; &#99999999999; b">', 'og:title'), 'a \uFFFD \uFFFD b');
	assert.equal(facebook.titleFrom({}, '<meta property="og:title" content="1M views · 2K reactions | The real title | Page">'), 'The real title');
});
