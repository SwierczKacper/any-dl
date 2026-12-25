/**
 * A deterministic sample of stream titles for test/naming.test.js: ASCII,
 * Polish, emoji, Cyrillic and CJK, with and without trailing chat commands and
 * chapter titles. fixtures/naming/legacy-names.json holds what each case was
 * named before file names were capped in bytes, as a short hash per name plus
 * that name's length in bytes, so the test can prove that every name which fit
 * then is still exactly the same.
 */
export function namingSample(count = 800) {
	let seed = 20261225;
	// mulberry32
	const rand = () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pick = (list) => list[Math.floor(rand() * list.length)];

	const WORDS = {
		ascii: ['GTA', 'VI', 'stream', 'ranked', 'grind', 'day', '42', 'chill', 'NEW', 'update', 'w/', 'chat', 'Minecraft', 'speedrun', 'any%', 'WR', 'attempts', 'late-night', 'co-op', 'finale', '#1', '(part 2)', '[EN]', 'just', 'chatting', '|', '-', 'LIVE', 'react', 'drops', 'ON'],
		polish: ['żółć', 'Gęślą', 'jaźń', 'ŁÓDŹ', 'wieczorne', 'granie', 'zabawa', 'Kraków', 'świąteczny', 'odcinek', 'nowość', 'pierwszy', 'raz', 'ćwiczenia', 'źródło', 'Śląsk', 'dzień', 'się', 'gramy'],
		cyrillic: ['стрим', 'Привет', 'игра', 'вечер', 'финал', 'новый'],
		cjk: ['配信', '雑談', 'ゲーム実況', '今日も', '初見', '大会'],
		emoji: ['🎮', '🔥', '😂', '👀', '🏆', '💀', '🇵🇱', '👨‍👩‍👧', '❤️', '✨', '🚀', '🤡', '🍕'],
		commands: ['!sklep', '!skins', '!holy', '!discord', '!yt', '!merch'],
	};
	const CHANNELS = ['xqc', 'Overpow', 'grubby', 'mistrzu_ło', 'adinross', 'a_very_long_channel_name_x', 'kai'];
	const DATES = ['2026-08-07T17:28:32+00:00', '2026-12-01 03:04:05', null];

	function title() {
		const mode = pick(['ascii', 'ascii', 'polish', 'emoji', 'emoji', 'mixed', 'cyrillic', 'cjk']);
		const length = 1 + Math.floor(rand() * 26);
		const words = [];
		for (let i = 0; i < length; i += 1) {
			if (mode === 'mixed') words.push(pick(WORDS[pick(['ascii', 'polish', 'emoji', 'cyrillic'])]));
			else if (mode === 'emoji') words.push(rand() < 0.4 ? pick(WORDS.emoji) : pick(WORDS.ascii));
			else words.push(pick(WORDS[mode]));
		}
		if (rand() < 0.3) for (let i = 0; i < 3; i += 1) words.push(pick(WORDS.commands));
		return words.join(rand() < 0.15 ? '' : ' ');
	}

	const cases = [];
	for (let i = 0; i < count; i += 1) {
		const media = { channel: pick(CHANNELS), startTime: pick(DATES), title: title(), id: String(1000000 + i), kind: 'vod' };
		const chapter = rand() < 0.5 ? title() : null;
		cases.push({ media, chapter });
	}
	return cases;
}
