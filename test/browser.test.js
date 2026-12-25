import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { chromeProfileDir, windowsCandidates } from '../src/browser.js';

test('Windows browsers are looked for under the folders the environment names', () => {
	const paths = windowsCandidates({
		ProgramFiles: 'D:\\Apps',
		'ProgramFiles(x86)': 'D:\\Apps32',
		LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
	});
	assert.equal(paths[0], 'D:\\Apps\\Google\\Chrome\\Application\\chrome.exe');
	assert.ok(paths.includes('D:\\Apps32\\Google\\Chrome\\Application\\chrome.exe'));
	// Chrome installed without admin rights, the installer's default then.
	assert.ok(paths.includes('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
	assert.ok(paths.includes('D:\\Apps32\\Microsoft\\Edge\\Application\\msedge.exe'));
	assert.ok(paths.includes('D:\\Apps\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'));
});

test('Chrome is preferred to every other Windows browser', () => {
	const paths = windowsCandidates({});
	const lastChrome = Math.max(...paths.map((path, i) => (path.endsWith('chrome.exe') && path.includes('Google') ? i : -1)));
	const firstOther = paths.findIndex((path) => !path.includes('Google'));
	assert.ok(lastChrome < firstOther);
});

test('without the environment the usual C: folders are still tried, each once', () => {
	const paths = windowsCandidates({ ProgramW6432: 'C:\\Program Files' });
	assert.equal(paths[0], 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
	assert.ok(paths.includes('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'));
	assert.equal(new Set(paths).size, paths.length);
});

const NO_UIDS = process.platform === 'win32' && 'Windows has no uids, and a temp dir per user';

function withBase(fn) {
	const base = mkdtempSync(join(tmpdir(), 'any-dl-profile-test-'));
	try {
		return fn(base);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

test('the Chrome profile is made private to this user', { skip: NO_UIDS }, () => {
	withBase((base) => {
		const dir = chromeProfileDir({ base, uid: process.getuid() });
		assert.equal(dir, join(base, 'any-dl-chrome-profile'));
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		// Found again on the next run, not replaced.
		assert.equal(chromeProfileDir({ base, uid: process.getuid() }), dir);
	});
});

test('a profile left open to others by an older version is closed again', { skip: NO_UIDS }, () => {
	withBase((base) => {
		const dir = join(base, 'any-dl-chrome-profile');
		mkdirSync(dir);
		chmodSync(dir, 0o777);
		assert.equal(chromeProfileDir({ base, uid: process.getuid() }), dir);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
	});
});

test('a profile path planted by someone else is not used', { skip: NO_UIDS }, () => {
	withBase((base) => {
		// A link to somewhere else, made before the first run.
		const target = join(base, 'elsewhere');
		mkdirSync(target);
		symlinkSync(target, join(base, 'any-dl-chrome-profile'));
		const instead = chromeProfileDir({ base, uid: process.getuid() });
		assert.notEqual(instead, join(base, 'any-dl-chrome-profile'));
		assert.ok(instead.startsWith(join(base, 'any-dl-chrome-')));
		assert.equal(statSync(instead).mode & 0o777, 0o700);
	});
	withBase((base) => {
		// A real folder, but another account's.
		mkdirSync(join(base, 'any-dl-chrome-profile'), { mode: 0o700 });
		const instead = chromeProfileDir({ base, uid: process.getuid() + 1 });
		assert.notEqual(instead, join(base, 'any-dl-chrome-profile'));
	});
});
