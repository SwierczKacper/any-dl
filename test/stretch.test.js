import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { taggedMp4 } from '../scripts/tagged-mp4.mjs';
import { copyByName, createIdIndex, fileHolds, findPartSet, findPartsHolding } from '../src/batch.js';
import { fileMetadata } from '../src/ffmpeg.js';
import { readMp4Tags } from '../src/mp4tags.js';
import { planParts } from '../src/parts.js';
import { PROVIDERS } from '../src/providers/index.js';
import * as twitch from '../src/providers/twitch.js';
import { chainStretches, formatQuality, formatStretch, parseQuality, parseStretch, stretchOf } from '../src/stretch.js';

// The stand-in is found once per process, so it is set before cli.js looks.
const SKIP = process.platform === 'win32' ? 'the stand-in ffmpeg is a shell script' : false;
const FAKE = fileURLToPath(new URL('../scripts/fake-ffmpeg.mjs', import.meta.url));
const binDir = mkdtempSync(join(tmpdir(), 'any-dl-fake-ffmpeg-'));
writeFileSync(join(binDir, 'ffmpeg'), `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`);
chmodSync(join(binDir, 'ffmpeg'), 0o755);
process.on('exit', () => rmSync(binDir, { recursive: true, force: true }));

const LINK = 'https://www.twitch.tv/videos/2345678901';
const KEY = 'twitch:vod:2345678901';
const said = (text) => parseStretch(text);
const stretch = (from, to, total = null, extra = {}) => ({ from, to, end: false, soFar: false, total, ...extra });
const atEnd = { end: true };
const soFar = { end: true, soFar: true };

// --- the tag ------------------------------------------------------------------------

test('a stretch is written so a person can read it, and read back as it was', () => {
	const cases = [
		[stretch(600, 1200, 12665), 'Video from 00:10:00 to 00:20:00 (of 03:31:05)'],
		[stretch(0, 12664.5, 12665, atEnd), 'Video from 00:00:00 to 03:31:04.5, its end (of 03:31:05)'],
		[stretch(0, 4350.066, 4364, soFar), 'Video from 00:00:00 to 01:12:30.066, its end so far (of 01:12:44)'],
		[stretch(0, null, null, atEnd), 'Video from 00:00:00 to its end'],
		[stretch(1.25, 360000), 'Video from 00:00:01.25 to 100:00:00'],
	];
	for (const [value, text] of cases) {
		assert.equal(formatStretch(value), text);
		assert.deepEqual(parseStretch(text), value);
	}
	// Rounding must not make sixty seconds of a minute.
	assert.equal(formatStretch(stretch(0, 59.9996)), 'Video from 00:00:00 to 00:01:00');
});

test('a description that is not ours says nothing, and a damaged one vouches for nothing', () => {
	for (const text of [null, undefined, '', 'My holiday', 'video from 00:00:00 to 00:01:00']) assert.equal(parseStretch(text), null);
	const damaged = [
		'Video from 00:00:00 to 00:01:00 ',
		'Video from 00:00:00 to 00:01:00 (of 00:01:00) edited',
		'Video from 00:00:00 to 00:61:00',
		'Video from 0:00 to 1:00',
		'Video from 00:05:00 to 00:01:00',
		'Video from 00:01:00 to 00:01:00',
		'Video from 00:00:00 to end',
		`Video from 00:00:00 to 00:01:00${' '.repeat(1_000_000)}`,
	];
	for (const text of damaged) {
		const parsed = parseStretch(text);
		assert.ok(parsed, text.slice(0, 60));
		assert.equal(fileHolds({ stretch: parsed, durationSec: 60 }, { itemSec: 60 }), false);
		assert.equal(fileHolds({ stretch: parsed, durationSec: 60 }, { from: 0, to: 10, itemSec: 60 }), false);
		assert.equal(chainStretches([{ stretch: parsed, durationSec: 60 }], { to: 10 }), null);
	}
});

test('a quality is read back as it was written, and not out of anything else', () => {
	for (const name of ['1080p60', '360p', '1080p-vp9', 'audio_only', 'original']) assert.equal(parseQuality(formatQuality(name)), name);
	for (const text of [null, undefined, '', 'Quality: ', '720p60', 'quality: 720p60', 'fun, Quality: 720p60', 'Quality: 720p60, fun', `Quality: ${'x'.repeat(500)}`]) {
		assert.equal(parseQuality(text), null, text);
	}
});

test('stretchOf takes the end of a stream from its playlist', () => {
	const vod = { totalSeconds: 100.5, complete: true };
	assert.deepEqual(stretchOf({ itemSec: 100, playlist: vod }), stretch(0, 100.5, 100, atEnd));
	assert.deepEqual(stretchOf({ from: 20, to: 40, itemSec: 100, playlist: vod }), stretch(20, 40, 100));
	assert.deepEqual(stretchOf({ from: 20, to: 100, itemSec: 100, playlist: vod }), stretch(20, 100, 100, atEnd), 'half a second is no cut');
	assert.deepEqual(stretchOf({ from: 20, to: 98, itemSec: 100, playlist: vod }), stretch(20, 98, 100));
	assert.deepEqual(stretchOf({ to: 7200, itemSec: 100, playlist: vod }), stretch(0, 100.5, 100, atEnd));
	// Still running: listed ahead of what there is.
	assert.deepEqual(stretchOf({ to: 120, itemSec: 120, playlist: { totalSeconds: 100, complete: false } }), stretch(0, 100, 120, soFar));
	assert.deepEqual(stretchOf({ playlist: vod }), stretch(0, 100.5, null, atEnd));
});

test('stretchOf without a playlist does not take the listed length for the end', () => {
	assert.deepEqual(stretchOf({ itemSec: 46 }), stretch(0, 46, 46, atEnd));
	assert.deepEqual(stretchOf({ to: 46, itemSec: 46 }), stretch(0, 46, 46), 'the clip may be 50 s');
	assert.deepEqual(stretchOf({ to: 3600, itemSec: 46 }), stretch(0, 46, 46, atEnd));
	assert.deepEqual(stretchOf({}), stretch(0, null, null, atEnd));
	assert.deepEqual(stretchOf({ from: 5, to: 9 }), stretch(5, 9));
});

test('fileMetadata puts the stretch in the description, and leaves it out of a live recording', () => {
	assert.equal(fileMetadata({ title: 't', stretch: stretch(0, 60, 120) }).description, 'Video from 00:00:00 to 00:01:00 (of 00:02:00)');
	assert.equal('description' in fileMetadata({ title: 't' }), false);
});

// Every ffmpeg writes this atom to MP4 by itself; the reader has to find it there.
const REAL_FFMPEG = (() => {
	try {
		return /--enable-libx264/.test(execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }));
	} catch {
		return false;
	}
})();
test('the description and the quality ffmpeg writes are the ones read back', { skip: REAL_FFMPEG ? false : 'no ffmpeg with x264 on PATH' }, () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-stretch-'));
	try {
		const path = join(dir, 'a.mp4');
		const { description, keywords } = fileMetadata({ stretch: stretch(600, 1200, 12665), quality: '720p60' });
		execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=1', '-metadata', `comment=${LINK}`, '-metadata', `description=${description}`, '-metadata', `keywords=${keywords}`, path]);
		const tags = readMp4Tags(path);
		assert.equal(tags.description, description);
		assert.equal(tags.keywords, 'Quality: 720p60');
		assert.equal(tags.comment, LINK);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- one file -------------------------------------------------------------------------

const file = (durationSec, text) => ({ durationSec, stretch: text == null ? null : said(text) });
const WHOLE = { from: null, to: null };

test('fileHolds tells a cut from the whole exactly', () => {
	const holds = (durationSec, text, itemSec, wanted = WHOLE) => fileHolds(file(durationSec, text), { ...wanted, itemSec });
	// A Kick clip listed at 46 s that runs 50: by length these are the same.
	assert.equal(holds(50, 'Video from 00:00:00 to 00:00:46, its end (of 00:00:46)', 46), true);
	assert.equal(holds(46, 'Video from 00:00:00 to 00:00:46 (of 00:00:46)', 46), false);
	assert.equal(holds(45, 'Video from 00:00:01 to 00:00:46, its end (of 00:00:46)', 46), false);
	assert.equal(holds(3590, 'Video from 00:00:00 to 00:59:50 (of 01:00:00)', 3600), false);

	// The tag never makes up for a file that is short.
	assert.equal(holds(30, 'Video from 00:00:00 to 00:00:46, its end (of 00:00:46)', 46), false);
	assert.equal(holds(null, 'Video from 00:00:00 to its end', 46), false);
	// Nor does an edited total that would make a longer video look unchanged.
	assert.equal(holds(60, 'Video from 00:00:00 to 00:01:00, its end (of 01:00:00)', 3600), false);
});

test('fileHolds knows a video that has grown since', () => {
	const holds = (durationSec, text, itemSec) => fileHolds(file(durationSec, text), { ...WHOLE, itemSec });
	const ten = 'Video from 00:00:00 to 10:00:00, its end (of 10:00:01)';
	assert.equal(holds(36000, ten, 36002), true, 'listed a little differently');
	assert.equal(holds(36000, ten, 36300), false, 'five minutes that length alone let pass');
	const running = 'Video from 00:00:00 to 10:00:00, its end so far (of 10:00:20)';
	assert.equal(holds(36000, running, 36020), true, 'nothing new to fetch');
	assert.equal(holds(36000, running, 36021), false, 'the last seconds were still to come');
	assert.equal(holds(36000, running, 36001), true, 'it stopped where the file does');
	assert.equal(holds(36000, 'Video from 00:00:00 to its end', null), true);
	assert.equal(holds(36000, 'Video from 00:00:00 to its end', 40000), false);
});

test('fileHolds judges a range by where the file was cut', () => {
	const holds = (text, from, to, durationSec = 60, itemSec = 3600) => fileHolds(file(durationSec, text), { from, to, itemSec });
	const minute = 'Video from 00:01:00 to 00:02:00 (of 01:00:00)';
	assert.equal(holds(minute, 60, 120), true);
	assert.equal(holds(minute, 70, 110), true);
	assert.equal(holds(minute, 59, 120), false);
	assert.equal(holds(minute, 60, 121), false);
	assert.equal(holds(minute, 60, null), false);
	assert.equal(holds(minute, 60, 120, 40), false, 'cut short');
	const tail = 'Video from 00:59:00 to 01:00:00, its end (of 01:00:00)';
	assert.equal(holds(tail, 3540, null), true);
	assert.equal(holds(tail, 3540, 7200), true, 'past the end is the end');
	// The same command twice: an end a little past the listing, never the end.
	assert.equal(fileHolds(file(46, 'Video from 00:00:00 to 00:00:48 (of 00:00:46)'), { from: null, to: 48, itemSec: 46 }), true);
});

test('fileHolds takes the last stretch of a video listed a little longer than it is', () => {
	const holds = (durationSec, text, itemSec = 3601.5, from = 3580) => fileHolds(file(durationSec, text), { from, to: null, itemSec });
	const tail = 'Video from 00:59:40 to 01:00:00, its end (of 01:00:01.5)';
	assert.equal(holds(20, tail), true, 'all there was after its start');
	assert.equal(holds(18.5, tail), false, 'shorter than it says');
	assert.equal(holds(20, tail, 3610), false, 'the video has grown');
	assert.equal(holds(20, 'Video from 00:59:40 to 01:00:00 (of 01:00:01.5)'), false, 'a cut, not the end');
	// Further off than a listing is known to be, the end may be missing.
	assert.equal(holds(20, 'Video from 00:59:40 to 01:00:00, its end (of 01:00:05)', 3605), false);
	assert.equal(holds(20, 'Video from 00:59:40 to 01:00:00, its end so far (of 01:00:01.5)', 3603), false);
	// The whole video is held to its listed length as it always was.
	assert.equal(fileHolds(file(17.5, 'Video from 00:00:00 to 00:00:18.5, its end (of 00:00:20)'), { ...WHOLE, itemSec: 20 }), false);
});

test('copyByName goes by the stretch where there is one, and as before where there is none', () => {
	const files = {};
	const put = (name, durationSec, description = null) => {
		files[`/v/${name}.mp4`] = { title: 't', comment: LINK, durationSec, description };
	};
	const at = (name, wanted, options = {}) =>
		copyByName(`/v/${name}.mp4`, KEY, { ...WHOLE, itemSec: 3600, ...wanted }, { providers: PROVIDERS, readTags: (path) => files[path] ?? null, exists: (path) => path in files, ...options });
	const ranged = { byLength: false };

	put('cut', 3595, 'Video from 00:00:00 to 00:59:55 (of 01:00:00)');
	assert.equal(at('cut'), null);
	assert.equal(at('cut', { from: 0, to: 3595 }, ranged), '/v/cut.mp4');
	assert.equal(at('cut', { from: 0, to: 3600 }, ranged), null);

	// Another cut under the next number is not the whole, however it got there.
	put('cut (2)', 60, 'Video from 00:59:00 to 01:00:00 (of 01:00:00)');
	assert.equal(at('cut'), null);
	assert.equal(at('cut', { from: 3540, to: 3600 }, ranged), '/v/cut (2).mp4');
	// The whole, listed as longer than it is: fetched once more, not every time.
	put('cut (3)', 3000, 'Video from 00:00:00 to 00:50:00, its end (of 01:00:00)');
	assert.equal(at('cut'), '/v/cut (3).mp4');

	// Saved before the stretch was written.
	put('old', 3595);
	put('old (2)', 60);
	assert.equal(at('old'), '/v/old.mp4');
	assert.equal(at('old', { from: 60, to: 120 }, ranged), '/v/old.mp4', 'a range goes by the name');
	put('old', 60);
	assert.equal(at('old'), '/v/old (2).mp4');
	put('mixed', 60, 'Video from 00:00:00 to 00:01:00 (of 01:00:00)');
	put('mixed (2)', 60);
	assert.equal(at('mixed', { from: 60, to: 120 }, ranged), null, 'a number says nothing about which range');
});

test('an index finds a renamed cut for the same range only, and never an older file for a range', () => {
	const tags = {
		'cut.mp4': { title: 't', comment: LINK, durationSec: 60, description: 'Video from 00:01:00 to 00:02:00 (of 01:00:00)' },
		'old.mp4': { title: 't', comment: LINK, durationSec: 3600 },
	};
	const index = (...names) =>
		createIdIndex({
			providers: PROVIDERS,
			listDir: () => names.map((name) => ({ name, isDirectory: () => false, isFile: () => true })),
			readTags: (path) => tags[path.slice(join('/out', 'x').length - 1)],
		});
	const find = (names, wanted) => index(...names).find('/out', 1, KEY, { ...WHOLE, itemSec: 3600, ...wanted });
	assert.equal(find(['cut.mp4'], { from: 60, to: 120 }), join('/out', 'cut.mp4'));
	assert.equal(find(['cut.mp4'], { from: 60, to: 180 }), null);
	assert.equal(find(['cut.mp4'], {}), null);
	assert.equal(find(['old.mp4'], { from: 60, to: 120 }), null);
	assert.equal(find(['old.mp4'], {}), join('/out', 'old.mp4'));
});

// --- parts ----------------------------------------------------------------------------

const HOUR = 3600;
/** Parts as a scan returns them, from `[from, to, extra]`, a little over their plan. */
function parts(cuts, { total = 2 * HOUR, dir = '/v', stem = 's', over = 0.1 } = {}) {
	return cuts.map(([from, to, extra = {}], i) => ({
		path: join(dir, `${stem} - part 0${i + 1}.mp4`),
		title: `Stream (part ${i + 1}/${cuts.length})`,
		durationSec: to - from + over,
		stretch: stretch(from, to, total, extra),
		mtimeMs: 1000 - i,
	}));
}
const none = { exists: () => false };
const held = (entries, wanted, deps = none) => findPartsHolding(entries, wanted, deps);
const all = { from: 0, to: 2 * HOUR, openEnd: true };

test('findPartsHolding takes any parts that together hold what is wanted', () => {
	const recut = parts([[0, HOUR], [HOUR, 5000], [5000, 6400], [6400, 2 * HOUR, atEnd]]);
	const set = held(recut, all);
	assert.deepEqual(set.files, recut.map((part) => part.path));
	assert.equal(set.base, join('/v', 's.mp4'));
	assert.ok(held([...recut].reverse(), all));

	const range = parts([[600, 1200], [1200, 1800]]);
	assert.ok(held(range, { from: 600, to: 1800 }));
	assert.deepEqual(held(range, { from: 700, to: 1100 }).files, [range[0].path], 'only the ones needed');
	assert.equal(held(range, { from: 600, to: 1801 }), null);
	assert.equal(held(range, { from: 599, to: 1800 }), null);
	assert.equal(held(range, all), null);

	// Carried on after a stream had grown: from where the last part really ended.
	const grown = parts([[0, 3000], [3000, 4990, soFar], [4990, 2 * HOUR, atEnd]]);
	assert.ok(held(grown, all));
	assert.ok(held(parts([[0, 3000], [2900, 2 * HOUR]]), all), 'an overlap loses nothing');
});

test('findPartsHolding refuses whatever may not all be there', () => {
	const good = parts([[0, HOUR], [HOUR, 2 * HOUR, atEnd]]);
	assert.ok(held(good, all));
	const cases = {
		'nothing': [],
		'a part missing': [good[1]],
		'a gap of a second': parts([[0, HOUR - 1], [HOUR, 2 * HOUR]]),
		'a part shorter than it says': [good[0], { ...good[1], durationSec: HOUR - 20 }],
		'a part much longer than it says': [good[0], { ...good[1], durationSec: 2 * HOUR }],
		'a length that cannot be read': [good[0], { ...good[1], durationSec: null }],
		'one that says nothing': [good[0], { ...good[1], stretch: null }],
		'one with a damaged tag': [good[0], { ...good[1], stretch: said('Video from 01:00:00 to 02:00:00!') }],
		'parts in two folders': [good[0], { ...good[1], path: join('/w', 's - part 02.mp4') }],
		'parts of two downloads': [good[0], { ...good[1], path: join('/v', 's (2) - part 02.mp4') }],
		'a video longer by now': parts([[0, HOUR], [HOUR, 2 * HOUR - 60, atEnd]], { total: 2 * HOUR - 60 }),
		'a cut that stops short': parts([[0, HOUR], [HOUR, 2 * HOUR - 5]]),
	};
	for (const [name, entries] of Object.entries(cases)) assert.equal(held(entries, all), null, name);
	assert.equal(held(good, { from: 0, to: undefined, openEnd: true }), null, 'an item of unknown length');

	const deps = (complete) => ({ exists: (path) => path === join('/v', 's.parts.json'), readRegister: () => ({ complete }) });
	assert.equal(held(good, all, deps(false)), null, 'an unfinished register is resumed');
	assert.ok(held(good, all, deps(true)));
});

test('findPartsHolding takes renamed parts together', () => {
	const renamed = parts([[0, HOUR], [HOUR, 2 * HOUR, atEnd]]).map((part, i) => ({ ...part, path: join('/v', `gta ${i}.mp4`) }));
	assert.equal(held(renamed, all).base, join('/v', 'gta 0.mp4'));
});

test('findPartSet does not take a part for the plan when its tag says it was cut elsewhere', () => {
	const plan = planParts({ from: 0, to: 2 * HOUR, splitSeconds: HOUR });
	const set = (entries) => findPartSet(entries.map((entry, i) => ({ ...entry, mtimeMs: i + 1 })), { plan, durationSec: 2 * HOUR, ...none });
	const good = parts([[0, HOUR], [HOUR, 2 * HOUR, atEnd]]);
	assert.ok(set(good));
	assert.ok(set([{ ...good[0], stretch: null }, good[1]]), 'one saved before, one since');
	const elsewhere = parts([[600, HOUR + 600], [HOUR + 600, 2 * HOUR + 600]]);
	assert.equal(set(elsewhere), null);
	assert.ok(set(elsewhere.map((part) => ({ ...part, stretch: null }))), 'which only the length could not tell');
	assert.equal(set([good[0], { ...good[1], stretch: said('Video from ?') }]), null);
});

// --- the whole way: saved, the register lost, run again ---------------------------------

const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=51200,RESOLUTION=640x360\nmedia.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=25600,RESOLUTION=284x160\nmedia.m3u8\n';
const STEM = 'tester - 2026-12-01 - Stretch';

/** A site with one VOD of 10 s segments and one clip, and a batch run against it. */
async function withSite(run) {
	process.env.FFMPEG_PATH = join(binDir, 'ffmpeg');
	process.env.FAKE_FFMPEG_MODE = 'mp4';
	const { downloadMedia } = await import('../src/cli.js');
	const { parseArgs } = await import('../src/args.js');
	const site = { length: 6, running: false, clipSec: 50 };
	const server = createServer((request, response) => {
		if (request.url === '/master.m3u8') return response.end(MASTER);
		if (request.url === '/media.m3u8') {
			const list = Array.from({ length: site.length }, (_, i) => `#EXTINF:10.000,\n${i}.ts\n`).join('');
			return response.end(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n${list}${site.running ? '' : '#EXT-X-ENDLIST\n'}`);
		}
		return response.end(Buffer.alloc(64, 'x'));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	site.dir = mkdtempSync(join(tmpdir(), 'any-dl-stretch-'));
	const provider = { key: 'twitch', label: 'Test', webUrl: twitch.webUrl };
	const common = { title: 'Stretch', channel: 'tester', startTime: '2026-12-01T12:00:00Z', views: 0, category: null };
	site.vod = (durationSec = site.length * 10) => ({ ...common, kind: 'vod', id: '2345678901', durationSec, masterUrl: `${base}/master.m3u8` });
	site.clip = { ...common, kind: 'clip', id: 'FunnySlug-abc', durationSec: 46, directUrl: `${base}/clip.mp4` };
	site.run = async (media, range = {}, ...extra) => {
		// The stand-in knows nothing of a clip's length: what ffmpeg would copy.
		if (media.kind === 'clip') process.env.FAKE_FFMPEG_SECONDS = String(Math.min(range.to ?? Infinity, site.clipSec) - (range.from ?? 0));
		else if (site.copies) process.env.FAKE_FFMPEG_SECONDS = String(site.copies);
		else delete process.env.FAKE_FFMPEG_SECONDS;
		const options = parseArgs(['x', '--yes', '--progress', 'none', '--dir', site.dir, ...extra]);
		const index = createIdIndex({ providers: PROVIDERS });
		const batch = { index: 1, shouldStop: () => false, ...(options.split ? { idIndex: null, partIndex: index } : { idIndex: index, partIndex: null }) };
		const result = await downloadMedia(media, provider, options, { from: null, to: null, ...range, batch });
		return result.skippedBy ? `${result.status} by ${result.skippedBy}` : result.status;
	};
	site.lose = (name = STEM) => rmSync(join(site.dir, `${name}.parts.json`));
	site.saysOf = (name) => readMp4Tags(join(site.dir, name)).description;
	site.qualityOf = (name) => parseQuality(readMp4Tags(join(site.dir, name)).keywords);
	site.rename = (from, to) => renameSync(join(site.dir, from), join(site.dir, to));

	const write = process.stderr.write;
	process.stderr.write = () => true;
	try {
		return await run(site);
	} finally {
		process.stderr.write = write;
		for (const name of ['FFMPEG_PATH', 'FAKE_FFMPEG_MODE', 'FAKE_FFMPEG_SECONDS']) delete process.env[name];
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		rmSync(site.dir, { recursive: true, force: true });
	}
}

test('parts of a range are recognised without their register, for that range and no wider', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const range = { from: 10, to: 40 };
		assert.equal(await site.run(site.vod(), range, '--split', '15s'), 'saved');
		assert.equal(site.saysOf(`${STEM} - part 02.mp4`), 'Video from 00:00:25 to 00:00:40 (of 00:01:00)');
		site.lose();
		assert.equal(await site.run(site.vod(), range, '--split', '15s'), 'skipped by id');
		assert.equal(await site.run(site.vod(), { from: 20, to: 40 }, '--split', '5s'), 'skipped by id', 'inside it, however cut');

		const before = readFileSync(join(site.dir, `${STEM} - part 01.mp4`));
		assert.equal(await site.run(site.vod(), { from: 10, to: 50 }, '--split', '15s'), 'saved');
		assert.ok(existsSync(join(site.dir, `${STEM} (2) - part 01.mp4`)));
		assert.deepEqual(readFileSync(join(site.dir, `${STEM} - part 01.mp4`)), before);

		site.lose(`${STEM} (2)`);
		assert.equal(await site.run(site.vod(), {}, '--split', '15s'), 'saved', 'and neither is the whole');
	});
});

test('parts of a VOD that grew are recognised without their register, until it grows again', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		site.length = 3;
		site.running = true;
		assert.equal(await site.run(site.vod(37), {}, '--split', '20s'), 'saved');
		assert.equal(site.saysOf(`${STEM} - part 02.mp4`), 'Video from 00:00:20 to 00:00:30, its end so far (of 00:00:37)');
		site.length = 6;
		site.running = false;
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
		assert.equal(readdirSync(site.dir).filter((name) => name.includes('(2)')).length, 0);
		site.lose();
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'skipped by id');
		site.length = 9;
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
	});
});

test('a cut of a clip that misses only its unlisted end is told from the whole', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.clip, { to: 46 }), 'saved');
		assert.equal(await site.run(site.clip, { to: 46 }), 'skipped by name');
		assert.equal(await site.run(site.clip), 'saved');
		assert.equal(site.saysOf(`${STEM} (2).mp4`), 'Video from 00:00:00 to 00:00:46, its end (of 00:00:46)');
		assert.equal(await site.run(site.clip), 'skipped by name');
		assert.equal(await site.run(site.clip, { to: 46 }), 'skipped by name');

		// Renamed, each is still known for what it is.
		renameSync(join(site.dir, `${STEM}.mp4`), join(site.dir, 'cut.mp4'));
		assert.equal(await site.run(site.clip, { to: 46 }), 'skipped by id');
		rmSync(join(site.dir, `${STEM} (2).mp4`));
		assert.equal(await site.run(site.clip), 'saved');
	});
});

test('a range saved as one file does not stand in for another one', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), { from: 0, to: 20 }), 'saved');
		assert.equal(await site.run(site.vod(), { from: 0, to: 20 }), 'skipped by name');
		assert.equal(await site.run(site.vod(), { from: 20, to: 40 }), 'saved');
		assert.equal(await site.run(site.vod(), { from: 20, to: 40 }), 'skipped by name');
		assert.equal(await site.run(site.vod()), 'saved');
		assert.equal(await site.run(site.vod()), 'skipped by name');
		assert.equal(await site.run(site.vod(), { from: 40, to: 50 }), 'skipped by name', 'the whole has it');
		assert.equal(readdirSync(site.dir).length, 3);
	});
});

const QUALITY_NAMES = ['--output-template', '{title} [{quality}]'];

test('with {quality} in the name, a renamed file is found again, and only for its own quality', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const take = (quality, range = {}) => site.run(site.vod(), range, ...QUALITY_NAMES, '-q', quality);
		assert.equal(await take('360p'), 'saved');
		assert.equal(site.qualityOf('Stretch [360p].mp4'), '360p');
		assert.equal(site.saysOf('Stretch [360p].mp4'), 'Video from 00:00:00 to 00:01:00, its end (of 00:01:00)', 'as earlier versions read it');
		site.rename('Stretch [360p].mp4', 'mine.mp4');
		assert.equal(await take('360p'), 'skipped by id');
		assert.equal(await take('best'), 'skipped by id', 'whatever it was asked for as');
		assert.equal(await take('160p'), 'saved');
		assert.deepEqual(readdirSync(site.dir).sort(), ['Stretch [160p].mp4', 'mine.mp4']);

		// The stretch still has to be right.
		rmSync(join(site.dir, 'mine.mp4'));
		assert.equal(await take('360p', { from: 0, to: 20 }), 'saved');
		site.rename('Stretch [360p].mp4', 'cut.mp4');
		assert.equal(await take('360p', { from: 0, to: 20 }), 'skipped by id');
		assert.equal(await take('360p'), 'saved');
	});
});

test('a file named after a quality it is not in does not pass for it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const take = (quality) => site.run(site.vod(), {}, ...QUALITY_NAMES, '-q', quality);
		assert.equal(await take('160p'), 'saved');
		site.rename('Stretch [160p].mp4', 'Stretch [360p].mp4');
		const before = readFileSync(join(site.dir, 'Stretch [360p].mp4'));
		assert.equal(await take('360p'), 'saved');
		assert.deepEqual(readFileSync(join(site.dir, 'Stretch [360p].mp4')), before, 'left alone');
		assert.equal(site.qualityOf('Stretch [360p] (2).mp4'), '360p');
		assert.equal(await take('360p'), 'skipped by name');
		assert.equal(await take('160p'), 'skipped by id');
	});
});

test('without {quality} in the name, any quality counts', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), {}, '-q', '160p'), 'saved');
		assert.equal(await site.run(site.vod(), {}, '-q', '360p'), 'skipped by name');
		site.rename(`${STEM}.mp4`, 'mine.mp4');
		assert.equal(await site.run(site.vod(), {}, '-q', '360p'), 'skipped by id');
	});
});

test('with {quality} in the name, a file that does not say its quality goes by its name', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const take = () => site.run(site.vod(), {}, ...QUALITY_NAMES, '-q', '360p');
		const put = (extra) =>
			writeFileSync(join(site.dir, 'Stretch [360p].mp4'), taggedMp4({ durationSec: 60, title: 'Stretch', comment: LINK, ...extra }));
		const description = 'Video from 00:00:00 to 00:01:00, its end (of 00:01:00)';
		for (const extra of [{}, { description }, { description, keywords: 'holiday, 360p' }]) {
			put(extra);
			assert.equal(await take(), 'skipped by name');
			site.rename('Stretch [360p].mp4', 'renamed.mp4');
			assert.equal(await take(), 'saved', 'nothing says it is this quality');
			for (const name of readdirSync(site.dir)) rmSync(join(site.dir, name));
		}
		// Without its stretch either, its length was never looked at under such a name.
		put({ durationSec: 20 });
		assert.equal(await take(), 'skipped by name');
	});
});

test('a clip in one size is told apart as "original"', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.clip, {}, ...QUALITY_NAMES), 'saved');
		site.rename('Stretch [original].mp4', 'mine.mp4');
		assert.equal(await site.run(site.clip, {}, ...QUALITY_NAMES), 'skipped by id');
	});
});

test('--split parts named by quality are recognised without their register, for that quality', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		const take = (quality) => site.run(site.vod(), {}, ...QUALITY_NAMES, '-q', quality, '--split', '20s');
		assert.equal(await take('360p'), 'saved');
		site.lose('Stretch [360p]');
		assert.equal(await take('360p'), 'skipped by id');
		assert.equal(await take('160p'), 'saved');
		site.lose('Stretch [160p]');
		// Renamed, parts of both lie in one folder under no common name.
		for (const quality of ['160p', '360p']) {
			for (const n of [1, 2, 3]) site.rename(`Stretch [${quality}] - part 0${n}.mp4`, `${quality} ${n}.mp4`);
		}
		assert.equal(await take('360p'), 'skipped by id');
		rmSync(join(site.dir, '360p 2.mp4'));
		assert.equal(await take('360p'), 'saved', 'the gap is not filled from the other quality');
	});
});

test('a run without --split takes a single part that holds all it wants, and never several', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), {}, '--split', '1h'), 'saved');
		assert.match(readMp4Tags(join(site.dir, `${STEM} - part 01.mp4`)).title, /\(part 1\/1\)$/);
		assert.equal(await site.run(site.vod()), 'skipped by id');
		assert.equal(await site.run(site.vod(), { from: 10, to: 20 }), 'skipped by id');
		// The video has grown since: the part no longer holds all of it.
		site.length = 9;
		assert.equal(await site.run(site.vod()), 'saved');
	});
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
		assert.equal(await site.run(site.vod(), { from: 20, to: 40 }), 'skipped by id', 'the second part is that range');
		assert.equal(await site.run(site.vod(), { from: 10, to: 30 }), 'saved', 'spread over two');
		assert.equal(await site.run(site.vod()), 'saved');
	});
});

test('a --split run finds a video saved as one file after a rename, and no cut of it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod()), 'saved');
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'skipped by name');
		site.rename(`${STEM}.mp4`, 'renamed.mp4');
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'skipped by id');
		assert.equal(await site.run(site.vod(), { from: 10, to: 30 }, '--split', '10s'), 'skipped by id');
		// It has grown since, so the file no longer holds all of it.
		site.length = 9;
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
	});
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), { from: 10, to: 50 }), 'saved');
		site.rename(`${STEM}.mp4`, 'cut.mp4');
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
	});
});

test('a part renamed to the name of the whole video does not pass for it', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		assert.equal(await site.run(site.vod(), {}, '--split', '20s'), 'saved');
		site.rename(`${STEM} - part 01.mp4`, `${STEM}.mp4`);
		const before = readFileSync(join(site.dir, `${STEM}.mp4`));
		assert.equal(await site.run(site.vod()), 'saved');
		assert.deepEqual(readFileSync(join(site.dir, `${STEM}.mp4`)), before);
		assert.equal(await site.run(site.vod()), 'skipped by name');
	});
});

test('a part that does not say its stretch is not taken for the whole, whatever its length', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// One chapter kept of two, almost as long as the whole.
		writeFileSync(join(site.dir, 'a.mp4'), taggedMp4({ durationSec: 59.5, title: 'Stretch (part 1/1: SAROS)', comment: LINK }));
		assert.equal(await site.run(site.vod()), 'saved');
	});
});

test('a range up to the end of a VOD listed longer than its playlist is not fetched again', { skip: SKIP }, async () => {
	await withSite(async (site) => {
		// Asked for 21.5 s, ffmpeg copies the 20 there are.
		site.copies = 20;
		assert.equal(await site.run(site.vod(61.5), { from: 40 }), 'saved');
		assert.equal(readMp4Tags(join(site.dir, `${STEM}.mp4`)).durationSec, 20);
		assert.equal(site.saysOf(`${STEM}.mp4`), 'Video from 00:00:40 to 00:01:00, its end (of 00:01:01.5)');
		assert.equal(await site.run(site.vod(61.5), { from: 40 }), 'skipped by name');
		site.rename(`${STEM}.mp4`, 'tail.mp4');
		assert.equal(await site.run(site.vod(61.5), { from: 40 }), 'skipped by id');
	});
});

test('taggedMp4 makes files the reader takes for real ones', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-stretch-'));
	try {
		writeFileSync(join(dir, 'a.mp4'), taggedMp4({ durationSec: 12.5, title: 'Zażółć', comment: LINK, description: 'd', keywords: 'Quality: 720p60' }));
		const { bytesRead, ...tags } = readMp4Tags(join(dir, 'a.mp4'));
		assert.deepEqual(tags, { title: 'Zażółć', artist: null, date: null, comment: LINK, description: 'd', keywords: 'Quality: 720p60', durationSec: 12.5 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
