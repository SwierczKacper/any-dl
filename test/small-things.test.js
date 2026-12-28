import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { parseArgs } from '../src/args.js';
import { BULK_CLIP_TEMPLATE, readBatchList } from '../src/batch.js';
import { remuxFellShort } from '../src/ffmpeg.js';
import { completionScript } from '../src/completion.js';
import { expandTemplate, outputName } from '../src/naming.js';
import { fit } from '../src/prompt.js';

const gray = (text) => `\x1b[90m${text}\x1b[39m`;

test('a coloured line is measured by what is seen of it, and its colour always ends', () => {
	const width = process.stderr.columns || 80;
	for (let length = 1; length < width + 20; length += 1) {
		const line = `${'x'.repeat(length)}  ${gray('(01:59:21)')}`;
		const shown = fit(line, 6);
		const plain = stripVTControlCharacters(shown);
		assert.ok(!plain.includes('\x1b') && plain.length <= width - 6, `${length}: ${JSON.stringify(shown)}`);
		assert.equal(plain, fit(stripVTControlCharacters(line), 6));
		assert.ok(shown.includes('\x1b[90m') && shown.includes('\x1b[39m'));
		assert.ok(!/\x1b(?!\[(?:90|39)m)/.test(shown));
	}
	assert.equal(fit(gray('short'), 6), gray('short'));
});

const clip = (title, id = 'DelightfulModernSandstormPogChamp-naCORUnyW-uWir2s') => ({ kind: 'clip', id, title, channel: 'moistcr1tikal', startTime: '2026-12-19T12:00:00Z' });

test('a bulk clip keeps its whole id, however long the title', () => {
	const { id } = clip('');
	for (const title of ['x'.repeat(200), 'beating the whole game blindfolded without getting hit even once', 'ゲーム'.repeat(40), '🎮'.repeat(60)]) {
		const name = expandTemplate(BULK_CLIP_TEMPLATE, clip(title));
		assert.ok(name.endsWith(` [${id}].mp4`), name);
		assert.ok(name.length <= 124 && Buffer.byteLength(name) <= 255 - 40, name);
		assert.ok(name.includes(` - ${title.slice(0, 2)}`), name);
	}
	// A name that fits is what it always was, and so is one without an id.
	assert.equal(expandTemplate(BULK_CLIP_TEMPLATE, clip('funny', 'abc')), 'moistcr1tikal - 2026-12-19 - funny [abc].mp4');
	assert.equal(expandTemplate('{channel}{channel}{title}', { ...clip('t'.repeat(100)), channel: 'c'.repeat(40) }), `${'c'.repeat(80)}${'t'.repeat(40)}.mp4`);
	// A template of the user's own is cut as before: its unfinished files are found by name.
	const own = expandTemplate('{channel} {date} {title} [{id}]', clip('x'.repeat(200)));
	assert.equal(own.length, 124);
	assert.ok(own.includes('x'.repeat(80)));
});

test('what chooses from a channel is refused with --batch', () => {
	for (const extra of [['--clips'], ['--since', '2026-12-25'], ['--clips', '--sort', 'date'], ['--clips', '--period', 'week'], ['--clips', '--min-views', '5']]) {
		assert.throws(() => parseArgs(['--batch', 'links.txt', ...extra]), /does not apply to --batch/, extra.join(' '));
	}
	assert.equal(parseArgs(['--batch', 'links.txt']).batch, 'links.txt');
});

test('"~" is the home folder in --output and --batch too', () => {
	assert.equal(outputName({}, { output: '~/v/x' }), join(homedir(), 'v/x.mp4'));
	assert.equal(outputName({}, { output: 'a~/x.mp4' }), 'a~/x.mp4');
	assert.throws(() => readBatchList('~/no-such-file-of-any-dl.txt'), /no such file/);
});

test('--output with only a folder is refused', () => {
	assert.throws(() => parseArgs(['kick', 'someone', '-o', 'name/']), /is a folder/);
	assert.equal(parseArgs(['kick', 'someone', '-o', 'name/x']).output, 'name/x');
});

test('zsh is told that --chapter can be given again', () => {
	const script = completionScript('zsh');
	assert.match(script, /'\*--chapter=/);
	assert.doesNotMatch(script, /'\*--batch/);
});

test('messages that go to a file have no colour codes in them', () => {
	const ui = new URL('../src/ui.js', import.meta.url).href;
	const { NO_COLOR, ...env } = process.env;
	const code = `process.stdout.isTTY = true; process.stderr.isTTY = false; const { c } = await import(${JSON.stringify(ui)}); process.stdout.write(c.red('x'));`;
	assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...env, TERM: 'xterm' }, encoding: 'utf8' }), 'x');
});

test('a cut out of the middle has to be all there', () => {
	assert.equal(remuxFellShort(285.4, 300), false);
	assert.equal(remuxFellShort(285.4, 300, { exact: true }), true);
	assert.equal(remuxFellShort(298.5, 300, { exact: true }), false);
	assert.equal(remuxFellShort(0.9, 1.5, { exact: true }), false);
});

test('an MP4 whose index did not fit on the disk is a failure, whatever ffmpeg exits with', { skip: process.platform === 'win32' }, () => {
	const dir = mkdtempSync(join(tmpdir(), 'trailer-'));
	try {
		const fake = join(dir, 'ffmpeg');
		const output = join(dir, 'video.mp4');
		const said = `Error writing trailer of ${output}: No space left on device`;
		writeFileSync(
			fake,
			`#!${process.execPath}\nif (process.argv.includes('-version')) { console.log('ffmpeg version 4.4.2'); process.exit(0); }\nrequire('node:fs').writeFileSync(${JSON.stringify(output)}, 'x');\nconsole.log('out_time_us=600000000');\nconsole.error(${JSON.stringify(said)});\n`,
			{ mode: 0o755 }
		);
		const ffmpeg = new URL('../src/ffmpeg.js', import.meta.url).href;
		const code = `const { download } = await import(${JSON.stringify(ffmpeg)}); await download({ url: 'in.part', output: ${JSON.stringify(output)} }).then(() => console.log('saved'), (err) => console.log(err.message, err.hint));`;
		const result = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, FFMPEG_PATH: fake }, encoding: 'utf8' });
		assert.equal(result.trim(), `ffmpeg could not finish the MP4. ${said}`);
		assert.equal(existsSync(output), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
