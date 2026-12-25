import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseArgs } from '../src/args.js';
import {
	buildFilename,
	claimName,
	expandTemplate,
	idName,
	outputName,
	placeOutput,
	TEMPLATE_FIELDS,
	templateUses,
	validateTemplate,
} from '../src/naming.js';
import { readMp4Tags } from '../src/mp4tags.js';
import { partFilename, registryPath } from '../src/parts.js';
import { PROVIDERS } from '../src/providers/index.js';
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

// --- a name already used by another item ---------------------------------------

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fixtures', 'mp4');
// The fixtures are tagged with https://www.twitch.tv/videos/2345678901.
const TAGGED_ID = '2345678901';
const NAME = 'somechannel - 2026-12-24 - Same title.mp4';
const OTHER_NAME = 'somechannel - 2026-12-24 - Same title [999].mp4';
const identity = (id) => ({ key: `twitch:vod:${id}`, provider: 'twitch', id });
const claim = (dir, id) => claimName(dir, NAME, identity(id), { providers: PROVIDERS });

function withDir(run) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-claim-'));
	try {
		return run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const register = (fields) => JSON.stringify({ version: 1, parts: [{ index: 1, from: 0, to: 10, done: true }], ...fields });

test('idName adds the id before the extension', () => {
	assert.equal(idName(NAME, '999'), OTHER_NAME);
	assert.equal(idName('folder/x.mp4', 'a/b'), 'folder/x [ab].mp4');
});

test('claimName keeps the name when nothing is there, or nothing there names an item', () => {
	withDir((dir) => {
		assert.equal(claim(dir, '999'), NAME);
		// An MP4 from before files were tagged says nothing: as before, it is
		// left to " (2)" and to skipping by name.
		copyFileSync(join(FIXTURE_DIR, 'untagged.mp4'), join(dir, NAME));
		assert.equal(claim(dir, '999'), NAME);
		// Without an id there is nothing to tell items apart by.
		assert.equal(claimName(dir, NAME, { key: null, provider: 'twitch', id: null }), NAME);
	});
});

test('claimName gives the id name when the finished MP4 is tagged with another item', () => {
	withDir((dir) => {
		copyFileSync(join(FIXTURE_DIR, 'faststart.mp4'), join(dir, NAME));
		assert.equal(claim(dir, '999'), OTHER_NAME);
		assert.equal(claim(dir, TAGGED_ID), NAME, 'the item the file is tagged with keeps its name');
	});
});

test('claimName reads the owner off a --split register, old or new', () => {
	withDir((dir) => {
		const file = registryPath(join(dir, NAME));
		// Written before registers recorded the item: the signature opens with it.
		writeFileSync(file, register({ signature: `twitch:${TAGGED_ID}:1080p60:0:7200` }));
		assert.equal(claim(dir, TAGGED_ID), NAME);
		assert.equal(claim(dir, '999'), OTHER_NAME);
		assert.equal(claim(dir, '23456789'), idName(NAME, '23456789'), 'an id that is only a prefix is another item');

		writeFileSync(file, register({ signature: `twitch:${TAGGED_ID}:1080p60:0:7200`, item: `twitch:vod:${TAGGED_ID}` }));
		assert.equal(claim(dir, TAGGED_ID), NAME);
		assert.equal(claim(dir, '999'), OTHER_NAME);

		writeFileSync(file, 'not json');
		assert.equal(claim(dir, '999'), NAME, 'an unreadable register names nobody');
	});
});

test('claimName reads the owner off an unfinished download and off parts whose register is gone', () => {
	withDir((dir) => {
		writeFileSync(join(dir, `${NAME}.part`), 'x');
		writeFileSync(join(dir, `${NAME}.part.state`), JSON.stringify({ version: 2, offsets: [1] }));
		assert.equal(claim(dir, '999'), NAME, 'an old state without the item names nobody');
		writeFileSync(join(dir, `${NAME}.part.state`), JSON.stringify({ version: 2, offsets: [1], item: `twitch:vod:${TAGGED_ID}` }));
		assert.equal(claim(dir, '999'), OTHER_NAME);
		assert.equal(claim(dir, TAGGED_ID), NAME);
	});
	withDir((dir) => {
		copyFileSync(join(FIXTURE_DIR, 'moov-at-end.mp4'), join(dir, partFilename(NAME, 2, 3)));
		// A part is titled as one; the fixture's own title is not.
		const asPart = (file) => ({ ...readMp4Tags(file), title: 'Same title (part 2/3)' });
		const claimPart = (id) => claimName(dir, NAME, identity(id), { providers: PROVIDERS, readTags: asPart });
		assert.equal(claimPart('999'), OTHER_NAME);
		assert.equal(claimPart(TAGGED_ID), NAME);
		assert.equal(claim(dir, '999'), NAME, 'a file named like a part but not titled as one names nobody');
	});
});

test('claimName keeps an item on its id name once it has files there', () => {
	withDir((dir) => {
		// The second item's register under the id name; the first item's files
		// have since been moved away, so the plain name is free again.
		writeFileSync(registryPath(join(dir, OTHER_NAME)), register({ signature: 'twitch:999:1080p60:0:7200', item: 'twitch:vod:999' }));
		assert.equal(claim(dir, '999'), OTHER_NAME);
		assert.equal(claim(dir, TAGGED_ID), NAME);
	});
});

test('claimName is not misled by another item whose own title ends in "- part N"', () => {
	withDir((dir) => {
		// The first item, interrupted: its partial and record hold the plain name.
		writeFileSync(join(dir, `${NAME}.part`), 'x');
		writeFileSync(join(dir, `${NAME}.part.state`), JSON.stringify({ version: 2, offsets: [1], item: 'twitch:vod:999' }));
		// Meanwhile another stream that day, titled "Same title - part 2" (or
		// "- part 02"), was saved whole under its own name. Neither is a --split
		// part of the first: their tags carry no "(part n/m)".
		copyFileSync(join(FIXTURE_DIR, 'faststart.mp4'), join(dir, 'somechannel - 2026-12-24 - Same title - part 2.mp4'));
		copyFileSync(join(FIXTURE_DIR, 'faststart.mp4'), join(dir, 'somechannel - 2026-12-24 - Same title - part 02.mp4'));
		assert.equal(claim(dir, '999'), NAME, 'a re-run of the first item resumes under its own name');
	});
});
