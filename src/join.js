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
const MAX_HEADER = 1024 * 1024;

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
 * saying "skip this".
 *
 * The file is a partial download that a later run compares with the site's, so
 * the name is put back. A run killed in between only has the sound fetched again.
 */
export function hideFragmentIndex(path) {
	const rename = (at, name) => {
		const fd = openSync(path, 'r+');
		try {
			writeSync(fd, Buffer.from(name, 'latin1'), 0, 4, at);
		} finally {
			closeSync(fd);
		}
	};
	const buffer = Buffer.alloc(MAX_HEADER);
	const fd = openSync(path, 'r');
	let length;
	try {
		length = readSync(fd, buffer, 0, buffer.length, 0);
	} finally {
		closeSync(fd);
	}
	const { delayed, indexAt } = fragmentedHeader(buffer.subarray(0, length));
	if (!delayed || indexAt == null) return null;
	rename(indexAt, 'free');
	return () => rename(indexAt, 'sidx');
}
