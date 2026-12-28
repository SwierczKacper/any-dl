import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { BULK_CLIP_TEMPLATE, isPartTitle, keyFromUrl } from './batch.js';
import { readMp4Tags } from './mp4tags.js';
import { registryPath } from './parts.js';
import { formatDate } from './ui.js';
import { expandHome, NAME_MAX_BYTES, normalizeTitle, sanitizeFilename, truncateBytes, UserFacingError } from './util.js';

/**
 * Where a download lands, relative to the output directory.
 *
 * There are three ways to name a file — the built-in shape, an exact --output
 * name, and an --output-template pattern — and all of them go through
 * outputName() so the choice is made in one place.
 *
 * The built-in shape is deliberately not re-expressed as a template. Resumed
 * downloads, locks and --split registers are found by file name, so the default
 * has to stay byte-for-byte what it has always been; a template that "looks the
 * same" would differ on the edge cases (a missing date, the overall length cap)
 * and orphan every partial file on disk.
 */

/** Every field a template may use, and what it means — also the hint for a typo. */
export const TEMPLATE_FIELDS = {
	channel: 'the channel name',
	date: 'the start date, YYYY-MM-DD',
	title: 'the title, without trailing chat commands',
	id: 'the VOD or clip id',
	quality: 'the chosen quality, e.g. 1080p60 (original for a single-file clip)',
	provider: 'the site, kick or twitch',
	kind: 'vod or clip',
};

// A field is a name in braces. Anything else in braces is left as literal text,
// so only something that looks like a field and is not one is an error.
const FIELD_PATTERN = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

// Both slashes separate folders in a template: a Windows user will reach for
// the backslash, and neither is ever valid inside a single name.
const SEPARATOR = /[\\/]/;

// Per path component, in characters; sanitizeFilename also caps it in bytes
// (STEM_MAX_BYTES), which leaves room for the " [<id>]", " (2)" and
// " - part 03" suffixes and the ".mp4.part.state" of an unfinished download.
const SEGMENT_MAX = 120;
// Per field value, so one enormous field cannot crowd out the others.
const VALUE_MAX = 80;

const RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** One built-in shape: "<channel> - <date> - <title>.mp4". Exported for testing. */
export function buildFilename(media) {
	const date = media.startTime ? formatDate(media.startTime).slice(0, 10) : '';
	const fields = [media.channel, date, normalizeTitle(media.title)].filter(Boolean);
	return `${sanitizeFilename(fields.join(' - '))}.mp4`;
}

/**
 * Check a template before anything touches the network: an unknown field, or
 * a "." / ".." folder that would climb out of the output directory.
 */
export function validateTemplate(template) {
	const text = String(template ?? '');
	if (!text.trim()) {
		throw new UserFacingError('--output-template needs a pattern, e.g. "{channel}/{date} - {title}".');
	}

	const unknown = [...text.matchAll(FIELD_PATTERN)]
		.map((match) => match[1])
		.filter((name) => !Object.hasOwn(TEMPLATE_FIELDS, name));
	if (unknown.length > 0) {
		throw new UserFacingError(
			`Unknown field in --output-template: ${[...new Set(unknown)].map((name) => `{${name}}`).join(', ')}`,
			`Available fields: ${Object.keys(TEMPLATE_FIELDS).map((name) => `{${name}}`).join(' ')}`
		);
	}

	for (const segment of text.split(SEPARATOR)) {
		if (segment.trim() === '.' || segment.trim() === '..') {
			throw new UserFacingError(
				'--output-template cannot contain "." or ".." folders.',
				'The template is always placed inside the output directory; choose that with --dir.'
			);
		}
	}

	return text;
}

/** Whether the template needs a field that is only known later, e.g. the quality. */
export function templateUses(template, field) {
	if (!template) return false;
	return [...String(template).matchAll(FIELD_PATTERN)].some((match) => match[1] === field);
}

/**
 * One field's value, made safe to sit inside a path component. Separators,
 * control characters and Windows-forbidden characters go, so a title can never
 * add a folder or point at "..". An empty value stays empty rather than
 * becoming "video": it is only part of a name, and the component as a whole is
 * checked afterwards.
 */
function cleanValue(value) {
	return sanitizeFilename(value, VALUE_MAX, '');
}

function fieldValues(media, { provider, quality } = {}) {
	return {
		channel: media.channel ?? '',
		date: media.startTime ? formatDate(media.startTime).slice(0, 10) : '',
		title: normalizeTitle(media.title),
		id: media.id ?? '',
		quality: quality ?? '',
		provider: provider ?? '',
		kind: media.kind ?? '',
	};
}

/**
 * A bulk clip's name with the title shortened when it would otherwise be cut
 * before the end of the id: the id is what tells two of them apart. Not for a
 * template of the user's own, whose unfinished downloads are found by the name
 * they were started under.
 */
function withWholeId(fill, title, id) {
	const full = fill(title);
	if (!id) return full;
	if (sanitizeFilename(full, SEGMENT_MAX).includes(id)) return full;
	for (let length = title.length - 1; length > 0; length -= 1) {
		const shorter = fill(sanitizeFilename(title, length, ''));
		if (sanitizeFilename(shorter, SEGMENT_MAX) === sanitizeFilename(shorter, Infinity, '', Infinity)) return shorter;
	}
	return full;
}

/**
 * Expand a template into a relative path such as "xqc/2026-08-07 - Title.mp4".
 *
 * Folder separators come only from the template itself; each component is then
 * cleaned as a whole (trailing dots and spaces, reserved names like CON, the
 * length cap) and empty ones are dropped, so the result is always a plain
 * relative path inside the output directory.
 */
export function expandTemplate(template, media, context = {}) {
	validateTemplate(template);
	const values = fieldValues(media, context);

	const segments = String(template)
		.split(SEPARATOR)
		.map((segment) => {
			if (!segment.trim()) return '';
			const fill = (title) => segment.replace(FIELD_PATTERN, (_, name) => (name === 'title' ? title : cleanValue(values[name])));
			const expanded = withWholeId(fill, cleanValue(values.title), template === BULK_CLIP_TEMPLATE && cleanValue(values.id));
			// A component left with nothing but whitespace and punctuation once its
			// fields came out empty is dropped rather than named "video".
			if (!/[\p{L}\p{N}]/u.test(expanded)) return '';
			const clean = sanitizeFilename(expanded, SEGMENT_MAX);
			// Windows reserves CON, NUL and the rest with any extension too.
			return RESERVED_STEM.test(clean) ? `_${clean}` : clean;
		})
		.filter(Boolean);

	if (segments.length === 0) segments.push('video');

	const last = segments.length - 1;
	if (!segments[last].toLowerCase().endsWith('.mp4')) {
		segments[last] = `${segments[last]}.mp4`;
	}
	return segments.join('/');
}

/**
 * Where a relative name lands under the output directory: the full path, the
 * folder it goes in, and the bare file name. A name with no folders lands in
 * outputDir itself, exactly as before templates existed, so --split parts and
 * their register keep their old paths.
 *
 * An absolute name is used exactly as given instead of being nested under
 * outputDir: "-o /tmp/x.mp4" means /tmp/x.mp4, whatever --dir or ANY_DL_DIR
 * say. Only --output can produce one; a template never starts with a folder.
 */
export function placeOutput(outputDir, name) {
	const path = resolve(outputDir, name);
	return { path, dir: dirname(path), file: basename(path) };
}

/**
 * The name with the item's id added before the extension:
 * "<channel> - <date> - <title> [<id>].mp4". What a second item gets when its
 * name is already taken by another — see claimName.
 */
export function idName(name, id, { platform = process.platform } = {}) {
	const full = String(name).replace(/\.mp4$/i, '');
	const slash = Math.max(full.lastIndexOf('/'), platform === 'win32' ? full.lastIndexOf('\\') : -1) + 1;
	const suffix = ` [${sanitizeFilename(id, 80, 'item')}]`;
	// The id stays whole — it is what tells the two apart — so an id longer
	// than the room a name keeps for it shortens the name's own text instead.
	const room = NAME_MAX_BYTES - Buffer.byteLength(`${suffix} (99) - part 999.mp4.part.state`);
	const own = full.slice(slash);
	const stem = Buffer.byteLength(own) > room ? truncateBytes(own, room).trimEnd() : own;
	return `${full.slice(0, slash)}${stem}${suffix}.mp4`;
}

/**
 * Who the files under one name belong to, as far as they say: 'ours', 'other'
 * or null when nothing there names an item (no files, or files from before
 * items were recorded — an untagged MP4, an old resume state).
 *
 * Four things can name the item: the --split register (its `item`, or for a
 * register written before that field existed, the provider and id that open
 * its signature), the finished MP4's source-link tag, the resume state of an
 * unfinished download, and the tags of finished --split parts.
 */
export function nameOwnership(path, { key, provider, id }, deps = {}) {
	const { exists = existsSync, readJson = readJsonSafe, readTags = readMp4Tags, listDir = listDirSafe, providers = [] } = deps;
	const verdicts = [];
	const byKey = (found) => {
		if (found) verdicts.push(found === key ? 'ours' : 'other');
	};
	const byTags = (file, { part = false } = {}) => {
		const tags = readTags(file);
		// A file named like a part is only one when its title says so: another
		// item's own title can end in "- part 2", and its file then looks exactly
		// like a part of this name.
		if (part && !isPartTitle(tags?.title)) return;
		if (tags?.comment) byKey(keyFromUrl(tags.comment, providers));
	};

	const registerFile = registryPath(path);
	if (exists(registerFile)) {
		const register = readJson(registerFile);
		if (typeof register?.item === 'string') byKey(register.item);
		else if (typeof register?.signature === 'string') {
			verdicts.push(register.signature.startsWith(`${provider}:${id}:`) ? 'ours' : 'other');
		}
	}

	if (exists(path)) byTags(path);

	// The sound of some videos is a file of its own, and is fetched first. Those
	// with a number are of a cut beside an unfinished whole, see working.js.
	const beside = listDir(dirname(path));
	const numbered = beside
		.filter((entry) => entry.startsWith(`${basename(path)}.`) && /^\.\d+(?:\.sound)?\.part\.state$/.test(entry.slice(basename(path).length)))
		.map((entry) => join(dirname(path), entry));
	for (const stateFile of [`${path}.part.state`, `${path}.sound.part.state`, ...numbered]) {
		if (!exists(stateFile)) continue;
		const state = readJson(stateFile);
		if (typeof state?.item === 'string') byKey(state.item);
	}

	// Parts whose register is gone: their tags still carry the link.
	// partFilename() pads the number to two digits at least.
	const stem = basename(path).replace(/\.mp4$/i, '');
	const partPrefix = `${stem} - part `;
	for (const entry of beside) {
		if (!entry.startsWith(partPrefix) || !/^\d{2,}(?: - .*)?\.mp4$/i.test(entry.slice(partPrefix.length))) continue;
		byTags(join(dirname(path), entry), { part: true });
	}

	if (verdicts.includes('other')) return 'other';
	return verdicts.includes('ours') ? 'ours' : null;
}

/**
 * The name this item may write under: `name` itself, unless another item's
 * files are already there — a second stream of the same channel on the same
 * day with the same title has exactly the same default name. That one gets
 * idName() instead, so it never resumes into, overwrites or replaces the first
 * one's register, partial or parts.
 *
 * Stable across runs: a re-run of the first item finds its own files and keeps
 * the plain name, a re-run of the second finds its own under the id name (and
 * keeps that even once the first one's files have been moved away). With no
 * clash — every ordinary download — the name is exactly what it always was.
 *
 * `identity` is `{ key, provider, id }`, key being mediaKey(); without a key
 * there is nothing to tell items apart by and the name is returned as it is.
 */
export function claimName(outputDir, name, identity, deps = {}) {
	if (!identity?.key || !identity.id) return name;
	const alternative = idName(name, identity.id);
	if (nameOwnership(resolve(outputDir, alternative), identity, deps) === 'ours') return alternative;
	return nameOwnership(resolve(outputDir, name), identity, deps) === 'other' ? alternative : name;
}

function readJsonSafe(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return null;
	}
}

function listDirSafe(dir) {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/**
 * The single place a download's name is decided. Returns a path relative to the
 * output directory, using "/" between folders.
 */
export function outputName(media, { output = null, template = null, provider = null, quality = null } = {}) {
	if (template) return expandTemplate(template, media, { provider, quality });
	if (output) {
		const path = expandHome(output);
		return path.toLowerCase().endsWith('.mp4') ? path : `${path}.mp4`;
	}
	return buildFilename(media);
}
