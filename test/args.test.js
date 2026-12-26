import assert from 'node:assert/strict';
import test from 'node:test';

import { OPTIONS, parseArgs } from '../src/args.js';
import { UserFacingError } from '../src/util.js';

test('parseArgs defaults to the best quality and the current directory', () => {
	const options = parseArgs(['xmerghani']);
	assert.equal(options.target, 'xmerghani');
	assert.equal(options.quality, null);
	assert.equal(options.dir, null);
	assert.equal(options.channelDir, false);
	assert.equal(options.yes, false);
	assert.equal(options.progress, 'auto');
});

test('parseArgs accepts short and long option names', () => {
	assert.equal(parseArgs(['x', '-q', '720p60']).quality, '720p60');
	assert.equal(parseArgs(['x', '--quality', '720p60']).quality, '720p60');
});

test('parseArgs accepts --key=value', () => {
	assert.equal(parseArgs(['x', '--quality=1080p60']).quality, '1080p60');
	assert.equal(parseArgs(['x', '--output=clip.mp4']).output, 'clip.mp4');
});

test('parseArgs handles flags', () => {
	const options = parseArgs(['x', '--clips', '--yes', '--json', '--no-progress', '--faststart', '--channel-dir']);
	assert.equal(options.clips, true);
	assert.equal(options.yes, true);
	assert.equal(options.json, true);
	assert.equal(options.progress, 'none');
	assert.equal(options.faststart, true);
	assert.equal(options.channelDir, true);
});

test('parseArgs keeps the timecodes as given for later validation', () => {
	const options = parseArgs(['x', '--from', '01:00:00', '--to', '01:15:00']);
	assert.equal(options.from, '01:00:00');
	assert.equal(options.to, '01:15:00');
});

test('parseArgs validates --limit', () => {
	assert.equal(parseArgs(['x', '-n', '5']).limit, 5);
	assert.throws(() => parseArgs(['x', '-n', '0']), /positive integer/);
	assert.throws(() => parseArgs(['x', '-n', 'abc']), /positive integer/);
});

test('parseArgs rejects an unknown option', () => {
	assert.throws(() => parseArgs(['x', '--bogus']), /Unknown option/);
});

test('parseArgs rejects an option that is missing its value', () => {
	assert.throws(() => parseArgs(['x', '--quality']), /needs a value/);
});

test('parseArgs reads a second positional as the site', () => {
	const options = parseArgs(['kick', 'somechannel']);

	assert.equal(options.provider, 'kick');
	assert.equal(options.target, 'somechannel');
});

test('parseArgs rejects a third positional argument', () => {
	assert.throws(() => parseArgs(['kick', 'one', 'two']), /Unexpected extra argument/);
});

test('parseArgs reads --provider', () => {
	assert.equal(parseArgs(['--provider', 'kick', 'somechannel']).provider, 'kick');
	assert.equal(parseArgs(['--provider=kick', 'somechannel']).provider, 'kick');
	assert.equal(parseArgs(['somechannel']).provider, null);
});

test('parseArgs refuses two different sites', () => {
	assert.throws(() => parseArgs(['--provider', 'kick', 'twitch', 'somechannel']), /two different sites/i);
});

test('parseArgs accepts the site given twice the same way', () => {
	const options = parseArgs(['--provider', 'kick', 'kick', 'somechannel']);

	assert.equal(options.provider, 'kick');
	assert.equal(options.target, 'somechannel');
});

test('parseArgs allows no target at all', () => {
	assert.equal(parseArgs([]).target, null);
	assert.equal(parseArgs(['--help']).help, true);
	assert.equal(parseArgs(['-v']).version, true);
});

test('parseArgs defaults progress to auto', () => {
	assert.equal(parseArgs(['x']).progress, 'auto');
});

test('parseArgs accepts the progress modes', () => {
	assert.equal(parseArgs(['x', '--progress', 'json']).progress, 'json');
	assert.equal(parseArgs(['x', '--progress', 'none']).progress, 'none');
	assert.equal(parseArgs(['x', '--progress=json']).progress, 'json');
});

test('parseArgs keeps --no-progress working as an alias', () => {
	// It shipped in earlier versions, so it must not break.
	assert.equal(parseArgs(['x', '--no-progress']).progress, 'none');
});

test('parseArgs rejects an unknown progress mode', () => {
	assert.throws(() => parseArgs(['x', '--progress', 'bogus']), /--progress must be one of/);
});

test('parseArgs leaves --limit unset when not given', () => {
	assert.equal(parseArgs(['x']).limit, null);
});

test('parseArgs reads --batch, -a and a site named in front of it', () => {
	assert.equal(parseArgs(['--batch', 'links.txt']).batch, 'links.txt');
	assert.equal(parseArgs(['-a', '-']).batch, '-');
	const options = parseArgs(['twitch', '-a', 'ids.txt']);
	assert.equal(options.provider, 'twitch');
	assert.equal(options.target, null);
	assert.throws(() => parseArgs(['twitch', 'extra', '-a', 'ids.txt']), /Unexpected extra argument: extra/);
	assert.throws(() => parseArgs(['kick', '-a', 'ids.txt', '--provider', 'twitch']), /Two different sites/);
});

test('parseArgs reads --all with --since and --limit', () => {
	const options = parseArgs(['kick', 'somechannel', '--all', '--since', '2026-12-01', '-n', '3']);
	assert.equal(options.all, true);
	assert.equal(options.since.getDate(), 1);
	assert.equal(options.limit, 3);
	assert.throws(() => parseArgs(['x', '--all', '--since', '12/01/2026']), /not a valid date/);
});

test('parseArgs refuses combinations a batch cannot honour', () => {
	assert.throws(() => parseArgs(['x', '--since', '2026-12-01']), /--since applies to --all, or to a channel's clips/);
	assert.throws(() => parseArgs(['x', '--all', '-a', 'f']), /use one of them/);
	assert.throws(() => parseArgs(['x', '--all', '-o', 'one.mp4']), (err) => /--output-template/.test(err.hint));
	assert.throws(() => parseArgs(['-a', 'f', '-o', 'one.mp4']), /--output names one file/);
	assert.throws(() => parseArgs(['x', '--all', '--list']), /--list cannot be combined with --all/);
	assert.throws(() => parseArgs(['-a', 'f', '--json']), /--json cannot be combined with --batch/);
	assert.throws(() => parseArgs(['-a', 'f', '--qualities']), /--qualities cannot be combined/);
	assert.throws(() => parseArgs(['-a', 'f', '-n', '2']), /--limit does not apply to --batch/);
});

test('parseArgs reads --clips --all with --sort, --period and --min-views', () => {
	const options = parseArgs(['kick', 'xqc', '--clips', '--all', '--sort', 'date', '--period', 'week', '--min-views', '500']);
	assert.equal(options.all, true);
	assert.equal(options.clips, true);
	assert.equal(options.sort, 'date');
	assert.equal(options.period, 'week');
	assert.equal(options.minViews, 500);

	const defaults = parseArgs(['x', '--clips', '--all']);
	assert.equal(defaults.sort, null);
	assert.equal(defaults.period, null);
	assert.equal(defaults.minViews, 0);

	// --since now narrows a clip listing too, with or without --all.
	assert.equal(parseArgs(['x', '--clips', '--list', '--since', '2026-12-01']).since.getDate(), 1);
	assert.equal(parseArgs(['x', '--clips', '--sort=VIEWS']).sort, 'views');
});

test('parseArgs refuses the clip options without --clips, and bad values', () => {
	assert.throws(() => parseArgs(['x', '--all', '--min-views', '10']), /--min-views applies to a channel's clips; add --clips/);
	assert.throws(() => parseArgs(['x', '--sort', 'date']), /--sort applies to a channel's clips/);
	assert.throws(() => parseArgs(['x', '--list', '--period', 'week']), /--period applies to a channel's clips/);
	assert.throws(() => parseArgs(['x', '--clips', '--sort', 'likes']), /--sort must be one of: views, date/);
	assert.throws(() => parseArgs(['x', '--clips', '--period', 'year']), /--period must be one of: day, week, month, all/);
	assert.throws(() => parseArgs(['x', '--clips', '--min-views', '-1']), /--min-views must be a whole number/);
	assert.throws(() => parseArgs(['x', '--clips', '--min-views', '1.5']), /--min-views must be a whole number/);
});

test('--replan needs --split, and is off unless asked for', () => {
	assert.equal(parseArgs(['x']).replan, false);
	assert.equal(parseArgs(['x', '--split', 'auto', '--replan']).replan, true);
	assert.throws(() => parseArgs(['x', '--replan']), UserFacingError);
	// A plan by chapter follows the games; there is no length to re-cut it to.
	assert.throws(() => parseArgs(['x', '--split', 'chapters', '--replan']), UserFacingError);
});

test('--live and --wait are off unless asked for, and --wait needs --live', () => {
	assert.equal(parseArgs(['x']).live, false);
	assert.equal(parseArgs(['x']).wait, false);
	const options = parseArgs(['twitch', 'x', '--live', '--wait']);
	assert.equal(options.live, true);
	assert.equal(options.wait, true);
	assert.throws(() => parseArgs(['x', '--wait']), /needs --live/);
});

test('--from-start is off unless asked for, and needs --live', () => {
	assert.equal(parseArgs(['x', '--live']).fromStart, false);
	const options = parseArgs(['x', '--live', '--from-start']);
	assert.equal(options.fromStart, true);
	assert.equal(options.from, null);
	assert.throws(() => parseArgs(['x', '--from-start']), /needs --live/);
});

test('--connections takes a whole number from 1 to 16 and nothing else', () => {
	assert.equal(parseArgs(['x', '--connections', '1']).connections, 1);
	assert.equal(parseArgs(['x', '--connections=16']).connections, 16);
	// Past eight it stops helping; a large number mostly earns a rate limit.
	for (const bad of ['0', '17', '2.5', '-3', 'many']) {
		assert.throws(() => parseArgs(['x', '--connections', bad]), /--connections must be a whole number between 1 and 16/, bad);
	}
});

test('--min-views takes a whole number, 0 or more', () => {
	assert.equal(parseArgs(['x', '--clips', '--min-views', '0']).minViews, 0);
	for (const bad of ['-1', '1.5', 'lots']) {
		assert.throws(() => parseArgs(['x', '--clips', '--min-views', bad]), /--min-views must be a whole number/, bad);
	}
});

test('--live refuses what only makes sense for a finished video', () => {
	for (const extra of [['--from', '1:00'], ['--to', '2:00'], ['--split', '2h'], ['--clips'], ['--list'], ['--all']]) {
		assert.throws(() => parseArgs(['x', '--live', ...extra]), new RegExp(`${extra[0]} cannot be combined with --live`));
	}
	assert.throws(() => parseArgs(['--live', '-a', 'links.txt']), UserFacingError);
	// What does apply to a recording is accepted.
	assert.doesNotThrow(() => parseArgs(['x', '--live', '-q', '720p60', '--json', '--progress', 'json', '--faststart', '-y']));
});

test('parseArgs reads a short option with its value attached, and joined flags', () => {
	assert.equal(parseArgs(['x', '-q720p60']).quality, '720p60');
	assert.equal(parseArgs(['x', '-dmy videos']).dir, 'my videos');
	assert.equal(parseArgs(['x', '-n5']).limit, 5);
	assert.equal(parseArgs(['kick', '-a-']).batch, '-');
	assert.equal(parseArgs(['-d-x', 'y']).dir, '-x');
	assert.equal(parseArgs(['-oa=b', 'y']).output, 'a=b');

	const joined = parseArgs(['-lyn3', 'x']);
	assert.deepEqual([joined.list, joined.yes, joined.limit, joined.target], [true, true, 3, 'x']);
	const apart = parseArgs(['-yq', '720', 'x']);
	assert.deepEqual([apart.yes, apart.quality, apart.target], [true, '720', 'x']);

	// What an option takes is a value, whatever it looks like.
	assert.equal(parseArgs(['x', '-d', '-q720']).dir, '-q720');
	assert.equal(parseArgs(['x', '-d-ly']).list, false);
	const words = ['x', '-q720'];
	parseArgs(words);
	assert.deepEqual(words, ['x', '-q720'], 'the caller keeps its own list');
});

test('parseArgs stays clear about short options it does not know', () => {
	assert.throws(() => parseArgs(['x', '-z']), /Unknown option: -z$/);
	assert.throws(() => parseArgs(['x', '-z5']), /Unknown option: -z5$/);
	assert.throws(() => parseArgs(['x', '-lz']), /Unknown option: -lz$/);
	assert.throws(() => parseArgs(['x', '-']), /Unknown option: -$/);
	assert.throws(() => parseArgs(['x', '-yq']), /Option -q needs a value/);
	assert.throws(() => parseArgs(['x', '-nfive']), /--limit must be a positive integer/);
	assert.throws(() => parseArgs(['x', '-q=720']), (error) => /Unknown option: -q=720/.test(error.message) && /-q 720, or --quality=720/.test(error.hint));
	// Every long option with one dash, or "-dir x" would save into "ir".
	for (const { name } of OPTIONS) {
		for (const word of [name.slice(1), `${name.slice(1)}=x`]) {
			assert.throws(
				() => parseArgs(['x', word]),
				(error) => error.message === `Unknown option: ${word}` && error.hint.includes(`two dashes: ${name}.`),
				word
			);
		}
	}
});
