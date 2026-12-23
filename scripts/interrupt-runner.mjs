// Helper for interrupt.test.js: downloads one stand-in VOD from a local server,
// so the test can send SIGINT at a moment of its choosing and look at what the
// process printed and left behind. Nothing here talks to a real site.
//
//   node scripts/interrupt-runner.mjs <master playlist url> <output dir> [--split 1m]
import { parseArgs } from '../src/args.js';
import { downloadMedia } from '../src/cli.js';

const [masterUrl, dir, ...rest] = process.argv.slice(2);

const provider = {
	key: 'test',
	label: 'Test',
	webUrl: () => 'https://example.invalid/videos/interrupt',
};

const media = {
	kind: 'vod',
	id: 'interrupt',
	title: 'Interrupt',
	channel: 'tester',
	startTime: '2026-12-01T00:00:00Z',
	durationSec: 120,
	views: 0,
	category: null,
	masterUrl,
};

const options = parseArgs(['interrupt', '--yes', '--progress', 'none', '--dir', dir, ...rest]);
const result = await downloadMedia(media, provider, options, { from: null, to: null });
process.exitCode = result.code;
