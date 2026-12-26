import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../scripts/interrupt-runner.mjs', import.meta.url));

const MASTER = [
	'#EXTM3U',
	'#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,FRAME-RATE=30.000',
	'media.m3u8',
	'',
].join('\n');

/**
 * Run the stand-in download against a local server that answers the master
 * playlist at once and then never answers the media playlist — the moment a
 * part is "still being looked up". SIGINT is sent as soon as that request
 * arrives, which is exactly where the process used to die without a word and
 * leave its lock behind.
 */
async function interruptDuringLookup(extraArgs) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-interrupt-'));
	const held = [];
	let child;

	const server = createServer((request, response) => {
		if (request.url === '/master.m3u8') {
			response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
			response.end(MASTER);
			return;
		}
		// Held open: the lookup is in progress for as long as the test wants.
		held.push(response);
		child.kill('SIGINT');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();

	try {
		child = spawn(process.execPath, [RUNNER, `http://127.0.0.1:${port}/master.m3u8`, dir, ...extraArgs], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stderr = '';
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.stdout.resume();

		const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
		const [code, signal] = await new Promise((resolve) => child.on('close', (...args) => resolve(args)));
		clearTimeout(timer);

		return { code, signal, stderr, files: readdirSync(dir) };
	} finally {
		for (const response of held) response.destroy();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
}

// Windows has no signals to send: kill('SIGINT') ends the child outright, the
// way SIGKILL would, so the handler under test never gets to run. A real Ctrl+C
// in a Windows console does reach Node as SIGINT; it just cannot be sent from here.
const NO_SIGINT = process.platform === 'win32' && 'a child cannot be sent SIGINT on Windows';

test('Ctrl+C while a --split part is being looked up says which part and releases the lock', { skip: NO_SIGINT }, async () => {
	const { code, signal, stderr, files } = await interruptDuringLookup(['--split', '1m']);

	assert.equal(signal, null, 'the process ends by itself rather than being killed by the signal');
	assert.equal(code, 130);
	assert.match(stderr, /Stopped during part 1 of 2\./);
	assert.match(stderr, /continues from where it stopped/);
	assert.deepEqual(files.filter((name) => name.endsWith('.lock')), []);
	// The register was written before the part started and is still there.
	assert.ok(files.some((name) => name.endsWith('.parts.json')), files.join(', '));
});

test('Ctrl+C while a single download is being looked up stops cleanly and releases the lock', { skip: NO_SIGINT }, async () => {
	const { code, signal, stderr, files } = await interruptDuringLookup([]);

	assert.equal(signal, null);
	assert.equal(code, 130);
	assert.match(stderr, /Stopped before anything was downloaded\./);
	assert.deepEqual(files.filter((name) => name.endsWith('.lock')), []);
});

test('Ctrl+C while a batch waits for Kick to stop refusing ends the batch at once', { timeout: 20_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-interrupt-'));
	const list = join(dir, 'links.txt');
	const id = '01a1fea6-0aa8-70d0-9d93-735aa4f9ee8d';
	writeFileSync(list, `https://kick.com/chan/videos/${id}\nhttps://kick.com/chan/videos/${id}\n`);

	const { run } = await import('../src/cli.js');
	const originalFetch = globalThis.fetch;
	const originalErr = process.stderr.write;
	let requests = 0;
	let stderr = '';
	globalThis.fetch = async () => {
		requests += 1;
		return new Response('{}', { status: 403 });
	};
	process.stderr.write = (text) => {
		stderr += text;
		// Said just before the wait begins; the listeners are the batch's own.
		if (/asking again in 5 s/.test(text)) setTimeout(() => process.emit('SIGINT'), 20);
		return true;
	};
	let code;
	const started = Date.now();
	try {
		code = await run(['--batch', list, '--dir', dir]);
	} finally {
		globalThis.fetch = originalFetch;
		process.stderr.write = originalErr;
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(code, 130);
	assert.equal(requests, 1);
	assert.ok(Date.now() - started < 4_000, 'the wait was cut short');
	assert.match(stderr, /Stopped before the download began/);
	assert.match(stderr, /0 failed, 1 stopped, 1 not started/);
});
