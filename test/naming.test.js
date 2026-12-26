import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { namingSample } from '../scripts/naming-sample.mjs';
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
import { NAME_MAX_BYTES, normalizeTitle, sanitizeFilename, STEM_MAX_BYTES, UserFacingError } from '../src/util.js';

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

test('claimName reads the owner off a sound that was fetched before its picture', () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-sound-'));
	try {
		writeFileSync(join(dir, `${NAME}.sound.part.state`), JSON.stringify({ version: 2, offsets: [1], item: `twitch:vod:${TAGGED_ID}` }));
		assert.equal(claim(dir, TAGGED_ID), NAME);
		assert.equal(claim(dir, '555'), idName(NAME, '555'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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

// --- names are capped in bytes, not only characters --------------------------

const LEGACY = JSON.parse(readFileSync(new URL('../scripts/fixtures/naming/legacy-names.json', import.meta.url), 'utf8'));
// The hashes predate 4.10.5, when every combining mark was dropped rather than
// only those that do not belong to their letter (й was и). Dropping the marks
// again before hashing keeps the rest of each name pinned.
const unmarked = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
const hash12 = (text) => createHash('sha256').update(unmarked(text)).digest('hex').slice(0, 12);
const bytes = (text) => Buffer.byteLength(text);
// The longest name a file system takes, less the longest file kept beside an
// unfinished download.
const WITH_STATE = NAME_MAX_BYTES - '.part.state'.length;

/** No half of a surrogate pair: such a name is not the text that was asked for. */
const wellFormed = (text) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

// legacy-names.json is what scripts/naming-sample.mjs's 800 titles (ASCII,
// Polish, emoji, Cyrillic, CJK) were named before the byte cap: a hash, the
// length in bytes and whether the name held half an emoji, per kind of name.
test('every sample name that fit with all its suffixes is byte-for-byte what it was', () => {
	const sample = namingSample();
	assert.equal(sample.length, LEGACY.length);
	// Pinned literally: lowering it would rename what fits today.
	const KEPT = 185 + '.mp4'.length;
	assert.equal(STEM_MAX_BYTES + '.mp4'.length, KEPT);
	const counts = { name: 0, id: 0, part: 0, template: 0, shortened: 0 };

	sample.forEach(({ media, chapter }, i) => {
		const [nameHash, nameBytes, nameBroken, idHash, , idBroken, partHash, partBytes, partBroken, templateHash, templateBytes, templateBroken] = LEGACY[i];
		const name = buildFilename(media);
		const id = idName(name, media.id);
		const part = partFilename(name, 3, 12, chapter);
		const template = expandTemplate('{channel}/{date} - {title} [{id}]', media, { provider: 'kick' });
		const context = `case ${i}: ${JSON.stringify(media.title)}`;

		const nameKept = nameBytes <= KEPT && !nameBroken;
		if (nameKept) {
			assert.equal(hash12(name), nameHash, `${context} -> ${name}`);
			assert.equal(hash12(id), idHash, `${context} -> ${id}`);
			counts.name += 1;
			counts.id += idBroken ? 0 : 1;
		} else {
			counts.shortened += 1;
		}
		if (nameKept && partBytes <= WITH_STATE && !partBroken) {
			assert.equal(hash12(part), partHash, `${context} -> ${part}`);
			counts.part += 1;
		}
		if (templateBytes - 'kai/'.length <= KEPT && !templateBroken) {
			// Only the file name is capped: the channel folder is short here.
			assert.equal(hash12(template), templateHash, `${context} -> ${template}`);
			counts.template += 1;
		}

		// And whatever changed now fits, suffixes and all.
		for (const text of [name, id, part, template]) assert.ok(wellFormed(text), `${context} -> ${text}`);
		assert.ok(bytes(name) <= STEM_MAX_BYTES + 4, `${context} -> ${name}`);
		assert.ok(bytes(`${idName(name, '00000000-0000-0000-0000-000000000000').replace(/\.mp4$/, '')} (99) - part 999.mp4.part.state`) <= NAME_MAX_BYTES, context);
		assert.ok(bytes(part) <= WITH_STATE, `${context} -> ${part}`);
	});

	// The sample has to exercise both sides, or the test proves nothing.
	assert.ok(counts.name > 600 && counts.part > 500 && counts.template > 600, JSON.stringify(counts));
	assert.ok(counts.shortened > 20, JSON.stringify(counts));
});

test('a name in CJK is cut to fit in bytes, between whole characters', () => {
	const media = { ...VOD, channel: '配信者', title: '今日も雑談配信 ゲーム実況 初見さん歓迎 '.repeat(8) };
	const name = buildFilename(media);
	assert.ok(bytes(name) <= STEM_MAX_BYTES + 4, `${bytes(name)} bytes`);
	assert.ok(bytes(name) > STEM_MAX_BYTES - 4, 'no more is cut than needed');
	assert.ok(name.startsWith('配信者 - 2026-08-07 - 今日も雑談配信'));
	assert.equal(Buffer.from(name).toString(), name, 'no character is split');
	assert.match(name, /[^ .]\.mp4$/, 'no trailing space or dot before the extension');

	// With every suffix at once, it still fits.
	const longest = partFilename(idName(name, '01938a4b-9f2c-7d3e-8a1b-2c3d4e5f6a7b').replace(/\.mp4$/, ' (99).mp4'), 999, 999);
	assert.ok(bytes(`${longest}.part.state`) <= NAME_MAX_BYTES, `${bytes(longest)} bytes`);
});

test('a byte cut never splits an emoji, a flag or a family', () => {
	for (const emoji of ['🔥', '🇵🇱', '👨‍👩‍👧', '👍🏽']) {
		const name = buildFilename({ ...VOD, title: `stream ${emoji.repeat(60)}` });
		assert.ok(bytes(name) <= STEM_MAX_BYTES + 4);
		const stem = name.slice('xmerghani - 2026-08-07 - stream '.length, -'.mp4'.length);
		assert.equal(stem, emoji.repeat(stem.length / emoji.length), `${emoji}: ${JSON.stringify(stem)}`);
	}
});

test('a template component is capped in bytes too', () => {
	const media = { ...VOD, title: 'Привет стрим '.repeat(20) };
	const path = expandTemplate('{channel}/{title} - {date} - {id}', media, CONTEXT);
	const [folder, file] = path.split('/');
	assert.equal(folder, 'xmerghani');
	assert.ok(bytes(file) <= STEM_MAX_BYTES + 4, `${bytes(file)} bytes`);
	assert.ok(file.endsWith('.mp4'));
});

test('idName keeps a long id whole and shortens the name instead', () => {
	const name = buildFilename({ ...VOD, title: '配信'.repeat(45) });
	const id = 'x'.repeat(80);
	const result = idName(`folder/${name}`, id);
	assert.ok(result.startsWith('folder/xmerghani - 2026-08-07 - 配信'));
	assert.ok(result.endsWith(` [${id}].mp4`));
	assert.ok(bytes(`${result.slice('folder/'.length).replace(/\.mp4$/, '')} (99) - part 999.mp4.part.state`) <= NAME_MAX_BYTES);
	// An ordinary id costs the name nothing.
	assert.equal(idName(name, '2832871456'), `${name.replace(/\.mp4$/, '')} [2832871456].mp4`);
});

test('a chapter title in a part name gets only the bytes left', () => {
	const base = buildFilename({ ...VOD, title: '配信'.repeat(45) });
	const part = partFilename(base, 3, 12, '今日のゲーム実況 '.repeat(10));
	assert.ok(part.startsWith(`${base.replace(/\.mp4$/, '')} - part 03 - 今日の`));
	assert.ok(bytes(`${part}.part.state`) <= NAME_MAX_BYTES, `${bytes(part)} bytes`);

	// No room at all: the part goes without a title rather than not fitting.
	const crowded = `${'あ'.repeat(76)}.mp4`;
	assert.equal(partFilename(crowded, 3, 12, 'Exodus'), `${'あ'.repeat(76)} - part 03.mp4`);

	// A short title, as before.
	assert.equal(partFilename(NAME, 3, 12, 'Exodus'), `${NAME.replace(/\.mp4$/, '')} - part 03 - Exodus.mp4`);
});

test('the character cap no longer leaves half an emoji at the end', () => {
	// 119 characters, then an emoji across the 120th and 121st.
	const name = sanitizeFilename(`${'a'.repeat(119)}🔥 more`);
	assert.equal(name, 'a'.repeat(119));
	const title = normalizeTitle(`${'b'.repeat(89)}🔥🔥`);
	assert.equal(title, 'b'.repeat(89));
});
