import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';

import { parseArgs } from '../src/args.js';
import {
	buildFilename,
	expandTemplate,
	outputName,
	placeOutput,
	TEMPLATE_FIELDS,
	templateUses,
	validateTemplate,
} from '../src/naming.js';
import { partFilename, registryPath } from '../src/parts.js';
import { UserFacingError } from '../src/util.js';

const VOD = {
	kind: 'vod',
	id: '2832871456',
	channel: 'xmerghani',
	// Kick's listing format: UTC without an offset.
	startTime: '2026-08-07 17:28:32',
	title: 'LAST DANCE GTA RP - STREFA.RP [DAY 1]| !sklep !skins !holy !swap !steel',
};

const CONTEXT = { provider: 'twitch', quality: '1080p60' };

// --- the default must not move --------------------------------------------

// Resumes, locks and --split registers are all found by name. If any of these
// strings changes, every partial download and register already on disk is
// orphaned — so they are pinned literally, not derived from the code.
test('the default name is byte-for-byte unchanged', () => {
	const name = outputName(VOD, { provider: 'twitch', quality: '1080p60' });
	assert.equal(name, 'xmerghani - 2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1].mp4');
	assert.equal(name, buildFilename(VOD));
});

test('the default split part names and register are unchanged', () => {
	const dir = resolve(sep, 'videos');
	const placed = placeOutput(dir, outputName(VOD));
	assert.equal(placed.dir, dir);
	assert.equal(placed.file, 'xmerghani - 2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1].mp4');
	assert.equal(
		partFilename(placed.file, 3, 18),
		'xmerghani - 2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1] - part 03.mp4'
	);
	assert.equal(
		registryPath(placed.path),
		join(dir, 'xmerghani - 2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1].parts.json')
	);
});

test('--output still wins over the default and gains .mp4 when missing', () => {
	assert.equal(outputName(VOD, { output: 'highlight' }), 'highlight.mp4');
	assert.equal(outputName(VOD, { output: 'highlight.MP4' }), 'highlight.MP4');
});

// --- expansion ---------------------------------------------------------------

test('a template fills every field', () => {
	const name = expandTemplate('{provider}/{kind}/{channel}/{date} {id} {quality} {title}', VOD, CONTEXT);
	assert.equal(
		name,
		'twitch/vod/xmerghani/2026-08-07 2832871456 1080p60 LAST DANCE GTA RP - STREFA.RP [DAY 1].mp4'
	);
});

test('the template\'s own separators and punctuation are kept', () => {
	assert.equal(expandTemplate('{channel}/{date} - {title} [{quality}]', VOD, CONTEXT),
		'xmerghani/2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1] [1080p60].mp4');
});

test('a backslash in the template makes a folder too', () => {
	assert.equal(expandTemplate('{channel}\\{id}', VOD, CONTEXT), 'xmerghani/2832871456.mp4');
});

test('.mp4 is added once', () => {
	assert.equal(expandTemplate('{id}', VOD, CONTEXT), '2832871456.mp4');
	assert.equal(expandTemplate('{id}.mp4', VOD, CONTEXT), '2832871456.mp4');
});

test('braces that are not a field are left as text', () => {
	assert.equal(expandTemplate('{id} {} {1x}', VOD, CONTEXT), '2832871456 {} {1x}.mp4');
});

test('a field value is substituted once, never expanded again', () => {
	const media = { ...VOD, title: 'about {channel}' };
	assert.equal(expandTemplate('{title}', media, CONTEXT), 'about {channel}.mp4');
});

test('empty folders are dropped instead of named', () => {
	const media = { ...VOD, startTime: null };
	assert.equal(expandTemplate('{channel}/{date}/{id}', media, CONTEXT), 'xmerghani/2832871456.mp4');
	assert.equal(expandTemplate('/{channel}//{id}/', VOD, CONTEXT), 'xmerghani/2832871456.mp4');
});

test('a template that expands to nothing still yields a name', () => {
	assert.equal(expandTemplate('{date}', { ...VOD, startTime: null }, CONTEXT), 'video.mp4');
});

// --- sanitising --------------------------------------------------------------

test('a value can never add a folder or climb out', () => {
	const media = { ...VOD, channel: '../../etc', title: 'a/b\\c/../d' };
	const name = expandTemplate('{channel}/{title}', media, CONTEXT);
	assert.equal(name.split('/').length, 2);
	assert.ok(!name.split('/').includes('..'));
	assert.ok(!name.includes('\\'));

	const root = join(sep, 'videos');
	const placed = placeOutput(root, name);
	assert.ok(!relative(root, placed.path).startsWith('..'));
});

test('a value of only dots disappears rather than becoming ".."', () => {
	const media = { ...VOD, channel: '..' };
	assert.equal(expandTemplate('{channel}/{id}', media, CONTEXT), '2832871456.mp4');
});

test('Windows-forbidden and control characters are removed', () => {
	const media = { ...VOD, title: 'a<b>c:d"e|f?g*h\u0007i' };
	assert.equal(expandTemplate('{title}', media, CONTEXT), 'abcdefghi.mp4');
});

test('forbidden characters typed into the template are removed too', () => {
	assert.equal(expandTemplate('{id}: {channel}?', VOD, CONTEXT), '2832871456 xmerghani.mp4');
});

test('trailing dots and spaces are trimmed from every component', () => {
	const media = { ...VOD, channel: 'name. . ' };
	assert.equal(expandTemplate('{channel}/{id}', media, CONTEXT), 'name/2832871456.mp4');
});

test('reserved Windows names are made safe, with or without an extension', () => {
	assert.equal(expandTemplate('con/{id}', VOD, CONTEXT), 'video/2832871456.mp4');
	assert.equal(expandTemplate('{channel}', { ...VOD, channel: 'NUL' }, CONTEXT), 'video.mp4');
	assert.equal(expandTemplate('aux.{id}', VOD, CONTEXT), '_aux.2832871456.mp4');
});

test('long values and components are capped', () => {
	const media = { ...VOD, channel: 'c'.repeat(300) };
	const [folder, file] = expandTemplate('{channel}/{channel} {channel} {id}', media, CONTEXT).split('/');
	assert.ok(folder.length <= 80);
	assert.ok(file.length <= 120 + '.mp4'.length);
});

test('accents are folded the same way as the default name', () => {
	const media = { ...VOD, channel: 'żółć' };
	assert.equal(expandTemplate('{channel}', media, CONTEXT), 'zolc.mp4');
});

// --- validation --------------------------------------------------------------

test('an unknown field is refused with the list of fields', () => {
	assert.throws(
		() => validateTemplate('{channel}/{titel}'),
		(error) =>
			error instanceof UserFacingError &&
			error.message.includes('{titel}') &&
			Object.keys(TEMPLATE_FIELDS).every((field) => error.hint.includes(`{${field}}`))
	);
});

test('"." and ".." folders in the template are refused', () => {
	assert.throws(() => validateTemplate('../{channel}'), UserFacingError);
	assert.throws(() => validateTemplate('{channel}/./{id}'), UserFacingError);
});

test('an empty template is refused', () => {
	assert.throws(() => validateTemplate('  '), UserFacingError);
});

test('templateUses spots a field that is only known later', () => {
	assert.equal(templateUses('{channel} [{quality}]', 'quality'), true);
	assert.equal(templateUses('{channel}', 'quality'), false);
	assert.equal(templateUses(null, 'quality'), false);
});

test('--output-template is checked while parsing, before any network work', () => {
	assert.equal(parseArgs(['x', '--output-template', '{channel}/{id}']).outputTemplate, '{channel}/{id}');
	assert.equal(parseArgs(['x', '--output-template={id}']).outputTemplate, '{id}');
	assert.throws(() => parseArgs(['x', '--output-template', '{nope}']), UserFacingError);
});

test('--output and --output-template together are refused', () => {
	assert.throws(() => parseArgs(['x', '-o', 'a.mp4', '--output-template', '{id}']), UserFacingError);
});

// --- folders on disk ---------------------------------------------------------

test('the folders a template names can be created under the output directory', () => {
	const root = mkdtempSync(join(tmpdir(), 'any-dl-naming-'));
	try {
		const placed = placeOutput(root, expandTemplate('{channel}/{date}/{id}', VOD, CONTEXT));
		assert.equal(placed.dir, join(root, 'xmerghani', '2026-08-07'));
		assert.equal(placed.file, '2832871456.mp4');
		mkdirSync(placed.dir, { recursive: true });
		assert.ok(existsSync(placed.dir));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('an absolute --output is used as given, not nested under the output directory', () => {
	const dir = resolve(sep, 'videos');
	const target = resolve(sep, 'tmp', 'x.mp4');
	const placed = placeOutput(dir, outputName(VOD, { output: target }));
	assert.equal(placed.path, target);
	assert.equal(placed.dir, resolve(sep, 'tmp'));
	assert.equal(placed.file, 'x.mp4');

	// A relative one still lands under the directory, as always.
	assert.equal(placeOutput(dir, outputName(VOD, { output: 'sub/x' })).path, join(dir, 'sub', 'x.mp4'));
});
