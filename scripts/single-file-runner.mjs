// Helper for single-file.test.js: fetches one stand-in MP4 in ranges, so the
// test can kill the process at a moment of its choosing and check what it left.
//
//   node scripts/single-file-runner.mjs <url> <target> <owner> <piece bytes>
import { downloadFile } from '../src/single-file.js';

const [url, target, owner, pieceBytes] = process.argv.slice(2);

await downloadFile({ url, target, owner, pieceBytes: Number(pieceBytes), durationSec: 100, concurrency: 1 });
