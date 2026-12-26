import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/**
 * The tags this tool writes into every MP4 (title, artist = channel, date,
 * comment = the source link, description = the stretch of the video it holds
 * and keywords = its quality, see stretch.js), read straight out of the file's
 * boxes, with no ffmpeg or ffprobe.
 *
 * Only box headers and two small boxes are ever read. The top level is walked
 * header by header until `moov` turns up — at the front with faststart, at the
 * very end without it, after gigabytes of `mdat` that are stepped over, never
 * read. Inside `moov` the track boxes, which hold the sample tables and are the
 * bulk of it, are stepped over too; only `mvhd` (the duration) and `udta` (the
 * tags) are read. A multi-hour VOD costs a few hundred bytes.
 *
 * Anything unexpected — not an MP4, a box running past the end, a file still
 * being written and so without a `moov` yet — gives null rather than throwing:
 * a file that cannot be read is simply not recognised.
 */

// More than any real file has; a guard against a corrupt size looping forever.
const MAX_BOXES = 4096;
// udta holds a handful of short strings. Anything bigger is not ours to read.
const MAX_UDTA = 1024 * 1024;

const TAG_NAMES = {
	'\u00a9nam': 'title',
	'\u00a9ART': 'artist',
	'\u00a9day': 'date',
	'\u00a9cmt': 'comment',
	desc: 'description',
	keyw: 'keywords',
};

/**
 * `{ title, artist, date, comment, description, keywords, durationSec, bytesRead }`
 * for the file at `path`, any tag missing being null; null when the file is not a
 * readable MP4.
 */
export function readMp4Tags(path) {
	let fd;
	try {
		fd = openSync(path, 'r');
	} catch {
		return null;
	}
	const reader = { fd, size: 0, bytesRead: 0 };
	try {
		reader.size = fstatSync(fd).size;
		const moov = findBox(reader, 0, reader.size, 'moov');
		if (!moov) return null;
		return { ...readMoov(reader, moov), bytesRead: reader.bytesRead };
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

function read(reader, offset, length) {
	const buffer = Buffer.alloc(length);
	let filled = 0;
	while (filled < length) {
		const n = readSync(reader.fd, buffer, filled, length - filled, offset + filled);
		if (n === 0) break;
		filled += n;
	}
	reader.bytesRead += filled;
	return filled === length ? buffer : null;
}

/** The box header at `offset`: `{ type, start, body, end }`, or null past `limit`. */
function boxAt(reader, offset, limit) {
	if (offset + 8 > limit) return null;
	const head = read(reader, offset, Math.min(16, limit - offset));
	if (!head) return null;
	let size = head.readUInt32BE(0);
	const type = head.toString('latin1', 4, 8);
	let headerSize = 8;
	if (size === 1) {
		if (head.length < 16) return null;
		size = Number(head.readBigUInt64BE(8));
		headerSize = 16;
	} else if (size === 0) {
		// "Runs to the end of the file", which only the last box may say.
		size = limit - offset;
	}
	if (size < headerSize || offset + size > limit) return null;
	return { type, start: offset, body: offset + headerSize, end: offset + size };
}

function findBox(reader, from, limit, type) {
	let offset = from;
	for (let i = 0; i < MAX_BOXES; i++) {
		const box = boxAt(reader, offset, limit);
		if (!box) return null;
		if (box.type === type) return box;
		offset = box.end;
	}
	return null;
}

function readMoov(reader, moov) {
	const result = { title: null, artist: null, date: null, comment: null, description: null, keywords: null, durationSec: null };
	let offset = moov.body;
	for (let i = 0; i < MAX_BOXES; i++) {
		const box = boxAt(reader, offset, moov.end);
		if (!box) break;
		if (box.type === 'mvhd') {
			result.durationSec = parseMvhd(read(reader, box.body, Math.min(box.end - box.body, 32)));
		} else if (box.type === 'udta' && box.end - box.body <= MAX_UDTA) {
			const udta = read(reader, box.body, box.end - box.body);
			if (udta) Object.assign(result, parseUdta(udta));
		}
		offset = box.end;
	}
	return result;
}

/**
 * The tracks of a finished MP4, `[{ type: 'vide' | 'soun' | …, seconds }]`, or
 * null when it cannot be read. For checking that a file holds what it should:
 * ffmpeg exits 0 whether or not it does. The seconds are those that are played,
 * without what an edit list leaves out before a cut: ffmpeg 4.4 leaves that out of
 * the track's own length as well, newer versions do not.
 */
export function readMp4Tracks(path) {
	let fd;
	try {
		fd = openSync(path, 'r');
	} catch {
		return null;
	}
	const reader = { fd, size: 0, bytesRead: 0 };
	const childrenOf = (box) => {
		const list = [];
		for (let offset = box.body; list.length < MAX_BOXES; offset = list.at(-1).end) {
			const child = boxAt(reader, offset, box.end);
			if (!child) break;
			list.push(child);
		}
		return list;
	};
	try {
		reader.size = fstatSync(fd).size;
		const moov = findBox(reader, 0, reader.size, 'moov');
		if (!moov) return null;
		const boxes = childrenOf(moov);
		const movie = boxes.find((box) => box.type === 'mvhd');
		const timescale = movie ? timescaleOf(read(reader, movie.body, Math.min(movie.end - movie.body, 32))) : null;
		return boxes
			.filter((box) => box.type === 'trak')
			.map((trak) => {
				const mdia = childrenOf(trak).find((box) => box.type === 'mdia');
				const edts = childrenOf(trak).find((box) => box.type === 'edts');
				const elst = edts && childrenOf(edts).find((box) => box.type === 'elst');
				const edits = elst && elst.end - elst.body <= MAX_UDTA ? read(reader, elst.body, elst.end - elst.body) : null;
				const parts = mdia ? childrenOf(mdia) : [];
				const header = parts.find((box) => box.type === 'mdhd');
				const handler = parts.find((box) => box.type === 'hdlr');
				return {
					type: handler ? (read(reader, handler.body + 8, 4)?.toString('latin1') ?? null) : null,
					// Begins like the movie header: versions, dates, timescale, duration.
					seconds: editedSeconds(edits, timescale) ?? (header ? parseMvhd(read(reader, header.body, Math.min(header.end - header.body, 32))) : null),
				};
			});
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/** Call `visit(type, bodyStart, bodyEnd)` for each box between `start` and `end` of a buffer. */
export function walkBoxes(buffer, start, end, visit) {
	let offset = start;
	while (offset + 8 <= end) {
		let size = buffer.readUInt32BE(offset);
		const type = buffer.toString('latin1', offset + 4, offset + 8);
		let header = 8;
		if (size === 1) {
			if (offset + 16 > end) return;
			size = Number(buffer.readBigUInt64BE(offset + 8));
			header = 16;
		} else if (size === 0) {
			size = end - offset;
		}
		if (size < header) return;
		visit(type, offset + header, Math.min(offset + size, end));
		offset += size;
	}
}

/** The timescale in a movie header, or null. */
function timescaleOf(body) {
	return (body?.length >= 24 && body.readUInt32BE(body[0] === 1 ? 20 : 12)) || null;
}

/** How much of a track an edit list has played, in seconds; null without one. */
function editedSeconds(body, timescale) {
	if (!body || body.length < 8 || !timescale) return null;
	const long = body[0] === 1;
	const step = long ? 20 : 12;
	let units = 0;
	for (let at = 8, left = body.readUInt32BE(4); left > 0 && at + step <= body.length; at += step, left -= 1) {
		const mediaTime = long ? Number(body.readBigInt64BE(at + 8)) : body.readInt32BE(at + 4);
		// A media time of -1 is a wait before the track begins, not part of it.
		if (mediaTime >= 0) units += long ? Number(body.readBigUInt64BE(at)) : body.readUInt32BE(at);
	}
	return units > 0 ? units / timescale : null;
}

/** Seconds from a movie header, version 0 or 1. Exported for testing. */
export function parseMvhd(body) {
	if (!body || body.length < 20) return null;
	const version = body[0];
	let timescale;
	let duration;
	if (version === 1) {
		if (body.length < 32) return null;
		timescale = body.readUInt32BE(20);
		duration = Number(body.readBigUInt64BE(24));
	} else {
		timescale = body.readUInt32BE(12);
		duration = body.readUInt32BE(16);
	}
	return timescale > 0 ? duration / timescale : null;
}

/** The children of a box held in memory: `[{ type, body }]`. */
function children(buffer, from = 0) {
	const list = [];
	let offset = from;
	while (offset + 8 <= buffer.length && list.length < MAX_BOXES) {
		let size = buffer.readUInt32BE(offset);
		let headerSize = 8;
		if (size === 1) {
			if (offset + 16 > buffer.length) break;
			size = Number(buffer.readBigUInt64BE(offset + 8));
			headerSize = 16;
		} else if (size === 0) {
			size = buffer.length - offset;
		}
		if (size < headerSize || offset + size > buffer.length) break;
		list.push({
			type: buffer.toString('latin1', offset + 4, offset + 8),
			body: buffer.subarray(offset + headerSize, offset + size),
		});
		offset += size;
	}
	return list;
}

/**
 * The tags in a `udta` body. ffmpeg's mp4 muxer writes them iTunes-style, as
 * udta/meta/ilst/<tag>/data; QuickTime-style files keep them as udta/<tag>
 * holding the text directly. Both are read. Exported for testing.
 */
export function parseUdta(udta) {
	const tags = {};
	for (const box of children(udta)) {
		if (box.type === 'meta') {
			// A full box (four bytes of version and flags) in MP4, a plain one in
			// QuickTime: the first child's type says which.
			const plain = box.body.length >= 8 && box.body.toString('latin1', 4, 8) === 'hdlr';
			const ilst = children(box.body, plain ? 0 : 4).find((child) => child.type === 'ilst');
			if (!ilst) continue;
			for (const item of children(ilst.body)) {
				const name = TAG_NAMES[item.type];
				if (!name || tags[name] != null) continue;
				const data = children(item.body).find((child) => child.type === 'data');
				// data: 4 bytes of type, 4 of locale, then the value; type 1 is UTF-8.
				if (data && data.body.length >= 8 && data.body.readUInt32BE(0) === 1) {
					tags[name] = data.body.toString('utf8', 8);
				}
			}
		} else if (TAG_NAMES[box.type] && box.body.length >= 4 && tags[TAG_NAMES[box.type]] == null) {
			// QuickTime text: a 2-byte length and a 2-byte language, then the text.
			const length = box.body.readUInt16BE(0);
			tags[TAG_NAMES[box.type]] = box.body.toString('utf8', 4, 4 + length);
		}
	}
	return tags;
}
