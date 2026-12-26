import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { walkBoxes } from './mp4tags.js';

/**
 * What there is to know about joining a picture and a sound that a site serves
 * as two files (Facebook's sizes above its finished MP4s).
 *
 * Both are fragmented MP4s: a `moov` with no samples in it, a `sidx` box that
 * lists the fragments with their lengths, then the fragments. ffmpeg copies the
 * two into one MP4 without touching either, but two things can go wrong without
 * a word from it: the lengths may not belong together, and up to 4.4 it places
 * the sound wrongly (see hideFragmentIndex).
 */

// The boxes before the first fragment. The index takes 12 bytes a fragment, so
// even a day of video in two-second fragments is about half of this.
export const MAX_HEADER = 1024 * 1024;

/**
 * `{ seconds, delayed, indexAt }` from the start of a fragmented MP4: how long it
 * is by its index, whether its edit list leaves something out at the start, and
 * where the index's four-letter name is. Null or false where it does not say.
 */
export function fragmentedHeader(buffer) {
	const header = { seconds: null, delayed: false, indexAt: null };
	const walk = (start, end) =>
		walkBoxes(buffer, start, end, (type, bodyStart, bodyEnd) => {
			if (type === 'moov' || type === 'trak' || type === 'edts') return walk(bodyStart, bodyEnd);
			if (type === 'elst') {
				// Version 1 has 64-bit times. A media time of -1 is an empty edit.
				const long = buffer[bodyStart] === 1;
				const at = bodyStart + 8 + (long ? 8 : 4);
				const mediaTime = long ? Number(buffer.readBigInt64BE(at)) : buffer.readInt32BE(at);
				if (mediaTime > 0) header.delayed = true;
			}
			if (type === 'sidx' && header.indexAt == null) {
				header.indexAt = bodyStart - 4;
				const timescale = buffer.readUInt32BE(bodyStart + 8);
				const counted = bodyStart + (buffer[bodyStart] === 0 ? 22 : 30);
				const count = buffer.readUInt16BE(counted);
				let duration = 0;
				for (let i = 0; i < count; i += 1) duration += buffer.readUInt32BE(counted + 2 + i * 12 + 4);
				if (timescale > 0 && duration > 0) header.seconds = duration / timescale;
			}
			return undefined;
		});
	try {
		walk(0, buffer.length);
	} catch {
		// A box that runs past what was read: keep what was found before it.
	}
	return header;
}

/**
 * Where everything is in a fragmented MP4, from its start:
 * `{ headerBytes, fragments: [{ offset, length, start, end }] }`, times in seconds
 * as they are played. Null when `buffer` does not reach the end of the index, or
 * the file is not laid out as one index followed by all the fragments.
 */
export function fragmentIndex(buffer) {
	let timescale = 0;
	let skipped = 0;
	let found = null;
	const walk = (start, end) =>
		walkBoxes(buffer, start, end, (type, bodyStart, bodyEnd) => {
			if (['moov', 'trak', 'edts', 'mdia'].includes(type)) return walk(bodyStart, bodyEnd);
			const long = buffer[bodyStart] === 1;
			if (type === 'mdhd') timescale = buffer.readUInt32BE(bodyStart + (long ? 20 : 12));
			if (type === 'elst') {
				const at = bodyStart + 8 + (long ? 8 : 4);
				skipped = Math.max(0, long ? Number(buffer.readBigInt64BE(at)) : buffer.readInt32BE(at));
			}
			// Not one that goes on past what was read, even if all it lists is there.
			if (type === 'sidx' && !found && bodyStart - 8 + buffer.readUInt32BE(bodyStart - 8) <= buffer.length) {
				const units = buffer.readUInt32BE(bodyStart + 8);
				const first = bodyStart + 12;
				let time = long ? Number(buffer.readBigUInt64BE(first)) : buffer.readUInt32BE(first);
				let offset = bodyEnd + (long ? Number(buffer.readBigUInt64BE(first + 8)) : buffer.readUInt32BE(first + 4));
				const counted = first + (long ? 18 : 10);
				const count = buffer.readUInt16BE(counted);
				const fragments = [];
				for (let i = 0, at = counted + 2; i < count; i += 1, at += 12) {
					const size = buffer.readUInt32BE(at);
					const duration = buffer.readUInt32BE(at + 4);
					// The top bit says that this is not a fragment but another index.
					if (size === 0 || size > 0x7fffffff || duration === 0) return undefined;
					fragments.push({ offset, length: size, start: time / units, end: (time + duration) / units });
					offset += size;
					time += duration;
				}
				if (units > 0 && fragments.length > 0) found = { headerBytes: bodyEnd, fragments };
			}
			return undefined;
		});
	try {
		walk(0, buffer.length);
	} catch {
		// The index runs past what was read, so nothing was found.
	}
	if (!found) return null;
	// The index counts what the edit list leaves out at the start.
	const lead = timescale > 0 ? skipped / timescale : 0;
	return { ...found, fragments: found.fragments.map((fragment) => ({ ...fragment, start: fragment.start - lead, end: fragment.end - lead })) };
}

/**
 * The fragments that hold `from` to `to`, which lie next to each other:
 * `{ offset, length, start, end }`. It starts at or before `from`, since a picture
 * can only begin with the keyframe a fragment begins with.
 */
export function fragmentsBetween({ fragments }, { from = null, to = null }) {
	// Times come from divisions, so one a hair past the edge is on it.
	const edge = 0.0005;
	let first = 0;
	while (first + 1 < fragments.length && fragments[first + 1].start <= (from ?? 0) + edge) first += 1;
	let last = first;
	while (last + 1 < fragments.length && (to == null || fragments[last + 1].start < to - edge)) last += 1;
	const { offset, start } = fragments[first];
	return { offset, length: fragments[last].offset + fragments[last].length - offset, start, end: fragments[last].end };
}

/**
 * Whether a picture and a sound of these lengths belong together. The sound of
 * a real video ends a fraction of a second away from its picture.
 */
export function lengthsMatch(pictureSec, soundSec) {
	return Math.abs(pictureSec - soundSec) <= 2 + Math.max(pictureSec, soundSec) / 1000;
}

/**
 * Keep ffmpeg from reading the fragment index of the file at `path`, and resolve
 * a function that puts it back; null when there is no need.
 *
 * AAC begins with a tenth of a second of encoder warm-up that the edit list says
 * to skip. ffmpeg 4.4 subtracts it twice from every fragment it finds through the
 * index, except the first, so the sound ran 0.1 s off from the third second on.
 * Without the index it goes by the times in the fragments, which are right; newer
 * versions read both the same. Naming the box `free` is the format's own way of
 * saying "skip this". `always` is for a file with only some of its fragments, whose
 * index points at the wrong places.
 *
 * The file is a partial download that a later run compares with the site's, so
 * the name is put back; after a run killed in between, by restoreFragmentIndex.
 */
export function hideFragmentIndex(path, { always = false } = {}) {
	const buffer = Buffer.alloc(MAX_HEADER);
	const fd = openSync(path, 'r');
	let length;
	try {
		length = readSync(fd, buffer, 0, buffer.length, 0);
	} finally {
		closeSync(fd);
	}
	const { delayed, indexAt } = fragmentedHeader(buffer.subarray(0, length));
	if (!(delayed || always) || indexAt == null) return null;
	renameBox(path, indexAt, 'free');
	return () => renameBox(path, indexAt, 'sidx');
}

function renameBox(path, at, name) {
	const fd = openSync(path, 'r+');
	try {
		writeSync(fd, Buffer.from(name, 'latin1'), 0, 4, at);
	} finally {
		closeSync(fd);
	}
}

/**
 * Put back the name that a run killed while joining left hidden in the partial at
 * `path`. `head` is the start of the same file as the site has it; a partial that
 * differs from it in anything else is left for the caller to find out.
 */
export function restoreFragmentIndex(path, head) {
	const { indexAt } = fragmentedHeader(head);
	if (indexAt == null) return;
	const name = Buffer.alloc(4);
	const fd = openSync(path, 'r');
	try {
		readSync(fd, name, 0, 4, indexAt);
	} finally {
		closeSync(fd);
	}
	if (name.toString('latin1') === 'free') renameBox(path, indexAt, 'sidx');
}
