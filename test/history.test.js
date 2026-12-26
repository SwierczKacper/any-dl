import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
	HISTORY_LIMIT,
	addToHistory,
	historyDisabled,
	historyPath,
	parseHistory,
	readHistory,
	rememberChannel,
	writeAtomically,
} from '../src/history.js';
import { downloadMedia } from '../src/cli.js';

function withStateDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-history-'));
	try {
		return fn(dir, { XDG_STATE_HOME: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const LINUX = { platform: 'linux', home: '/home/u' };

test('the file lives in the platform state directory', () => {
	assert.equal(historyPath({ env: {}, ...LINUX }), join('/home/u', '.local', 'state', 'any-dl', 'channels'));
	assert.equal(historyPath({ env: { XDG_STATE_HOME: '/st' }, ...LINUX }), join('/st', 'any-dl', 'channels'));
	// The XDG spec says to ignore a relative value.
	assert.equal(historyPath({ env: { XDG_STATE_HOME: 'st' }, ...LINUX }), join('/home/u', '.local', 'state', 'any-dl', 'channels'));
	assert.equal(
		historyPath({ env: { XDG_STATE_HOME: '/st' }, platform: 'darwin', home: '/Users/u' }),
		join('/Users/u', 'Library', 'Application Support', 'any-dl', 'channels')
	);
	assert.equal(
		historyPath({ env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32', home: 'C:\\U' }),
		join('C:\\L', 'any-dl', 'channels')
	);
	assert.equal(historyPath({ env: {}, platform: 'win32', home: 'C:\\U' }), join('C:\\U', 'AppData', 'Local', 'any-dl', 'channels'));
});

test('ANY_DL_NO_HISTORY turns it off, and so does running under node --test', () => {
	assert.equal(historyDisabled({}), false);
	assert.equal(historyDisabled({ ANY_DL_NO_HISTORY: '1' }), true);
	assert.equal(historyDisabled({ ANY_DL_NO_HISTORY: 'yes' }), true);
	assert.equal(historyDisabled({ ANY_DL_NO_HISTORY: '0' }), false);
	assert.equal(historyDisabled({ ANY_DL_NO_HISTORY: '' }), false);
	assert.equal(historyDisabled({ NODE_TEST_CONTEXT: 'child' }), true);
	// The guarantee the rest of the suite leans on: nothing it runs writes to
	// the real file of whoever runs it.
	assert.equal(historyDisabled(), true);
	assert.equal(rememberChannel('kick', 'somechannel'), false);
});

test('malformed lines are dropped when reading', () => {
	assert.deepEqual(parseHistory('kick one\r\ntwitch two\n\nkick\nkick a b\nKick upper\nkick sp ace x\nkick bad/slash\n'), [
		{ site: 'kick', channel: 'one' },
		{ site: 'twitch', channel: 'two' },
	]);
	assert.deepEqual(readHistory(join(tmpdir(), 'any-dl-no-such-file')), []);
});

test('adding moves a channel to the end and keeps only the newest', () => {
	const entries = [
		{ site: 'kick', channel: 'a' },
		{ site: 'twitch', channel: 'a' },
		{ site: 'kick', channel: 'b' },
	];
	assert.deepEqual(addToHistory(entries, 'kick', 'a'), [
		{ site: 'twitch', channel: 'a' },
		{ site: 'kick', channel: 'b' },
		{ site: 'kick', channel: 'a' },
	]);
	assert.deepEqual(addToHistory(entries, 'kick', 'c', 2), [
		{ site: 'kick', channel: 'b' },
		{ site: 'kick', channel: 'c' },
	]);
});

test('rememberChannel writes "<site> <channel>" lines, deduplicated', () => {
	withStateDir((dir, env) => {
		const file = join(dir, 'any-dl', 'channels');
		assert.equal(rememberChannel('kick', 'One', { env, ...LINUX }), true);
		assert.equal(rememberChannel('twitch', 'two', { env, ...LINUX }), true);
		// The same channel twice in a row, as --all records it, is not a write.
		assert.equal(rememberChannel('twitch', 'two', { env, ...LINUX }), false);
		assert.equal(rememberChannel('kick', 'one', { env, ...LINUX }), true);
		assert.equal(readFileSync(file, 'utf8'), 'twitch two\nkick one\n');
		// Nothing but the temporary file's rename target is left behind.
		assert.deepEqual(readdirSync(join(dir, 'any-dl')), ['channels']);
	});
});

test('rememberChannel keeps the newest entries only', () => {
	withStateDir((dir, env) => {
		const file = join(dir, 'any-dl', 'channels');
		rememberChannel('kick', 'first', { env, ...LINUX });
		const lines = Array.from({ length: HISTORY_LIMIT }, (_, index) => `kick c${index}\n`).join('');
		writeFileSync(file, `kick first\n${lines}`);
		rememberChannel('twitch', 'newest', { env, ...LINUX });
		const entries = readHistory(file);
		assert.equal(entries.length, HISTORY_LIMIT);
		assert.deepEqual(entries[0], { site: 'kick', channel: 'c1' });
		assert.deepEqual(entries.at(-1), { site: 'twitch', channel: 'newest' });
	});
});

test('rememberChannel stores nothing when turned off or given no real channel', () => {
	withStateDir((dir, env) => {
		const off = { ...env, ANY_DL_NO_HISTORY: '1' };
		assert.equal(rememberChannel('kick', 'one', { env: off, ...LINUX }), false);
		// A provider's fallback when a response names no channel.
		assert.equal(rememberChannel('kick', 'kick', { env, ...LINUX }), false);
		assert.equal(rememberChannel('kick', undefined, { env, ...LINUX }), false);
		assert.equal(rememberChannel('kick', 'two words', { env, ...LINUX }), false);
		assert.equal(rememberChannel('kick', 'a\nkick b', { env, ...LINUX }), false);
		assert.deepEqual(readdirSync(dir), []);
	});
});

test('rememberChannel never throws when the file cannot be written', () => {
	withStateDir((dir) => {
		// The state "directory" is a file, so nothing can be created under it.
		const blocker = join(dir, 'blocker');
		writeFileSync(blocker, '');
		assert.equal(rememberChannel('kick', 'one', { env: { XDG_STATE_HOME: blocker }, ...LINUX }), false);
	});
});

test('an atomic write leaves the old file whole when the rename fails', () => {
	withStateDir((dir) => {
		const file = join(dir, 'channels');
		writeFileSync(file, 'kick old\n');
		const written = [];
		const fs = {
			writeFileSync: (path, text) => {
				written.push(path);
				writeFileSync(path, text);
			},
			renameSync: () => {
				throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
			},
			rmSync,
		};
		assert.throws(() => writeAtomically(file, 'kick new\n', fs), /no space/);
		assert.equal(readFileSync(file, 'utf8'), 'kick old\n');
		assert.notEqual(written[0], file);
		assert.deepEqual(readdirSync(dir), ['channels']);

		writeAtomically(file, 'kick new\n');
		assert.equal(readFileSync(file, 'utf8'), 'kick new\n');
		assert.deepEqual(readdirSync(dir), ['channels']);
	});
});

/**
 * The wiring: a download records its channel before anything else, so even an
 * item a batch skips is remembered. Run with the test-runner guard lifted and
 * every place the file could live pointed at a temporary directory.
 */
test('downloadMedia records the channel it was handed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-history-'));
	const saved = {};
	for (const name of ['NODE_TEST_CONTEXT', 'XDG_STATE_HOME', 'LOCALAPPDATA', 'HOME', 'ANY_DL_NO_HISTORY']) {
		saved[name] = process.env[name];
	}
	const original = process.stderr.write;
	process.stderr.write = () => true;
	try {
		delete process.env.NODE_TEST_CONTEXT;
		delete process.env.ANY_DL_NO_HISTORY;
		process.env.XDG_STATE_HOME = dir;
		process.env.LOCALAPPDATA = dir;
		process.env.HOME = dir;
		const provider = {
			key: 'kick',
			label: 'Kick',
			webUrl: () => 'https://example.invalid/',
			resolvePlayable: async () => {
				throw new Error('looked up');
			},
		};
		const media = { kind: 'video', id: 'x', channel: 'SomeChannel', title: 't', startTime: '2026-12-01T00:00:00Z' };
		await assert.rejects(downloadMedia(media, provider, { dir, progress: 'none' }, { from: null, to: null }), /looked up/);
		assert.deepEqual(readHistory(historyPath({ home: dir })), [{ site: 'kick', channel: 'somechannel' }]);

		// A site without channel listings has nothing to offer the name for.
		const listless = { ...provider, key: 'facebook', label: 'Facebook', channels: false };
		await assert.rejects(downloadMedia(media, listless, { dir, progress: 'none' }, { from: null, to: null }), /looked up/);
		assert.deepEqual(readHistory(historyPath({ home: dir })), [{ site: 'kick', channel: 'somechannel' }]);
	} finally {
		process.stderr.write = original;
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
