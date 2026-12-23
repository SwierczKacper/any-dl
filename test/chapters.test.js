import assert from 'node:assert/strict';
import test from 'node:test';

import { buildFfmetadata, chaptersInRange, escapeFfmetadata } from '../src/chapters.js';
import { planParts } from '../src/parts.js';

// Shaped like a real Twitch VOD: two games either side of a short break.
const CHAPTERS = [
	{ title: 'Fortnite', startSec: 0, durationSec: 6532 },
	{ title: 'Just Chatting', startSec: 6532, durationSec: 120 },
	{ title: 'World of Warcraft', startSec: 6652, durationSec: 3348 },
];

test('chaptersInRange keeps every chapter when there is no range', () => {
	assert.deepEqual(chaptersInRange(CHAPTERS), CHAPTERS);
	assert.deepEqual(chaptersInRange(CHAPTERS, { from: null, to: null }), CHAPTERS);
});

test('chaptersInRange moves the chapters so the range starts at zero', () => {
	assert.deepEqual(chaptersInRange(CHAPTERS, { from: 6000, to: 7000 }), [
		{ title: 'Fortnite', startSec: 0, durationSec: 532 },
		{ title: 'Just Chatting', startSec: 532, durationSec: 120 },
		{ title: 'World of Warcraft', startSec: 652, durationSec: 348 },
	]);
});

test('chaptersInRange drops the chapters entirely outside the range', () => {
	assert.deepEqual(chaptersInRange(CHAPTERS, { from: 7000, to: 8000 }), [
		{ title: 'World of Warcraft', startSec: 0, durationSec: 1000 },
	]);
	assert.deepEqual(chaptersInRange(CHAPTERS, { to: 600 }), [{ title: 'Fortnite', startSec: 0, durationSec: 600 }]);
});

test('chaptersInRange runs the last chapter to its own end when the range is open', () => {
	assert.deepEqual(chaptersInRange(CHAPTERS, { from: 9000 }), [
		{ title: 'World of Warcraft', startSec: 0, durationSec: 1000 },
	]);
});

test('chaptersInRange drops a sliver left by a boundary just inside the range', () => {
	// The range ends half a second into Just Chatting: not a chapter anyone can use.
	assert.deepEqual(chaptersInRange(CHAPTERS, { from: 6000, to: 6532.5 }), [
		{ title: 'Fortnite', startSec: 0, durationSec: 532 },
	]);
});

test('chaptersInRange copes with no chapters at all', () => {
	assert.deepEqual(chaptersInRange(undefined, { from: 10, to: 20 }), []);
	assert.deepEqual(chaptersInRange([], {}), []);
});

test('chaptersInRange gives every --split part the chapters inside it, from zero', () => {
	const parts = planParts({ from: 0, to: 10000, splitSeconds: 5000 });
	const [first, second] = parts.map((part) => chaptersInRange(CHAPTERS, { from: part.from, to: part.to }));

	assert.deepEqual(first, [{ title: 'Fortnite', startSec: 0, durationSec: 5000 }]);
	assert.deepEqual(second, [
		{ title: 'Fortnite', startSec: 0, durationSec: 1532 },
		{ title: 'Just Chatting', startSec: 1532, durationSec: 120 },
		{ title: 'World of Warcraft', startSec: 1652, durationSec: 3348 },
	]);
});

test('escapeFfmetadata escapes the characters the format reserves', () => {
	assert.equal(escapeFfmetadata('a=b;c#d\\e'), 'a\\=b\\;c\\#d\\\\e');
	assert.equal(escapeFfmetadata('two\nlines'), 'two\\\nlines');
	assert.equal(escapeFfmetadata('windows\r\nline'), 'windows\\\nline');
	assert.equal(escapeFfmetadata('Grand Theft Auto V'), 'Grand Theft Auto V');
});

test('buildFfmetadata writes one chapter block per chapter, in milliseconds', () => {
	const text = buildFfmetadata([
		{ title: 'Fortnite', startSec: 0, durationSec: 532 },
		{ title: 'Just Chatting', startSec: 532.25, durationSec: 120 },
	]);

	assert.equal(
		text,
		[
			';FFMETADATA1',
			'[CHAPTER]',
			'TIMEBASE=1/1000',
			'START=0',
			'END=532000',
			'title=Fortnite',
			'[CHAPTER]',
			'TIMEBASE=1/1000',
			'START=532250',
			'END=652250',
			'title=Just Chatting',
			'',
		].join('\n')
	);
});

test('buildFfmetadata escapes the titles', () => {
	assert.match(buildFfmetadata([{ title: 'Q&A; #1 = fun', startSec: 0, durationSec: 10 }]), /^title=Q&A\\; \\#1 \\= fun$/m);
});

test('buildFfmetadata is just the header when there are no chapters', () => {
	assert.equal(buildFfmetadata([]), ';FFMETADATA1\n');
});
