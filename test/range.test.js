import assert from 'node:assert/strict';
import test from 'node:test';

import { parseArgs } from '../src/args.js';
import { chapterRange, keepChapterParts, matchChapters } from '../src/chapters.js';
import {
	chapterSplitMode,
	isChapterRegistry,
	parseSplit,
	planChapterParts,
	planChapterSplit,
	planHeadline,
	registrySignature,
} from '../src/parts.js';
import { parseLength, timeRange } from '../src/range.js';
import { parseUnitDuration } from '../src/util.js';

// A stream that went back to the first game after a break, so one title
// appears twice — the case --chapter must refuse to guess about.
const CHAPTERS = [
	{ title: 'Just Chatting', startSec: 0, durationSec: 600 },
	{ title: 'Fortnite', startSec: 600, durationSec: 5932 },
	{ title: 'Exodus', startSec: 6532, durationSec: 3000 },
	{ title: 'Minecraft Dungeons', startSec: 9532, durationSec: 1200 },
	{ title: 'Minecraft', startSec: 10732, durationSec: 1800 },
	{ title: 'Just Chatting', startSec: 12532, durationSec: 900 },
];

test('parseUnitDuration reads the words --split has always taken', () => {
	assert.equal(parseUnitDuration('2h'), 7200);
	assert.equal(parseUnitDuration('90m'), 5400);
	assert.equal(parseUnitDuration('45min'), 2700);
	assert.equal(parseUnitDuration('1.5 hours'), 5400);
	assert.equal(parseUnitDuration('30S'), 30);
	assert.equal(parseUnitDuration('2.5s'), 2.5);
	assert.equal(parseUnitDuration('90'), null);
	assert.equal(parseUnitDuration('10GB'), null);
	assert.equal(parseUnitDuration(''), null);
	assert.equal(parseUnitDuration(null), null);
});

test('parseSplit still reads durations the same way', () => {
	assert.equal(parseSplit('2h'), 7200);
	assert.equal(parseSplit('2.5s'), 2);
	assert.throws(() => parseSplit('0.5s'), /at least one second/);
});

test('parseLength takes a timecode or a duration with a unit', () => {
	assert.equal(parseLength('90'), 90);
	assert.equal(parseLength('1:30'), 90);
	assert.equal(parseLength('00:01:30'), 90);
	assert.equal(parseLength('90s'), 90);
	assert.equal(parseLength('15m'), 900);
	assert.equal(parseLength('1.5h'), 5400);
	assert.throws(() => parseLength('soon'), /not a valid length: soon/);
	assert.throws(() => parseLength('10GB'), /not a valid length/);
	assert.throws(() => parseLength('0'), /longer than zero/);
	assert.throws(() => parseLength('0s'), /longer than zero/);
});

test('timeRange turns --length into an end counted from --from', () => {
	assert.deepEqual(timeRange({ from: '01:00:00', length: '90s' }), { from: 3600, to: 3690 });
	assert.deepEqual(timeRange({ from: '6532', length: '60' }), { from: 6532, to: 6592 });
	// Without --from it counts from the start of the video.
	assert.deepEqual(timeRange({ length: '2m' }), { from: null, to: 120 });
});

test('timeRange keeps --from and --to as they were', () => {
	assert.deepEqual(timeRange(), { from: null, to: null });
	assert.deepEqual(timeRange({ from: '10', to: '20' }), { from: 10, to: 20 });
	assert.deepEqual(timeRange({ from: '10' }), { from: 10, to: null });
	assert.throws(() => timeRange({ from: 'x' }), /--from is not a valid time: x/);
	assert.throws(() => timeRange({ to: 'x' }), /--to is not a valid time: x/);
	assert.throws(() => timeRange({ from: '20', to: '10' }), /later than --from/);
	assert.throws(() => timeRange({ to: '10', length: '5s' }), /use one of them/);
});

test('--length is parsed and kept apart from --to', () => {
	assert.equal(parseArgs(['x', '--length', '90s']).length, '90s');
	assert.equal(parseArgs(['x', '--from', '1:00', '--length=15m']).length, '15m');
	assert.equal(parseArgs(['x']).length, null);
	assert.throws(() => parseArgs(['x', '--to', '1:00', '--length', '1m']), /--length and --to both say where to stop/);
	assert.throws(() => parseArgs(['x', '--length']), /needs a value/);
});

test('--chapter is repeatable, and only with --split chapters', () => {
	assert.deepEqual(parseArgs(['x', '--chapter', 'exodus']).chapters, ['exodus']);
	assert.deepEqual(parseArgs(['x']).chapters, []);
	assert.deepEqual(
		parseArgs(['x', '--split', 'chapters', '--chapter', 'exodus', '--chapter=Just Chatting']).chapters,
		['exodus', 'Just Chatting']
	);
	assert.throws(() => parseArgs(['x', '--chapter', 'a', '--chapter', 'b']), /need --split chapters/);
	assert.throws(() => parseArgs(['x', '--split', '2h', '--chapter', 'a', '--chapter', 'b']), /need --split chapters/);
	assert.throws(() => parseArgs(['x', '--chapter', '  ']), /needs a name/);
	// One chapter can still be cut by time.
	assert.equal(parseArgs(['x', '--split', '1h', '--chapter', 'exodus']).split, '1h');
});

test('--chapter refuses the options whose range it replaces', () => {
	for (const extra of [['--from', '10'], ['--to', '10'], ['--length', '10s']]) {
		assert.throws(() => parseArgs(['x', '--chapter', 'exodus', ...extra]), new RegExp(`cannot be combined with ${extra[0]}`));
	}
});

test('--chapter and --length are refused with --live, and --chapter in bulk', () => {
	assert.throws(() => parseArgs(['twitch', 'x', '--live', '--length', '1m']), /--length cannot be combined with --live/);
	assert.throws(() => parseArgs(['twitch', 'x', '--live', '--chapter', 'a']), /--chapter cannot be combined with --live/);
	assert.throws(() => parseArgs(['twitch', 'x', '--all', '--chapter', 'a']), /--chapter cannot be combined with --all/);
	assert.throws(() => parseArgs(['--batch', 'list.txt', '--chapter', 'a']), /--chapter cannot be combined with --batch/);
	// --length in bulk cuts every item the same way, as --from and --to do.
	assert.equal(parseArgs(['twitch', 'x', '--all', '--length', '1m']).length, '1m');
});

test('matchChapters matches any part of a title, ignoring case', () => {
	assert.deepEqual(matchChapters(CHAPTERS, 'exo').map((c) => c.startSec), [6532]);
	assert.deepEqual(matchChapters(CHAPTERS, 'FORTNITE').map((c) => c.startSec), [600]);
	assert.deepEqual(matchChapters(CHAPTERS, 'dungeons').map((c) => c.startSec), [9532]);
	assert.deepEqual(matchChapters(CHAPTERS, 'nothing'), []);
	assert.deepEqual(matchChapters(CHAPTERS, '  '), []);
	assert.deepEqual(matchChapters(null, 'exodus'), []);
});

test('an exact title wins over titles that only contain the name', () => {
	assert.deepEqual(matchChapters(CHAPTERS, 'minecraft').map((c) => c.title), ['Minecraft']);
	assert.deepEqual(matchChapters(CHAPTERS, 'mine').map((c) => c.title), ['Minecraft Dungeons', 'Minecraft']);
	assert.deepEqual(matchChapters(CHAPTERS, 'just  chatting').length, 2);
});

test('chapterRange gives the matching chapter as a range of the whole VOD', () => {
	assert.deepEqual(chapterRange(CHAPTERS, 'exodus'), { from: 6532, to: 9532, title: 'Exodus' });
	assert.deepEqual(chapterRange(CHAPTERS, 'Minecraft'), { from: 10732, to: 12532, title: 'Minecraft' });
});

test('chapterRange covers what --split chapters would give that part', () => {
	// Markers with gaps: the first starts late, the second stops short of the
	// third, and the last stops short of the end of the video.
	const gappy = [
		{ title: 'Fortnite', startSec: 30, durationSec: 570 },
		{ title: 'Exodus', startSec: 700, durationSec: 200 },
		{ title: 'Lost Ark', startSec: 1000, durationSec: 100 },
	];
	assert.deepEqual(chapterRange(gappy, 'fortnite', 1500), { from: 0, to: 700, title: 'Fortnite' });
	assert.deepEqual(chapterRange(gappy, 'exodus', 1500), { from: 700, to: 1000, title: 'Exodus' });
	assert.deepEqual(chapterRange(gappy, 'lost', 1500), { from: 1000, to: 1500, title: 'Lost Ark' });
	// Without a known length the last chapter ends where its marker says.
	assert.deepEqual(chapterRange(gappy, 'lost'), { from: 1000, to: 1100, title: 'Lost Ark' });
	const parts = planChapterParts({ chapters: gappy, from: 0, to: 1500 });
	for (const name of ['fortnite', 'exodus', 'lost']) {
		const { from, to } = chapterRange(gappy, name, 1500);
		assert.ok(parts.some((part) => part.from === from && part.to === to), name);
	}
});

test('chapterRange lists the matches with their times instead of guessing', () => {
	assert.throws(
		() => chapterRange(CHAPTERS, 'chatting'),
		(err) => {
			assert.match(err.message, /"chatting" matches 2 chapters/);
			assert.match(err.message, /00:00:00 {2}Just Chatting/);
			assert.match(err.message, /03:28:52 {2}Just Chatting/);
			assert.match(err.hint, /--split chapters/);
			return true;
		}
	);
});

test('chapterRange says what the chapters are when none matches', () => {
	assert.throws(
		() => chapterRange(CHAPTERS, 'warzone'),
		(err) => {
			assert.match(err.message, /No chapter matches "warzone"/);
			assert.match(err.message, /01:48:52 {2}Exodus/);
			return true;
		}
	);
});

test('chapterRange explains a video without chapters', () => {
	for (const chapters of [[], null, undefined]) {
		assert.throws(
			() => chapterRange(chapters, 'exodus'),
			(err) => {
				assert.match(err.message, /no chapters/);
				assert.match(err.hint, /--from and --to/);
				return true;
			}
		);
	}
});

test('keepChapterParts keeps the named games and numbers them again', () => {
	const parts = planChapterParts({ chapters: CHAPTERS, from: 0, to: 13432 });
	assert.deepEqual(keepChapterParts(parts, ['exodus', 'chatting'], CHAPTERS), [
		{ index: 1, from: 0, to: 600, title: 'Just Chatting' },
		{ index: 2, from: 6532, to: 9532, title: 'Exodus' },
		{ index: 3, from: 12532, to: 13432, title: 'Just Chatting' },
	]);
	// A name given twice, or matching a part already kept, keeps it once.
	assert.equal(keepChapterParts(parts, ['exodus', 'EXODUS', 'exo'], CHAPTERS).length, 1);
	assert.throws(() => keepChapterParts(parts, ['exodus', 'warzone'], CHAPTERS), /No chapter matches "warzone"/);
});

test('planChapterSplit without names is the plan as before', () => {
	const range = { chapters: CHAPTERS, from: 0, to: 13432 };
	assert.deepEqual(planChapterSplit({ ...range, names: [] }), planChapterParts(range));
	assert.deepEqual(planChapterSplit(range), planChapterParts(range));
	assert.deepEqual(planChapterSplit({ ...range, names: ['fortnite'] }), [{ index: 1, from: 600, to: 6532, title: 'Fortnite' }]);
	assert.throws(() => planChapterSplit({ chapters: [], from: 0, to: 10, names: ['x'] }), /no chapters to split by/);
});

test('a chapter split keeps its old register key unless --chapter is given', () => {
	assert.equal(chapterSplitMode(), 'chapters');
	assert.equal(chapterSplitMode([]), 'chapters');
	assert.equal(chapterSplitMode(['Exodus', ' fortnite ']), 'chapters=exodus|fortnite');
	assert.equal(chapterSplitMode(['fortnite', 'exodus', 'Exodus']), 'chapters=exodus|fortnite');
	const signature = (mode) => registrySignature({ provider: 'twitch', id: '1', quality: '160p30', from: 0, to: 10, mode });
	assert.equal(signature(chapterSplitMode()), 'twitch:1:160p30:0:10:chapters');
	assert.notEqual(signature(chapterSplitMode(['exodus'])), signature(chapterSplitMode()));
});

test('a register that keeps only some games is still a chapter plan', () => {
	const registry = (mode) => ({
		signature: registrySignature({ provider: 'twitch', id: '1', quality: '160p30', from: 0, to: 10, mode }),
		parts: [{ index: 1, from: 0, to: 10, title: 'Exodus', done: false }],
	});
	assert.equal(isChapterRegistry(registry(chapterSplitMode())), true);
	assert.equal(isChapterRegistry(registry(chapterSplitMode(['Warhammer 40,000: Space Marine 2']))), true);
	assert.equal(isChapterRegistry(registry(null)), false);
	assert.match(planHeadline(registry(chapterSplitMode(['exodus']))), /one per chapter/);
});

test('times with units work everywhere a timecode does, also joined as Twitch writes them', () => {
	assert.deepEqual(timeRange({ from: '1h2m3s', to: '90m' }), { from: 3723, to: 5400 });
	assert.deepEqual(timeRange({ from: '10h', length: '1h30m' }), { from: 36000, to: 41400 });
	assert.equal(parseUnitDuration('0h5m0s'), 300);
	assert.equal(parseUnitDuration('2m1.5s'), 121.5);
	for (const wrong of ['1m2h', '1h2', 'h', '-5m', '1h 30m x']) assert.equal(parseUnitDuration(wrong), null, wrong);
});
