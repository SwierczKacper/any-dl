// Helper for network-faults.test.js: fetches a run of stand-in segments into a
// file, so the test can kill the process at a moment of its choosing — a crash
// part way through a segment — and check what it left behind.
//
//   node scripts/segments-runner.mjs <base url> <segment count> <target>
import { downloadSegments } from '../src/downloader.js';

const [base, count, target] = process.argv.slice(2);

const segments = Array.from({ length: Number(count) }, (_, index) => ({
	index,
	url: `${base}/${index}.ts`,
	seconds: 10,
	start: index * 10,
}));

await downloadSegments({ segments, target, concurrency: 1 });
