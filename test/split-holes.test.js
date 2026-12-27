import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { taggedMp4 } from '../scripts/tagged-mp4.mjs';
import { claimPartsName, extendPlan, planChapterParts, planParts, registryComplete, registryPartFilename, registryPath, registrySignature, saveRegistry } from '../src/parts.js';
import { formatStretch, stretchOf } from '../src/stretch.js';

/**
 * --split of a stream that runs, stalls, grows and ends, by runs of this version
 * and of older ones, in hundreds of random orders. Whenever a run says that all
 * parts are saved, the files together have to hold everything there was, from the
 * start to the end asked for. Single cases for this were each right, and the next
 * order of events still found a hole.
 *
 * The fetching is a stand-in; the claiming, checking and extending are the real
 * ones, as is reading the files back.
 */

const SPLIT = 60;

/** The same numbers every time: a failure names its seed. */
function randomFrom(seed) {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
	};
}

function world() {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-holes-'));
	const held = new Map();
	return { dir, held, moved: join(dir, 'moved'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const signatureOf = (to, mode = null) => registrySignature({ provider: 'test', id: 'v1', quality: '720p', from: 0, to, mode });

/** Save the parts still to come. Returns whether it got to the end of the plan. */
async function savePlan(world_, name, registry, stream, { stopAfter = Infinity, notes = true } = {}) {
	const path = registryPath(join(world_.dir, name));
	await saveRegistry(path, registry);
	let saved = 0;
	for (const part of registry.parts) {
		if (part.done) continue;
		if (saved === stopAfter || part.from >= stream.pieces) return false;
		const endsAt = Math.min(part.to, stream.pieces);
		const file = registryPartFilename(name, registry, part);
		const stretch = stretchOf({ from: part.from, to: part.to, itemSec: stream.listed, playlist: { totalSeconds: stream.pieces, complete: stream.over } });
		writeFileSync(join(world_.dir, file), taggedMp4({ description: formatStretch(stretch), durationSec: endsAt - part.from }));
		world_.held.set(`${name}/${part.index}`, { name, from: part.from, to: endsAt });
		Object.assign(part, { done: true, file, bytes: 1 });
		if (notes && endsAt < part.to) Object.assign(part, { savedTo: endsAt, listed: stream.listed });
		delete part.again;
		await saveRegistry(path, registry);
		saved += 1;
	}
	registry.complete = true;
	await saveRegistry(path, registry);
	return true;
}

/** A run as 4.22.0 and before made it: the plan goes to the --to given, and the register tells nothing of its end. */
async function oldRun(world_, stream, to) {
	const name = 's.mp4';
	const { readFile } = await import('node:fs/promises');
	const kept = await readFile(registryPath(join(world_.dir, name)), 'utf8').then(JSON.parse, () => null);
	if (kept && kept.signature !== signatureOf(to)) return;
	const registry = kept ?? { version: 1, signature: signatureOf(to), splitSeconds: SPLIT, parts: planParts({ from: 0, to, splitSeconds: SPLIT }).map((part) => ({ ...part, done: false })) };
	await savePlan(world_, name, registry, stream, { notes: false });
}

/** The games of a stream so far, each from its start in `games` to the next one's. */
const chaptersOf = ({ games, listed }) =>
	games
		.filter((start) => start < listed)
		.map((start, i) => ({ title: 'ABC'[i % 3], startSec: start, durationSec: Math.min(games[i + 1] ?? listed, listed) - start }));

/** A run of this version, as downloadInParts and downloadPlan go about it. */
async function newRun(world_, stream, to, stopAfter) {
	const openEnd = to == null || to >= stream.listed;
	const end = openEnd ? stream.listed : to;
	const mode = stream.games ? 'chapters' : null;
	const signature = signatureOf(end, mode);
	const chapters = stream.games ? planChapterParts({ chapters: chaptersOf(stream), to: end }) : null;
	const claimed = await claimPartsName({
		dir: world_.dir,
		file: 's.mp4',
		signature,
		openEnd,
		grows: true,
		pastEnd: to > end ? signatureOf(to, mode) : null,
		length: stream.listed,
		chapters,
	});
	let { registry } = claimed;
	if (registry && claimed.grown) registry = extendPlan(registry, { signature, to: end });
	registry ??= {
		version: 1,
		signature,
		...((to == null || to > end) && { openEnd: true }),
		...(!chapters && { splitSeconds: SPLIT }),
		parts: (chapters ?? planParts({ from: 0, to: end, splitSeconds: SPLIT })).map((part) => ({ ...part, done: false })),
	};
	const before = registry.parts.filter((part) => part.done).length;
	const all = registryComplete(registry) || (await savePlan(world_, claimed.file, registry, stream, { stopAfter }));
	return { all, name: claimed.file, end, openEnd, fetched: registry.parts.filter((part) => part.done).length - before, parts: registry.parts.length };
}

/** Where the files numbered from `name` leave a hole before `end`, or null. */
function holeIn(world_, name, end) {
	let at = 0;
	for (const { from, to } of [...world_.held.values()].filter((file) => file.name === name).sort((a, b) => a.from - b.from)) {
		if (from > at + 0.5) break;
		at = Math.max(at, to);
	}
	return at >= end ? null : `${name} holds everything only up to ${at} of ${end}`;
}

async function story(seed, { byChapter = false } = {}) {
	const random = randomFrom(seed);
	const world_ = world();
	const told = [];
	const stream = { pieces: 40 + random(140), listed: 0, over: false };
	if (byChapter) {
		stream.games = [0];
		while (stream.games.length < 9) stream.games.push(stream.games.at(-1) + 3 + random(120));
	}
	// Never a length it had before: with that, a run has nothing to go by (it is
	// among the known issues in ROADMAP.md).
	const had = new Set();
	const listAhead = () => {
		do {
			if (had.has(stream.pieces) && stream.over) stream.pieces += 1;
			stream.listed = stream.over ? stream.pieces : stream.pieces + random(12) + (had.size > 8 ? random(9) : 0);
		} while (had.has(stream.listed));
		had.add(stream.listed);
	};
	listAhead();
	// The same command each time, most often, as someone would.
	const usual = [null, 150, 180, 240, 400][random(5)];
	const began = random(2) === 0 && usual != null && !byChapter;
	try {
		for (let step = 0; step < 7; step += 1) {
			const what = random(4);
			if (step > 0 && !stream.over) {
				if (what === 0) {
					do stream.listed += 1 + random(2);
					while (had.has(stream.listed));
					had.add(stream.listed);
				}
				else {
					stream.pieces += what === 1 ? random(4) : random(90);
					stream.over = random(4) === 0;
					listAhead();
				}
			}
			const now = `${stream.pieces}/${stream.listed}${stream.over ? ' over' : ''}`;
			if (began && step < 1 + (seed % 3)) {
				told.push(`old at ${now}`);
				await oldRun(world_, stream, usual);
				continue;
			}
			const to = random(6) === 0 ? null : usual;
			const stopAfter = random(4) === 0 ? random(3) : Infinity;
			told.push(`new --to ${to} at ${now}${stopAfter < Infinity ? `, stopped after ${stopAfter}` : ''}`);
			const run = await newRun(world_, stream, to, stopAfter);
			if (!run.all) continue;
			const wanted = Math.min(run.end, stream.pieces) - (run.openEnd ? 2 : 0.5);
			assert.equal(holeIn(world_, run.name, wanted), null, `seed ${seed}: ${told.join('; ')}`);
			// One that ends shorter than it was listed is another range, by time as well.
			if (byChapter && usual == null && stream.listed >= Math.max(...had) - 2) assert.equal(run.name, 's.mp4', `seed ${seed}: started over: ${told.join('; ')}`);
			assert.ok(run.parts < 30, `seed ${seed}: parts multiply: ${told.join('; ')}`);

			const again = await newRun(world_, stream, to, Infinity);
			assert.equal(again.fetched, 0, `seed ${seed}: the same run again fetched something: ${told.join('; ')}`);
			assert.equal(again.name, run.name, `seed ${seed}: the same run again took another name: ${told.join('; ')}`);

			// Moving finished parts away is the point of --split. What an older
			// version left out of one can only be told while it is there.
			if (!began && random(2) === 0) {
				for (const index of [1, 2, 3]) {
					const path = join(world_.dir, `s - part 0${index}.mp4`);
					if (existsSync(path)) renameSync(path, `${path}.moved`);
				}
			}
		}
	} finally {
		world_.cleanup();
	}
}

test('a --split that says it is complete has no holes, whatever came before', { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 300; seed += 1) await story(seed);
});

test('the same by chapter, and without starting over as the stream grows', { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 300; seed += 1) await story(seed, { byChapter: true });
});
