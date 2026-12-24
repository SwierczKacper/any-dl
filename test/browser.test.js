import assert from 'node:assert/strict';
import test from 'node:test';

import { windowsCandidates } from '../src/browser.js';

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
