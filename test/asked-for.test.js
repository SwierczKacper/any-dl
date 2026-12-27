import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseArgs } from '../src/args.js';
import { readBatchList } from '../src/batch.js';
import { acquireLock } from '../src/lock.js';
import { idName } from '../src/naming.js';
import { parseSplit } from '../src/parts.js';
import { fit } from '../src/prompt.js';

/** Things asked for that were quietly taken for something else, or answered with a stack trace. */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function withFolder(body) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-asked-'));
	try {
		await body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('--list with a link to one video is refused rather than downloading it', () => {
	const result = spawnSync(process.execPath, ['bin/any-dl.js', 'https://www.twitch.tv/videos/1', '--list'], { cwd: ROOT, encoding: 'utf8' });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /--list shows what a channel has/);
});

test('--qualities and --json are refused together', () => {
	assert.throws(() => parseArgs(['https://www.twitch.tv/videos/1', '--qualities', '--json']), /cannot be combined with --json/);
});

test('--split 500M is asked about, being neither minutes nor megabytes for sure', () => {
	assert.throws(() => parseSplit('500M', { bytesPerSecond: 1024 ** 2 }), (error) => /minutes or megabytes/.test(error.message) && error.hint.includes('500MB'));
	assert.equal(parseSplit('500MB', { bytesPerSecond: 1024 ** 2 }), 500);
	assert.equal(parseSplit('4G', { bytesPerSecond: 1024 ** 3 }), 4);
	assert.equal(parseSplit('500m'), 30_000);
	assert.equal(parseSplit('1H30M'), 5400);
});

test('a batch file in UTF-16, as PowerShell writes it, is read', async () => {
	await withFolder((dir) => {
		const path = join(dir, 'list.txt');
		const text = Buffer.from('\ufeffone\r\ntwo\r\n', 'utf16le');
		for (const bytes of [text, Buffer.from(text).swap16(), Buffer.from('\ufeffone\r\ntwo\r\n')]) {
			writeFileSync(path, bytes);
			assert.deepEqual(readBatchList(path).map((entry) => entry.target), ['one', 'two']);
			assert.deepEqual(readBatchList('-', { readStdin: () => bytes }).map((entry) => entry.target), ['one', 'two']);
		}
	});
});

test('a place that cannot be written to is explained', async () => {
	await withFolder(async (dir) => {
		writeFileSync(join(dir, 'file'), '');
		await assert.rejects(acquireLock(join(dir, 'file', 'x.mp4')), { name: 'UserFacingError' });
		await assert.rejects(acquireLock(join(dir, `${'x'.repeat(300)}.mp4`)), { name: 'UserFacingError' });
	});
});

test('a title in wide characters is cut to the columns there are', () => {
	assert.equal(fit('日本語'.repeat(30)), `${'日本語'.repeat(12)}日…`);
	assert.equal(fit('🔥'.repeat(38)), '🔥'.repeat(38));
	assert.equal(fit('🔥'.repeat(39)), `${'🔥'.repeat(37)}…`);
	assert.equal(fit('e\u0301'.repeat(76)), 'e\u0301'.repeat(76));
});

test('an id is added to the file name only, in a Windows path as well', () => {
	const folder = `C:\\videos\\${'f'.repeat(200)}\\`;
	assert.equal(idName(`${folder}clip.mp4`, '42', { platform: 'win32' }), `${folder}clip [42].mp4`);
});

test('output nobody reads any more does not end the run', { timeout: 20_000 }, async () => {
	const child = spawn(process.execPath, ['bin/any-dl.js', '--help'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
	child.stdout.destroy();
	let said = '';
	child.stderr.on('data', (data) => (said += data));
	const code = await new Promise((resolve) => child.on('close', resolve));
	assert.equal(said, '');
	assert.equal(code, 0);
});
