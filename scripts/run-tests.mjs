// What `npm test` runs: `node --test` with a default per-test timeout, so a
// test that hangs fails with its name instead of stalling the run until CI
// cancels it. Arguments are passed through (`npm test -- --test-name-pattern x`).
//
// --test-timeout arrived in Node 20.11 and 21.2; older versions refuse to start
// with it. Rather than compare version numbers, ask the running node whether it
// accepts each flag and leave out the ones it does not. Node 20 and 22 apply the
// timeout to each test file as a whole, Node 24 to each test; the slowest file
// takes about 20 s, so the limit is generous either way.
//
// No path argument on purpose: with one, the runner's file discovery differs
// across Node versions. That discovery also picks up any file named test.mjs,
// test-*.mjs or *-test.mjs anywhere in the tree, which is why this one is not
// called that: as scripts/test.mjs it ran itself recursively and hung Node 18.
import { spawn, spawnSync } from 'node:child_process';

const TIMEOUT_MS = 60_000;
const RUN_LIMIT_MS = Number(process.env.ANY_DL_TEST_RUN_LIMIT_MS) || 10 * 60_000;

const accepts = (flag) => spawnSync(process.execPath, [flag, '-e', ''], { stdio: 'ignore' }).status === 0;
// A timed-out test can leave a timer, socket or child behind that keeps its
// file's process alive, and the runner then waits for it for ever (seen on
// Node 24). --test-force-exit ends the file once its tests are done; it
// arrived in Node 20.14 and 22.
const flags = [`--test-timeout=${TIMEOUT_MS}`, '--test-force-exit'].filter(accepts);

const child = spawn(process.execPath, ['--test', ...flags, ...process.argv.slice(2)], { stdio: 'inherit' });

// The last resort, and the only guard on Node 18: the whole suite takes well
// under a minute, so a run still going after this long is stuck.
const watchdog = setTimeout(() => {
	process.stderr.write(`\nnpm test: still running after ${RUN_LIMIT_MS / 60_000} minutes, stopping it.\n`);
	child.kill('SIGKILL');
}, RUN_LIMIT_MS);
watchdog.unref();

// Ctrl+C reaches the runner directly through the terminal; this process only
// has to outlive it and report how it ended. A SIGTERM sent to this process
// alone is passed on, so the runner is never left behind.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));

child.on('close', (code, signal) => {
	process.exitCode = code ?? (signal ? 1 : 0);
});
