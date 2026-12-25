import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
	freeSpaceBytes,
	isUuid,
	isWebUrl,
	normalizeTitle,
	parseTimestamp,
	parseTimecode,
	resolveOutputDir,
	sanitizeFilename,
	truncateBytes,
	uniquePath,
	uuidV7Timestamp,
} from '../src/util.js';

/** A temporary folder removed when the test ends, however it ends: early returns included. */
function scratchDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-test-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('sanitizeFilename keeps spaces and readable characters', () => {
	assert.equal(sanitizeFilename('LAST DANCE GTA RP'), 'LAST DANCE GTA RP');
});

test('sanitizeFilename strips characters filesystems reject', () => {
	assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'abcdefghij');
});

test('sanitizeFilename collapses whitespace and trims dots', () => {
	assert.equal(sanitizeFilename('  ..spaced   out..  '), 'spaced out');
});

test('sanitizeFilename truncates to the requested length', () => {
	assert.equal(sanitizeFilename('x'.repeat(200), 10).length, 10);
});

test('sanitizeFilename falls back when nothing usable remains', () => {
	assert.equal(sanitizeFilename('///'), 'video');
	assert.equal(sanitizeFilename(''), 'video');
	assert.equal(sanitizeFilename(null), 'video');
});

test('sanitizeFilename avoids names reserved on Windows', () => {
	assert.equal(sanitizeFilename('CON'), 'video');
	assert.equal(sanitizeFilename('lpt1'), 'video');
});

test('uniquePath returns the plain path when nothing is in the way', (t) => {
	const dir = scratchDir(t);
	assert.equal(uniquePath(dir, 'video.mp4'), join(dir, 'video.mp4'));
});

test('uniquePath never overwrites an existing file', (t) => {
	const dir = scratchDir(t);
	writeFileSync(join(dir, 'video.mp4'), '');
	assert.equal(uniquePath(dir, 'video.mp4'), join(dir, 'video (2).mp4'));

	writeFileSync(join(dir, 'video (2).mp4'), '');
	assert.equal(uniquePath(dir, 'video.mp4'), join(dir, 'video (3).mp4'));
});

test('parseTimecode understands every accepted shape', () => {
	assert.equal(parseTimecode('90'), 90);
	assert.equal(parseTimecode('1:30'), 90);
	assert.equal(parseTimecode('01:23:45'), 5025);
	assert.equal(parseTimecode('00:00:04.5'), 4.5);
	assert.equal(parseTimecode(' 10 '), 10);
});

test('parseTimecode rejects nonsense', () => {
	for (const bad of ['abc', '', '1:2:3:4', '-5', '1:2:3.', null, undefined]) {
		assert.equal(parseTimecode(bad), null, `expected null for ${JSON.stringify(bad)}`);
	}
});

test('isUuid accepts canonical uuids only', () => {
	assert.ok(isUuid('d3498feb-7e9a-413e-a5b0-f006f3b2c902'));
	assert.ok(isUuid('019FDD44-F600-7184-BF35-FF795A9B372C'));
	assert.equal(isUuid('not-a-uuid'), false);
	assert.equal(isUuid('d3498feb7e9a413ea5b0f006f3b2c902'), false);
});

test('uuidV7Timestamp decodes the embedded start time', () => {
	const decoded = uuidV7Timestamp('019fdd44-f600-7184-bf35-ff795a9b372c');
	assert.equal(decoded.toISOString(), '2026-08-07T17:28:32.000Z');
});

test('uuidV7Timestamp ignores other uuid versions', () => {
	assert.equal(uuidV7Timestamp('d3498feb-7e9a-413e-a5b0-f006f3b2c902'), null);
	assert.equal(uuidV7Timestamp('nonsense'), null);
});

test('parseTimestamp treats a missing timezone as UTC', () => {
	// Kick returns this form in channel listings; Date() alone would read it as local time.
	assert.equal(parseTimestamp('2026-08-07 17:28:32').toISOString(), '2026-08-07T17:28:32.000Z');
});

test('parseTimestamp honours an explicit offset', () => {
	assert.equal(parseTimestamp('2026-08-07T17:28:32+00:00').toISOString(), '2026-08-07T17:28:32.000Z');
	assert.equal(parseTimestamp('2026-08-07T19:28:32+02:00').toISOString(), '2026-08-07T17:28:32.000Z');
});

test('parseTimestamp agrees across both Kick formats for the same instant', () => {
	assert.equal(
		parseTimestamp('2026-08-07 17:28:32').getTime(),
		parseTimestamp('2026-08-07T17:28:32+00:00').getTime()
	);
});

test('parseTimestamp returns null for junk', () => {
	assert.equal(parseTimestamp('not a date'), null);
	assert.equal(parseTimestamp(null), null);
	assert.equal(parseTimestamp(''), null);
});

test('normalizeTitle strips trailing chat commands', () => {
	assert.equal(
		normalizeTitle('LAST DANCE GTA RP - STREFA.RP [DAY 1]| !sklep !skins !holy !swap !steel'),
		'LAST DANCE GTA RP - STREFA.RP [DAY 1]'
	);
});

test('normalizeTitle strips chat commands wherever they appear', () => {
	assert.equal(normalizeTitle('!drop grind na rankingu !sklep'), 'grind na rankingu');
});

test('normalizeTitle keeps Polish characters intact', () => {
	assert.equal(normalizeTitle('WIELKI UPDATE DO GOLFA - BITWA STREAMERÓW'), 'WIELKI UPDATE DO GOLFA - BITWA STREAMERÓW');
	assert.equal(normalizeTitle('zażółć gęślą jaźń'), 'zażółć gęślą jaźń');
});

test('normalizeTitle drops exclamation marks that upset shells', () => {
	assert.equal(normalizeTitle('WOW! ale gra'), 'WOW ale gra');
});

test('normalizeTitle cuts at a word boundary', () => {
	const result = normalizeTitle('alpha bravo charlie delta echo foxtrot golf hotel india', 30);
	assert.ok(result.length <= 30);
	assert.ok(!result.endsWith('-'), 'must not end on a separator');
	assert.equal(result, 'alpha bravo charlie delta echo');
});

test('normalizeTitle falls back when only commands remain', () => {
	assert.equal(normalizeTitle('!sklep !skins'), 'untitled');
	assert.equal(normalizeTitle(''), 'untitled');
	assert.equal(normalizeTitle(null), 'untitled');
});

test('resolveOutputDir defaults to the current directory', () => {
	assert.equal(resolveOutputDir({ cwd: '/home/u/work' }), '/home/u/work');
});

test('resolveOutputDir prefers --dir over the environment', () => {
	const dir = resolveOutputDir({ dir: '/explicit', envDir: '/from-env', cwd: '/home/u' });
	assert.equal(dir, '/explicit');
});

test('resolveOutputDir uses ANY_DL_DIR when no --dir is given', () => {
	assert.equal(resolveOutputDir({ envDir: '/from-env', cwd: '/home/u' }), '/from-env');
});

test('resolveOutputDir resolves a relative directory against the cwd', () => {
	assert.equal(resolveOutputDir({ dir: 'out', cwd: '/home/u/work' }), resolve('/home/u/work', 'out'));
});

test('resolveOutputDir expands a leading tilde', () => {
	const dir = resolveOutputDir({ dir: '~/Videos', cwd: '/somewhere' });
	assert.equal(dir, join(homedir(), 'Videos'));
});

test('resolveOutputDir expands "~\\" on Windows only, where no shell does it', () => {
	assert.equal(resolveOutputDir({ dir: '~\\Videos', cwd: '/somewhere', platform: 'win32' }), join(homedir(), 'Videos'));
	// Elsewhere a backslash is part of a name, and "~\Videos" is a folder in the cwd.
	assert.equal(resolveOutputDir({ dir: '~\\Videos', cwd: '/somewhere', platform: 'linux' }), resolve('/somewhere', '~\\Videos'));
});

test('resolveOutputDir adds a channel subdirectory when asked', () => {
	const dir = resolveOutputDir({ dir: '/videos', channel: 'xmerghani', perChannel: true, cwd: '/home/u' });
	assert.equal(dir, join('/videos', 'xmerghani'));
});

test('resolveOutputDir ignores the channel subdirectory without a channel', () => {
	assert.equal(resolveOutputDir({ dir: '/videos', perChannel: true, cwd: '/home/u' }), '/videos');
});

test('resolveOutputDir keeps a hostile channel name from escaping the directory', () => {
	const dir = resolveOutputDir({ dir: '/videos', channel: '../../etc', perChannel: true, cwd: '/home/u' });
	assert.equal(dir, join('/videos', 'etc'));
});

test('sanitizeFilename folds accented Latin letters to plain ASCII', () => {
	assert.equal(sanitizeFilename('BITWA STREAMERÓW'), 'BITWA STREAMEROW');
	assert.equal(sanitizeFilename('zażółć gęślą jaźń'), 'zazolc gesla jazn');
	assert.equal(sanitizeFilename('crème brûlée café'), 'creme brulee cafe');
});

test('sanitizeFilename transliterates letters NFD cannot decompose', () => {
	assert.equal(sanitizeFilename('Łódź'), 'Lodz');
	assert.equal(sanitizeFilename('Straße'), 'Strasse');
	assert.equal(sanitizeFilename('Ærø'), 'AEro');
});

test('sanitizeFilename leaves non-Latin scripts alone', () => {
	// Folding these would destroy the name rather than simplify it.
	assert.equal(sanitizeFilename('Привет мир'), 'Привет мир');
	assert.equal(sanitizeFilename('日本語のタイトル'), '日本語のタイトル');
});

test('sanitizeFilename keeps the marks that spell words in other scripts', () => {
	for (const name of ['Привет мой йогурт', 'हिन्दी में', 'สวัสดีที่นี่', 'ガンダム', 'Καλημέρα']) {
		assert.equal(sanitizeFilename(name), name.normalize('NFC'));
	}
	// Decomposed input comes out composed, so both spellings give one name.
	assert.equal(sanitizeFilename('ガンダム'.normalize('NFD')), 'ガンダム');
	// Latin letters next to them are still folded, stacked accents included.
	assert.equal(sanitizeFilename('Żółć ガ ế'), 'Zolc ガ e');
	// An emoji's selector goes, as it always has: these names must not change.
	assert.equal(sanitizeFilename('\u2764\ufe0f live 1\ufe0f\u20e3'), '\u2764 live 1');
});

test('freeSpaceBytes reports something plausible for a real directory', () => {
	const free = freeSpaceBytes(tmpdir());
	assert.equal(typeof free, 'number');
	assert.ok(free > 0, 'a writable temp directory should have some space');
});

test('freeSpaceBytes returns null rather than guessing for a bad path', () => {
	// Callers must treat null as "unknown", never as "no space left".
	assert.equal(freeSpaceBytes('/no/such/path/anywhere-12345'), null);
});

test('uniquePath honours an absolute filename instead of nesting it under the directory', (t) => {
	const dir = scratchDir(t);
	const elsewhere = scratchDir(t);
	const target = join(elsewhere, 'x.mp4');
	assert.equal(uniquePath(dir, target), target);

	writeFileSync(target, '');
	assert.equal(uniquePath(dir, target), join(elsewhere, 'x (2).mp4'));
});

test('isWebUrl accepts only http(s) addresses', () => {
	assert.equal(isWebUrl('https://cdn.example/clip.mp4'), true);
	assert.equal(isWebUrl('http://cdn.example/a.m3u8?x=1'), true);
	for (const value of [
		'file:///etc/passwd',
		'concat:/a.ts|/b.ts',
		'subfile,,start,0,end,4,,:/etc/passwd',
		'tcp://127.0.0.1:1',
		'data:video/mp4;base64,AAAA',
		'/home/user/video.mp4',
		'C:\\Users\\x\\video.mp4',
		'',
		null,
		undefined,
	]) {
		assert.equal(isWebUrl(value), false, String(value));
	}
});

// A hostile site sets the title. Trimming dots and spaces off both ends with
// /^[...]+|[...]+$/ was quadratic: 40,000 dots took four seconds.
test('titles made of long runs of dots are cleaned in linear time', () => {
	const title = `a${'.'.repeat(100_000)}b${' . '.repeat(30_000)}`;
	const started = Date.now();
	assert.equal(sanitizeFilename(title).length, 120);
	assert.equal(sanitizeFilename('.'.repeat(100_000)), 'video');
	assert.equal(normalizeTitle(title), 'a');
	assert.equal(normalizeTitle('.'.repeat(100_000)), 'untitled');
	assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('truncateBytes cuts to a UTF-8 length between whole characters', () => {
	assert.equal(truncateBytes('abc', 3), 'abc');
	assert.equal(truncateBytes('abcd', 3), 'abc');
	// Three bytes each: four bytes hold one, not one and a third.
	assert.equal(truncateBytes('配信者', 4), '配');
	// A four-byte emoji is two UTF-16 units; neither half is ever kept alone.
	assert.equal(truncateBytes('a🔥', 4), 'a');
	assert.equal(truncateBytes('a🔥', 5), 'a🔥');
	assert.equal(truncateBytes('🇵🇱🇵🇱', 7), '', 'a flag is two code points and goes as one');
	assert.equal(truncateBytes('🇵🇱🇵🇱', 8), '🇵🇱');
	assert.equal(truncateBytes('abc', 0), '');
	assert.equal(truncateBytes(null, 5), '');
});

test('sanitizeFilename caps in bytes as well as characters', () => {
	assert.equal(sanitizeFilename('配信'.repeat(100), 120, 'video', 10), '配信配');
	assert.equal(sanitizeFilename('ab . 配信', 120, 'video', 6), 'ab', 'no trailing dot or space after the cut');
	assert.equal(sanitizeFilename('配信', 120, 'video', 2), 'video');
	assert.equal(sanitizeFilename('配信', 120, '', 2), '');
	// ASCII under the character cap is never touched by the byte cap.
	assert.equal(sanitizeFilename('x'.repeat(120)), 'x'.repeat(120));
});
