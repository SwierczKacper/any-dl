import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
	alreadySaved,
	parseBatchList,
	parseSince,
	readBatchList,
	selectChannelItems,
	savedInParts,
	summarizeBatch,
	unfinishedInParts,
} from '../src/batch.js';
import { run } from '../src/cli.js';

test('parseBatchList keeps one link per line, with its line number', () => {
	const text = [
		'# streams to keep',
		'https://www.twitch.tv/videos/1',
		'',
		'   https://www.twitch.tv/videos/2   ',
		'#https://www.twitch.tv/videos/3',
		'  # indented comment',
		'https://kick.com/x/videos/019fdd44-f600-7184-bf35-ff795a9b372c',
	].join('\n');

	assert.deepEqual(parseBatchList(text), [
		{ line: 2, target: 'https://www.twitch.tv/videos/1' },
		{ line: 4, target: 'https://www.twitch.tv/videos/2' },
		{ line: 7, target: 'https://kick.com/x/videos/019fdd44-f600-7184-bf35-ff795a9b372c' },
	]);
});

test('parseBatchList copes with Windows line endings and a byte order mark', () => {
	assert.deepEqual(parseBatchList('\uFEFFa\r\n\r\nb\r\n'), [
		{ line: 1, target: 'a' },
		{ line: 3, target: 'b' },
	]);
});

test('parseBatchList leaves a "#" inside a link alone', () => {
	assert.deepEqual(parseBatchList('https://example.com/v#t=10'), [{ line: 1, target: 'https://example.com/v#t=10' }]);
});

test('readBatchList reads stdin for "-"', () => {
	const entries = readBatchList('-', { readStdin: () => 'one\n#two\nthree\n' });
	assert.deepEqual(entries.map((entry) => entry.target), ['one', 'three']);
});

test('readBatchList refuses a missing file and a list with no links', () => {
	assert.throws(() => readBatchList(join(tmpdir(), 'any-dl-no-such-batch-file.txt')), /no such file/);
	assert.throws(() => readBatchList('-', { readStdin: () => '# nothing\n\n' }), /has no links/);
});

test('parseSince takes a local calendar date and rejects anything else', () => {
	const date = parseSince('2026-12-01');
	assert.equal(date.getFullYear(), 2026);
	assert.equal(date.getMonth(), 11);
	assert.equal(date.getDate(), 1);
	assert.equal(date.getHours(), 0);

	for (const bad of ['2026-13-01', '2026-02-30', '01.12.2026', 'yesterday', '']) {
		assert.throws(() => parseSince(bad), /--since is not a valid date/, bad);
	}
});

const vod = (id, startTime) => ({ id, startTime, title: id, channel: 'c' });

test('selectChannelItems puts the oldest first, whatever order the site sent', () => {
	const items = [vod('c', '2026-12-03T10:00:00Z'), vod('a', '2026-12-01T10:00:00Z'), vod('b', '2026-12-02 10:00:00')];
	assert.deepEqual(selectChannelItems(items).map((item) => item.id), ['a', 'b', 'c']);
});

test('selectChannelItems with --limit keeps the newest n, still oldest first', () => {
	const items = [vod('d', '2026-12-04T00:00:00Z'), vod('c', '2026-12-03T00:00:00Z'), vod('b', '2026-12-02T00:00:00Z'), vod('a', '2026-12-01T00:00:00Z')];
	assert.deepEqual(selectChannelItems(items, { limit: 2 }).map((item) => item.id), ['c', 'd']);
});

test('selectChannelItems with --since drops older VODs and ones with no date', () => {
	const items = [vod('new', '2026-12-05T12:00:00Z'), vod('old', '2026-11-20T12:00:00Z'), vod('undated', null)];
	assert.deepEqual(selectChannelItems(items, { since: new Date('2026-12-01T00:00:00Z') }).map((item) => item.id), ['new']);
});

test('selectChannelItems keeps undated VODs without --since, before the dated ones', () => {
	const items = [vod('b', '2026-12-02T00:00:00Z'), vod('undated', null), vod('a', '2026-12-01T00:00:00Z')];
	assert.deepEqual(selectChannelItems(items).map((item) => item.id), ['undated', 'a', 'b']);
});

test('selectChannelItems does not change the list it was given', () => {
	const items = [vod('b', '2026-12-02T00:00:00Z'), vod('a', '2026-12-01T00:00:00Z')];
	selectChannelItems(items, { limit: 1 });
	assert.deepEqual(items.map((item) => item.id), ['b', 'a']);
});

test('alreadySaved: the finished file counts, a .part file does not', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-batch-'));
	try {
		const done = join(dir, 'done.mp4');
		const partial = join(dir, 'partial.mp4');
		writeFileSync(done, 'x');
		writeFileSync(`${partial}.part`, 'x');
		assert.equal(alreadySaved(done), true);
		assert.equal(alreadySaved(partial), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const WANTED = { provider: 'twitch', id: '1', from: 0, to: 120, openEnd: true };

test('savedInParts goes by the register, not by the parts on disk', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-batch-'));
	try {
		const finished = join(dir, 'finished.mp4');
		const halfway = join(dir, 'halfway.mp4');
		const whole = (to) => ({ version: 1, complete: true, parts: [{ index: 1, from: 0, to, done: true }] });
		writeFileSync(join(dir, 'finished.parts.json'), JSON.stringify({ signature: 'twitch:1:720p:0:120', ...whole(120) }));
		writeFileSync(join(dir, 'halfway.parts.json'), JSON.stringify({ signature: 'twitch:1:720p:0:120', parts: [{ done: true }, { done: false }] }));
		assert.equal(savedInParts(finished, WANTED), finished);
		assert.equal(savedInParts(finished, { ...WANTED, to: 240 }), null);
		assert.equal(savedInParts(halfway, WANTED), null);
		assert.equal(unfinishedInParts(halfway, WANTED), true);
		assert.equal(unfinishedInParts(finished, WANTED), false);
		// Without --split a register is not a file anyone asked for.
		assert.equal(alreadySaved(finished), false);
		// A register cut short mid-write proves nothing: the item is resumed, not skipped.
		const torn = join(dir, 'torn.mp4');
		writeFileSync(join(dir, 'torn.parts.json'), '{"complete": tr');
		assert.equal(savedInParts(torn, WANTED), null);
		// Another plan had the plain name: the finished one is under a number.
		writeFileSync(join(dir, 'halfway (2).parts.json'), JSON.stringify({ signature: 'twitch:1:720p:0:119', ...whole(119) }));
		assert.equal(savedInParts(halfway, WANTED), join(dir, 'halfway (2).mp4'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('summarizeBatch counts each outcome and exits 0 when nothing failed', () => {
	const summary = summarizeBatch([
		{ label: 'a', status: 'saved' },
		{ label: 'b', status: 'skipped' },
	]);
	assert.equal(summary.exitCode, 0);
	assert.deepEqual(summary.lines, ['Done: 1 saved, 1 already present, 0 failed (of 2).']);
});

test('summarizeBatch exits 1 and names every failure with its reason', () => {
	const summary = summarizeBatch([
		{ label: 'line 1: x', status: 'saved' },
		{ label: 'line 2: y', status: 'failed', reason: 'not found' },
		{ label: 'line 3: z', status: 'failed', reason: 'gone' },
	]);
	assert.equal(summary.exitCode, 1);
	assert.equal(summary.failed, 2);
	assert.deepEqual(summary.lines.slice(1), ['  failed: line 2: y — not found', '  failed: line 3: z — gone']);
});

test('summarizeBatch after Ctrl+C exits 130 and counts what was never started', () => {
	const summary = summarizeBatch(
		[
			{ label: 'a', status: 'failed', reason: 'x' },
			{ label: 'b', status: 'stopped' },
		],
		{ total: 5, interrupted: true }
	);
	assert.equal(summary.exitCode, 130);
	assert.equal(summary.notReached, 3);
	assert.equal(summary.lines[0], 'Stopped: 0 saved, 0 already present, 1 failed, 1 stopped, 3 not started (of 5).');
});

/**
 * The whole loop, offline: links that fail before any request is made. A bad
 * line must not stop the ones after it, and the exit code must say something
 * failed.
 */
test('a batch carries on past failed items and exits 1', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-batch-'));
	const file = join(dir, 'links.txt');
	writeFileSync(file, '# two bad links\nhttps://example.com/not-a-site\n\nnot-a-link\n');

	const writes = [];
	const original = process.stderr.write;
	process.stderr.write = (chunk) => {
		writes.push(String(chunk));
		return true;
	};
	let code;
	try {
		code = await run(['--batch', file, '-d', dir, '--progress', 'none']);
	} finally {
		process.stderr.write = original;
		rmSync(dir, { recursive: true, force: true });
	}

	const text = writes.join('');
	assert.equal(code, 1);
	assert.match(text, /\[1\/2\]/);
	assert.match(text, /\[2\/2\]/);
	assert.match(text, /0 saved, 0 already present, 2 failed \(of 2\)/);
	assert.match(text, /failed: line 2: https:\/\/example\.com\/not-a-site — Nothing here can download from example\.com/);
	assert.match(text, /failed: line 4: not-a-link/);
});

test('a batch with --progress json writes one item line per link on stdout', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-batch-'));
	const file = join(dir, 'links.txt');
	writeFileSync(file, 'https://example.com/a\n');

	const out = [];
	const originalOut = process.stdout.write;
	const originalErr = process.stderr.write;
	// Only what the run prints: the test runner reports over stdout as well.
	process.stdout.write = function capture(chunk, ...rest) {
		if (typeof chunk === 'string' && chunk.startsWith('{')) return out.push(chunk) > 0;
		return originalOut.call(this, chunk, ...rest);
	};
	process.stderr.write = () => true;
	try {
		await run(['--batch', file, '-d', dir, '--progress', 'json']);
	} finally {
		process.stdout.write = originalOut;
		process.stderr.write = originalErr;
		rmSync(dir, { recursive: true, force: true });
	}

	const lines = out.join('').trim().split('\n').map((line) => JSON.parse(line));
	assert.equal(lines.length, 1);
	assert.equal(lines[0].event, 'item');
	assert.equal(lines[0].item, 1);
	assert.equal(lines[0].total, 1);
	assert.equal(lines[0].status, 'failed');
	assert.match(lines[0].reason, /example\.com/);
});

test('savedInParts recognises a re-planned register once it is complete', async () => {
	const { replanRemaining, planParts, saveRegistry } = await import('../src/parts.js');
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-batch-'));
	try {
		const path = join(dir, 'stream.mp4');
		const parts = planParts({ from: 0, to: 120, splitSeconds: 30 }).map((part, i) => ({ ...part, done: i < 2 }));
		const replanned = replanRemaining({ version: 1, signature: 'twitch:1:720p:0:120', parts }, { splitSeconds: 20 }).registry;

		await saveRegistry(join(dir, 'stream.parts.json'), replanned);
		assert.equal(savedInParts(path, WANTED), null, 'parts still to come');

		// What downloadInParts writes after the last part.
		for (const part of replanned.parts) part.done = true;
		await saveRegistry(join(dir, 'stream.parts.json'), { ...replanned, complete: true });
		assert.equal(savedInParts(path, WANTED), path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
