/** Fragmented MP4 made by hand, for tests: enough of one to carry its clocks. */
import { box } from './tagged-mp4.mjs';

export const words = (...values) => {
	const buffer = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => buffer.writeUInt32BE(value, i * 4));
	return buffer;
};
export const trak = (id, timescale, type) =>
	box('trak', box('tkhd', words(0, 0, 0, id)), box('mdia', box('mdhd', words(0, 0, 0, timescale, 0)), box('hdlr', words(0, 0), Buffer.from(type, 'latin1'))));

// Picture at 1000 ticks a second, its lengths said once; sound at 48000, each its own.
export const INIT = Buffer.concat([
	box('ftyp', Buffer.from('iso6')),
	box('moov', trak(1, 1000, 'vide'), trak(2, 48000, 'soun'), box('mvex', box('trex', words(0, 1, 1, 500, 0, 0)), box('trex', words(0, 2, 1, 0, 0, 0)))),
]);

/** Two seconds of both tracks, beginning at `at` seconds. */
export function fragment(at, { wide = true, soundLate = 0 } = {}) {
	const tfdt = (ticks) => {
		if (!wide) return box('tfdt', words(0, ticks));
		const body = Buffer.alloc(12);
		body[0] = 1;
		body.writeBigUInt64BE(BigInt(ticks), 4);
		return box('tfdt', body);
	};
	return Buffer.concat([
		box(
			'moof',
			box('mfhd', words(0, 1)),
			box('traf', box('tfhd', words(0, 1)), tfdt(Math.round(at * 1000)), box('trun', words(0, 4))),
			box('traf', box('tfhd', words(0, 2)), tfdt(Math.round((at + soundLate) * 48000)), box('trun', words(0x301, 2, 0, 48000, 7, 48000, 7)))
		),
		box('mdat', Buffer.from('pictures')),
	]);
}

/** Where each fragment's two tracks say they begin, in seconds. */
export function clocks(buffer) {
	const found = [];
	for (let i = buffer.indexOf('tfdt'); i !== -1; i = buffer.indexOf('tfdt', i + 4)) {
		found.push((buffer[i + 4] === 1 ? Number(buffer.readBigUInt64BE(i + 8)) : buffer.readUInt32BE(i + 8)) / (found.length % 2 ? 48000 : 1000));
	}
	return Array.from({ length: found.length / 2 }, (_, i) => [found[i * 2], found[i * 2 + 1]]);
}
