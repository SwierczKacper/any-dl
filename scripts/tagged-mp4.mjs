// The smallest file src/mp4tags.js reads: an MP4 with a length and tags, no
// video. Laid out as ffmpeg writes it (moov/mvhd and moov/udta/meta/ilst), for
// the tests that need files of many lengths with many different tags.
const ATOMS = { title: '\u00a9nam', artist: '\u00a9ART', date: '\u00a9day', comment: '\u00a9cmt', description: 'desc', keywords: 'keyw' };

export const box = (type, ...bodies) => {
	const body = Buffer.concat(bodies);
	const head = Buffer.alloc(8);
	head.writeUInt32BE(8 + body.length, 0);
	head.write(type, 4, 'latin1');
	return Buffer.concat([head, body]);
};

const track = (type, seconds) => {
	const mdhd = Buffer.alloc(24);
	mdhd.writeUInt32BE(1000, 12);
	mdhd.writeUInt32BE(Math.round(seconds * 1000), 16);
	return box('trak', box('mdia', box('mdhd', mdhd), box('hdlr', Buffer.alloc(8), Buffer.from(type, 'latin1'), Buffer.alloc(13))));
};

/** `tracks` is optional: `{ vide: seconds, soun: seconds }`. */
export function taggedMp4({ durationSec, tracks = {}, ...tags }) {
	const mvhd = Buffer.alloc(100);
	mvhd.writeUInt32BE(1000, 12);
	mvhd.writeUInt32BE(Math.round(durationSec * 1000), 16);
	const items = Object.entries(tags)
		.filter(([name, value]) => ATOMS[name] && value != null)
		.map(([name, value]) => box(ATOMS[name], box('data', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(value, 'utf8'))));
	const meta = box('meta', Buffer.alloc(4), box('hdlr', Buffer.alloc(25)), box('ilst', ...items));
	return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0isommp41', 'latin1')), box('mdat'), box('moov', box('mvhd', mvhd), ...Object.entries(tracks).map(([type, seconds]) => track(type, seconds)), box('udta', meta))]);
}
