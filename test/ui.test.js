import assert from 'node:assert/strict';
import test from 'node:test';

import { formatLiveProgress, formatProgress, formatRate, makeSizeProjector } from '../src/ui.js';

test('formatRate renders bytes per second', () => {
	assert.equal(formatRate(38_200_000), '36.4 MB/s');
	assert.equal(formatRate(0), '');
	assert.equal(formatRate(NaN), '');
});

test('formatRate stays in bytes below one byte per second', () => {
	// The logarithm goes negative there; it used to pick units[-1].
	assert.equal(formatRate(0.72), '1 B/s');
	assert.equal(formatRate(0.2), '0 B/s');
});

test('formatProgress shows position, size and rate on two lines', () => {
	const lines = formatProgress({
		ratio: 0.163,
		seconds: 4767,
		totalSeconds: 29265,
		bytes: 4.5 * 1024 ** 3,
		totalBytes: 27.6 * 1024 ** 3,
		rate: 40_000_000,
		speed: 93.7,
		width: 100,
	});

	assert.equal(lines.length, 2);
	assert.match(lines[0], /16\.3%/);
	assert.match(lines[0], /ETA/);
	assert.match(lines[1], /01:19:27 \/ 08:07:45/);
	assert.match(lines[1], /4\.5 GB \/ ~27\.6 GB/);
	assert.match(lines[1], /MB\/s/);

	// The realtime multiple is deliberately absent: it is jargon to anyone who
	// does not already know what it measures, and the transfer rate above
	// already answers "how fast is this going".
	assert.ok(!lines.join(' ').includes('realtime'));
	assert.ok(!lines.join(' ').includes('93.7'));
});

test('formatProgress falls back to one line on a narrow terminal', () => {
	const lines = formatProgress({
		ratio: 0.5,
		seconds: 60,
		totalSeconds: 120,
		bytes: 1000,
		totalBytes: 2000,
		rate: 500,
		speed: 10,
		width: 50,
	});
	assert.equal(lines.length, 1);
});

test('formatProgress copes with an unknown total', () => {
	const lines = formatProgress({
		ratio: null,
		seconds: 30,
		totalSeconds: null,
		bytes: 1024,
		totalBytes: null,
		rate: 0,
		speed: 0,
		width: 100,
	});
	assert.ok(lines.every((line) => !line.includes('NaN')));
	assert.ok(!lines.join(' ').includes('/ ~'));
});

test('formatLiveProgress shows what has been recorded, with no bar or ETA to show', () => {
	const [line] = formatLiveProgress({ seconds: 75, bytes: 5_000_000, rate: 200_000, width: 120 });
	assert.match(line, /REC\s+00:01:15\s+4\.8 MB\s+195\.3 KB\/s$/);
	assert.ok(!line.includes('%'));
	assert.ok(!line.includes('ETA'));
});

test('formatLiveProgress mentions adverts and gaps only once there are any, and drops them first when narrow', () => {
	const wide = formatLiveProgress({ seconds: 75, bytes: 5e6, rate: 2e5, advertSeconds: 30, missedSeconds: 4, width: 120 })[0];
	assert.match(wide, /adverts left out 00:00:30/);
	assert.match(wide, /missed 00:00:04/);
	const narrow = formatLiveProgress({ seconds: 75, bytes: 5e6, rate: 2e5, advertSeconds: 30, missedSeconds: 4, width: 40 })[0];
	assert.ok(!narrow.includes('missed'));
	assert.match(narrow, /00:01:15/);
});

test('the projected size waits for the output to grow past its header before extrapolating', () => {
	const estimate = 11_921_794;
	const project = makeSizeProjector(estimate);
	// Combining, as ffmpeg reports it: the position moves while the size is still
	// the 48-byte header the muxer wrote first. 48 / 0.063 is "~763 B".
	assert.equal(project({ bytes: 48, ratio: 0.063 }), estimate);
	assert.equal(project({ bytes: 48, ratio: 0.1 }), estimate);
	// The first real flush: from here the written size is the better guide.
	assert.equal(project({ bytes: 2_000_000, ratio: 0.2 }), 10_000_000);
});

test('the projected size still ignores the first 2%, and has no zero to grow from', () => {
	const project = makeSizeProjector(5_000);
	assert.equal(project({ bytes: 0, ratio: 0.5 }), 5_000, 'nothing written yet');
	assert.equal(project({ bytes: 100, ratio: 0.01 }), 5_000);
	assert.equal(project({ bytes: 200, ratio: 0.015 }), 5_000, 'grown, but too early to tell');
	assert.equal(project({ bytes: 1_000, ratio: 0.1 }), 10_000);
	assert.equal(makeSizeProjector(null)({ bytes: 48, ratio: 0.5 }), null, 'no estimate either: none shown');
});
