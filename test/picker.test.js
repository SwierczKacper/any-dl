import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUNNER = 'scripts/picker-runner.mjs';

// The VOD and clip pickers only engage when stdin and stderr are TTYs, so a
// plain pipe would skip exactly the code under test. script(1) gives us a real
// pty. The runner replaces the network, so nothing here reaches a site.
const HAS_PTY =
	process.platform === 'linux' && spawnSync('script', ['--version'], { stdio: 'ignore' }).status === 0;
const SKIP = HAS_PTY ? false : 'requires a Linux pty via script(1)';

/** Run the CLI under a pty, type `keystrokes`, and return its exit code and output. */
function runPicker(args, keystrokes) {
	return new Promise((resolve, reject) => {
		const child = spawn('script', ['-qec', `node ${RUNNER} ${args}`, '/dev/null'], {
			cwd: ROOT,
			env: { ...process.env, ANY_DL_PROVIDER: '' },
		});

		let output = '';
		child.stdout.on('data', (chunk) => {
			output += chunk;
		});
		child.on('error', reject);
		child.on('close', () => {
			const code = /EXIT=(\d+)/.exec(output)?.[1];
			resolve({ code: code == null ? null : Number(code), output });
		});

		// Typed only once the picker is on screen: a key that arrives earlier is
		// read by nothing, and the run would wait for one that never comes.
		let typed = false;
		child.stdout.on('data', () => {
			if (typed || !/Select a (VOD|clip)/.test(output)) return;
			typed = true;
			child.stdin.write(keystrokes);
			child.stdin.end();
		});
	});
}

test('q in the VOD picker exits 130, like the site and quality pickers', { skip: SKIP, timeout: 30_000 }, async () => {
	const { code, output } = await runPicker('twitch somechannel', 'q');
	assert.match(output, /Select a VOD/);
	assert.match(output, /A stream/);
	assert.equal(code, 130);
});

test('q in the clip picker exits 130 as well', { skip: SKIP, timeout: 30_000 }, async () => {
	const { code, output } = await runPicker('twitch somechannel --clips', 'q');
	assert.match(output, /Select a clip/);
	assert.equal(code, 130);
});

test('--list still exits 0: printing the listing is the whole job', { timeout: 30_000 }, () => {
	// No picker is involved, so no pty is needed either.
	const result = spawnSync(process.execPath, [RUNNER, 'twitch', 'somechannel', '--list'], {
		cwd: ROOT,
		encoding: 'utf8',
		env: { ...process.env, ANY_DL_PROVIDER: '' },
	});
	assert.match(result.stdout, /A stream/);
	assert.match(result.stdout, /EXIT=0/);
});
