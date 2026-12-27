import { closeSync, openSync, readSync, writeSync } from 'node:fs';

/**
 * Fragmented MP4 carries its own clock: every fragment says when it begins. After
 * a broadcaster has reconnected that clock has gone on, while the playlist simply
 * counts the pieces. ffmpeg keeps such a jump in MP4, so the picture would stand
 * still for as long, and a range cut off at a length would lose as much from its
 * end: the next --split part begins behind it.
 */

// Smaller steps are rounding, or a frame lost, and are left as they are.
const JUMP_SECONDS = 0.5;

// A moov or moof is a few kilobytes. Anything like this is not one.
const MAX_BOX = 16 * 1024 * 1024;

// Read at once: a moof and the head of the box behind it, mostly.
const READ_AHEAD = 4096;

const fullBox = (buffer, at) => ({ version: buffer[at], flags: buffer.readUIntBE(at + 1, 3) });

/** The boxes inside `buffer` between two offsets: `[{ type, start, end }]`, start being that of the body. */
function boxes(buffer, from = 0, to = buffer.length) {
	const found = [];
	for (let at = from; at + 8 <= to; ) {
		const size = buffer.readUInt32BE(at);
		if (size < 8 || at + size > to) break;
		found.push({ type: buffer.toString('latin1', at + 4, at + 8), start: at + 8, end: at + size });
		at += size;
	}
	return found;
}

const inside = (buffer, box, type) => boxes(buffer, box.start, box.end).filter((child) => child.type === type);
const at = (buffer, box, ...path) => path.reduce((found, type) => found && inside(buffer, found, type)[0], box);

/** What the fragments of each track leave out: `id → { timescale, duration }`. */
function tracksOf(moov) {
	const whole = { start: 0, end: moov.length };
	const tracks = new Map();
	for (const trak of inside(moov, whole, 'trak')) {
		const tkhd = at(moov, trak, 'tkhd');
		const mdhd = at(moov, trak, 'mdia', 'mdhd');
		if (!tkhd || !mdhd) continue;
		const id = moov.readUInt32BE(tkhd.start + (moov[tkhd.start] === 1 ? 20 : 12));
		const hdlr = at(moov, trak, 'mdia', 'hdlr');
		const type = hdlr ? moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) : '';
		tracks.set(id, {
			timescale: moov.readUInt32BE(mdhd.start + (moov[mdhd.start] === 1 ? 20 : 12)),
			duration: 0,
			// Only these run without a break; captions and the like come and go.
			steady: type === 'vide' || type === 'soun',
			end: null, // where its last fragment ended, in seconds; set by follow()
		});
	}
	const mvex = inside(moov, whole, 'mvex')[0];
	for (const trex of mvex ? inside(moov, mvex, 'trex') : []) {
		const track = tracks.get(moov.readUInt32BE(trex.start + 4));
		if (track) track.duration = moov.readUInt32BE(trex.start + 12);
	}
	return tracks;
}

/** One track's share of a fragment: where its clock is written, what it says, and how long it runs. */
function readTraf(moof, traf, tracks) {
	const tfhd = at(moof, traf, 'tfhd');
	const tfdt = at(moof, traf, 'tfdt');
	const track = tfhd && tracks.get(moof.readUInt32BE(tfhd.start + 4));
	if (!track || !tfdt || !(track.timescale > 0)) return null;

	const { flags } = fullBox(moof, tfhd.start);
	const usual = flags & 0x8 ? moof.readUInt32BE(tfhd.start + 8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0)) : track.duration;

	let ticks = 0;
	for (const trun of inside(moof, traf, 'trun')) {
		const has = fullBox(moof, trun.start).flags;
		const samples = moof.readUInt32BE(trun.start + 4);
		if (!(has & 0x100)) {
			ticks += samples * usual;
			continue;
		}
		const first = trun.start + 8 + (has & 0x1 ? 4 : 0) + (has & 0x4 ? 4 : 0);
		const step = 4 * [0x100, 0x200, 0x400, 0x800].filter((flag) => has & flag).length;
		for (let i = 0; i < samples; i += 1) ticks += moof.readUInt32BE(first + i * step);
	}

	const wide = moof[tfdt.start] === 1;
	const clock = tfdt.start + 4;
	return { track, wide, clock, begins: wide ? Number(moof.readBigUInt64BE(clock)) : moof.readUInt32BE(clock), ticks };
}

/**
 * The moovs and moofs between two offsets: `[{ type, at, body }]`, at being where
 * the body is. `read(buffer, position)` fills the buffer and answers how much it got.
 */
function movieBoxes(read, from, to) {
	const found = [];
	const near = Buffer.alloc(READ_AHEAD);
	let begins = 0;
	let held = 0;
	for (let offset = from; offset + 8 <= to; ) {
		if (offset < begins || offset + 16 > begins + held) {
			begins = offset;
			held = read(near, offset);
			if (held < 8) break;
		}
		const at = offset - begins;
		let length = near.readUInt32BE(at);
		let header = 8;
		if (length === 1 && at + 16 <= held) {
			length = Number(near.readBigUInt64BE(at + 8));
			header = 16;
		}
		if (length < header || offset + length > to) throw new RangeError('not a box');
		const type = near.toString('latin1', at + 4, at + 8);
		if (type === 'moov' || type === 'moof') {
			if (length > MAX_BOX) throw new RangeError('not a box');
			const body = Buffer.alloc(length - header);
			if (read(body, offset + header) < body.length) throw new RangeError('cut off');
			found.push({ type, at: offset + header, body });
		}
		offset += length;
	}
	return found;
}

/**
 * Follows the clock from piece to piece. `piece(boxes, start)` answers what has to
 * be written to bring one back to the playlist, which has it at `start`:
 * `{ writes: [{ at, bytes }], shift }`, or null when it cannot be done.
 */
function follow(tracks, { ahead = null, ends = {} } = {}) {
	// `ahead` is how far the clock was ahead of the playlist, the piece before.
	for (const [id, track] of tracks) track.end = ends[id] ?? null;
	return {
		state: () => ({ ahead, ends: Object.fromEntries([...tracks].filter(([, { end }]) => end != null).map(([id, { end }]) => [id, end])) }),
		piece(found, start, { move = true } = {}) {
			const runs = found
				.filter(({ type }) => type === 'moof')
				.flatMap(({ at: where, body }) =>
					inside(body, { start: 0, end: body.length }, 'traf')
						.map((traf) => readTraf(body, traf, tracks))
						.filter(Boolean)
						.map((run) => ({ ...run, where }))
				);
			// How each track that runs without a break begins this piece.
			const steady = [...new Map(runs.filter(({ track }) => track.steady).reverse().map((run) => [run.track, run])).values()];
			if (steady.length === 0) return { writes: [], shift: 0 };
			const now = Math.min(...steady.map((run) => run.begins / run.track.timescale)) - start;

			let shift = 0;
			if (move && ahead != null && Math.abs(now - ahead) > JUMP_SECONDS) {
				const gap = Math.min(...steady.filter(({ track }) => track.end != null).map((run) => run.begins / run.track.timescale - run.track.end));
				// Never so far that a track would overlap what it had before.
				shift = Math.min(gap, now - ahead);
				// Later only if the clock did go back. Else the playlist lists a piece as
				// longer than it is, and a standstill would be made where there is none.
				if (Math.abs(shift) <= JUMP_SECONDS || (shift < 0 && gap > -JUMP_SECONDS)) shift = 0;
			}
			const moved = runs.map((run) => ({ ...run, to: Math.max(0, Math.round(run.begins - shift * run.track.timescale)) }));
			// A clock that started anew can be too narrow for where it belongs. Moving
			// only some of them would part picture and sound.
			if (moved.some(({ wide, to }) => !wide && to > 0xffffffff)) return null;

			const writes = [];
			for (const { track, wide, clock, where, to, ticks } of moved) {
				track.end = (to + ticks) / track.timescale;
				if (shift === 0) continue;
				const bytes = Buffer.alloc(wide ? 8 : 4);
				if (wide) bytes.writeBigUInt64BE(BigInt(to));
				else bytes.writeUInt32BE(to);
				writes.push({ at: where + clock, bytes });
			}
			ahead = now - shift;
			return { writes, shift };
		},
	};
}

const moovIn = (found) => found.find(({ type }) => type === 'moov')?.body ?? Buffer.alloc(0);

/**
 * Make the clock of a fragmented MP4 follow the playlist across the breaks in it,
 * in place. `pieces` are the playlist's (`{ start, broken }`) and `offsets` where
 * each ends in the file. Resolves how many seconds were taken out.
 *
 * A piece is moved as a whole, picture and sound together, and only if its clock
 * has moved against the playlist since the piece before: a stall the playlist
 * counts is none of this, and moving it would leave the video short.
 *
 * Only the clocks are written, so the file keeps its length and its every offset,
 * and pieces can still be added to it. Each piece is judged by itself, so doing it
 * again, or carrying on after `signal` stopped it, comes to the same. A file that
 * cannot be read this way is left as it is from there on, for ffmpeg to judge.
 */
export async function closeGaps(path, { pieces, offsets, signal = null }) {
	const first = pieces.findIndex((piece, i) => i > 0 && piece.broken);
	if (first === -1) return 0;

	const fd = openSync(path, 'r+');
	const read = (buffer, position) => readSync(fd, buffer, 0, buffer.length, position);
	try {
		const clock = follow(tracksOf(moovIn(movieBoxes(read, 0, offsets[0]))));
		let closed = 0;
		for (let i = first - 1; i < pieces.length; i += 1) {
			// Lets a Ctrl+C through, and never between two halves of a piece.
			if (i % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
			if (signal?.aborted) break;

			const change = clock.piece(movieBoxes(read, i === 0 ? 0 : offsets[i - 1], offsets[i]), pieces[i].start);
			if (!change) break;
			for (const { at: where, bytes } of change.writes) writeSync(fd, bytes, 0, bytes.length, where);
			closed += Math.abs(change.shift);
		}
		return closed;
	} catch (error) {
		if (error instanceof RangeError) return 0;
		throw error;
	} finally {
		closeSync(fd);
	}
}

const reader = (buffer) => (into, position) => buffer.copy(into, 0, position);

/**
 * The same for a recording, whose pieces are put right before they are written:
 * whatever happens to it, what is in the file is good. `init` is the file's init
 * segment and `saved` what `state()` said when an earlier run stopped.
 *
 * `fix(piece, start, broken)` changes the piece in place; `start` is how much the
 * file held before it. Nothing is moved before the first break, as in closeGaps().
 */
export function createLiveClock(init, saved = null) {
	let broken = saved?.broken ?? false;
	let lost = saved?.lost ?? false;
	let clock = null;
	try {
		clock = follow(tracksOf(moovIn(movieBoxes(reader(init), 0, init.length))), saved ?? {});
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		lost = true;
	}
	return {
		fix(piece, start, afterBreak = false) {
			broken ||= afterBreak;
			if (lost) return;
			try {
				const change = clock.piece(movieBoxes(reader(piece), 0, piece.length), start, { move: broken });
				if (change) for (const { at: where, bytes } of change.writes) bytes.copy(piece, where);
				else lost = true;
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				lost = true;
			}
		},
		state: () => ({ broken, lost, ...clock?.state() }),
	};
}
