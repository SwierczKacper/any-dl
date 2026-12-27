import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { acquireLock } from '../src/lock.js';
import { UserFacingError } from '../src/util.js';

async function scratch() {
	return mkdtemp(join(tmpdir(), 'any-dl-lock-'));
}

test('a lock is taken and given back', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		const lock = await acquireLock(target);

		assert.equal(existsSync(`${target}.lock`), true);
		const held = JSON.parse(await readFile(`${target}.lock`, 'utf8'));
		assert.equal(held.pid, process.pid);

		await lock.release();
		assert.equal(existsSync(`${target}.lock`), false);

		// Releasing twice is not an error: the exit handler may have been there first.
		await lock.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a second run on the same output is refused', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		const first = await acquireLock(target);
		try {
			// This process is alive, so the lock it wrote is genuinely held.
			await assert.rejects(() => acquireLock(target), UserFacingError);
		} finally {
			await first.release();
		}

		// Once it is released the next run gets in.
		const second = await acquireLock(target);
		await second.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a lock left by a crashed run is not inherited', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		// A pid that cannot be running: above every platform's maximum.
		await writeFile(`${target}.lock`, JSON.stringify({ pid: 0x7fffffff, startedAt: '2026-01-01T00:00:00.000Z' }));

		const lock = await acquireLock(target);
		const held = JSON.parse(await readFile(`${target}.lock`, 'utf8'));
		assert.equal(held.pid, process.pid, 'the dead owner should have been replaced');
		await lock.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('an unreadable lock file does not block a run forever', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		// Half-written, or written by an older version: there is no owner to respect.
		await writeFile(`${target}.lock`, 'not json');

		const lock = await acquireLock(target);
		await lock.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a process that exits without releasing still gives its lock back', async () => {
	const { spawnSync } = await import('node:child_process');
	const lockModule = new URL('../src/lock.js', import.meta.url).href;
	const directory = await scratch();
	try {
		// process.exit() mid-download, and a crash: neither reaches the finally
		// that releases the lock, and either would otherwise block every later run.
		for (const ending of ['process.exit(3)', "throw new Error('boom')"]) {
			const target = join(directory, 'stream.mp4');
			const code = [
				`const { acquireLock } = await import(${JSON.stringify(lockModule)});`,
				`await acquireLock(${JSON.stringify(target)});`,
				`if (!(await import('node:fs')).existsSync(${JSON.stringify(`${target}.lock`)})) process.exit(9);`,
				ending,
			].join('\n');
			const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { stdio: 'pipe' });
			assert.notEqual(child.status, 9, 'the child should have held the lock');
			assert.notEqual(child.status, 0);
			assert.equal(existsSync(`${target}.lock`), false, `left behind after ${ending}`);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('two different outputs lock independently', async () => {
	const directory = await scratch();
	try {
		const one = await acquireLock(join(directory, 'one.mp4'));
		const two = await acquireLock(join(directory, 'two.mp4'));
		await one.release();
		await two.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a lock that is still being written is not taken for a leftover', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		await writeFile(`${target}.lock`, '');
		// The parent is a process that is certainly running.
		setTimeout(() => writeFile(`${target}.lock`, JSON.stringify({ pid: process.ppid })), 50);
		await assert.rejects(() => acquireLock(target), /already writing to this file/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a leftover lock with our own pid, as in a restarted container, is replaced', async () => {
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		await writeFile(`${target}.lock`, JSON.stringify({ pid: process.pid }));
		const lock = await acquireLock(target);
		await assert.rejects(() => acquireLock(target), UserFacingError);
		await lock.release();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a lock of another machine, or container, counts for as long as it is touched', async () => {
	const { utimes } = await import('node:fs/promises');
	const directory = await scratch();
	const watching = { watchFor: 600, lookEvery: 20 };
	try {
		const target = join(directory, 'stream.mp4');
		const other = { pid: process.pid, host: 'not-this-one', id: 'theirs' };
		await writeFile(`${target}.lock`, JSON.stringify(other));
		// Its clock is an hour behind; what counts is that the time moves.
		let at = Date.now() - 3_600_000;
		const touching = setInterval(() => utimes(`${target}.lock`, new Date(at), new Date((at += 1000))), 50);
		const said = [];
		await assert.rejects(() => acquireLock(target, { ...watching, onWait: (text) => said.push(text) }), /already writing to this file/);
		assert.equal(said.length, 1);
		clearInterval(touching);
		await new Promise((resolve) => setTimeout(resolve, 50));

		// Nobody touches it any more, though its clock is an hour ahead.
		await utimes(`${target}.lock`, new Date(), new Date(Date.now() + 3_600_000));
		const lock = await acquireLock(target, watching);

		// Taken over in turn, say while this computer slept: no longer ours to remove.
		await writeFile(`${target}.lock`, JSON.stringify(other));
		await lock.release();
		assert.equal(JSON.parse(await readFile(`${target}.lock`, 'utf8')).id, 'theirs');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a leftover lock from elsewhere is watched once, then gone', async () => {
	const { lockedByAnother } = await import('../src/lock.js');
	const directory = await scratch();
	try {
		const target = join(directory, 'stream.mp4');
		await writeFile(`${target}.lock`, JSON.stringify({ pid: 1, host: 'not-this-one', id: 'theirs' }));
		const said = [];
		const watching = { watchFor: 60, lookEvery: 20, onWait: (text) => said.push(text) };
		assert.equal(await lockedByAnother(target, watching), false);
		assert.equal(await lockedByAnother(target, watching), false);
		assert.equal(said.length, 1);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
