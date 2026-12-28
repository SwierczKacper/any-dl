import { randomUUID } from 'node:crypto';
import { readFileSync, readlinkSync, rmSync } from 'node:fs';
import { open, readFile, rm, utimes } from 'node:fs/promises';
import { hostname } from 'node:os';

import { unusablePath, UserFacingError } from './util.js';

/**
 * One writer per download.
 *
 * Two runs against the same output destroy each other quietly. They share the
 * `.part` file, the resume state and the parts register, and the last one to
 * write any of them wins: one run truncates the pieces the other is still
 * remuxing, ffmpeg reads a short file, exits 0, and the register records a part
 * that is missing half an hour of video. That happened — the register said
 * 01:21:31 and the file held 00:48:58 — and nothing in the output suggested it.
 *
 * So the output is locked for the length of a run. The lock is advisory: it
 * exists to catch the accident of starting the same command twice, also from
 * another container or computer that has the folder.
 */

const STALE_RETRY_DELAY_MS = 50;
// A lock is made first and filled in a moment later. One that says nothing is
// looked at again after this long before it is taken for a leftover.
const HALF_WRITTEN_DELAY_MS = 250;

// The locks this process holds itself. A lock from this machine with our pid that
// is not among them was left by an earlier run that had the same one.
const held = new Set();

// A pid means nothing on another machine, and every container is one: each gives
// its runs the same few numbers. A run therefore touches its lock every so often,
// and one from elsewhere is watched for longer than that before it is taken for a
// leftover. Watched rather than dated: the two clocks may be minutes apart.
const TOUCH_EVERY_MS = 10_000;
const WATCH_FOR_MS = 35_000;
const LOOK_EVERY_MS = 1000;

// Where a pid of ours means something. Containers can share a host name, but not
// the space their pids are counted in.
const MACHINE = (() => {
	try {
		return `${hostname()} ${readlinkSync('/proc/self/ns/pid')}`;
	} catch {
		return hostname();
	}
})();

// Pids begin again at every start of the computer, so after a power cut the one in
// a lock may be anything by now. Linux names each start; elsewhere only the pid is left.
const BOOT = (() => {
	try {
		return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
	} catch {
		return null;
	}
})();

// Locks that lockedByAnother() has found to be leftovers.
const leftovers = new Map();

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lockPathFor(outputPath) {
	return `${outputPath}.lock`;
}

/** Whether a process is still there to own the lock. Signal 0 only tests. */
function isRunning(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means it exists but belongs to someone else, which still counts.
		return error.code === 'EPERM';
	}
}

async function readHolder(path) {
	try {
		return JSON.parse(await readFile(path, 'utf8'));
	} catch {
		// Unreadable or half-written: treat it as a leftover rather than refusing
		// to run forever because of a corrupt byte.
		return null;
	}
}

/** When a lock was last touched. Opened for it: a network folder may answer a plain stat() from memory. */
async function touchedAt(path) {
	let handle;
	try {
		handle = await open(path, 'r');
		return (await handle.stat()).mtimeMs;
	} catch {
		return null;
	} finally {
		await handle?.close();
	}
}

/** Whether a run elsewhere is still touching its lock. */
async function isTouched(path, { onWait, watchFor = WATCH_FOR_MS, lookEvery = LOOK_EVERY_MS } = {}) {
	const first = await touchedAt(path);
	onWait?.('A run on another computer, or in another container, was writing to this file. Checking whether it still is…');
	for (let waited = 0; waited < watchFor; waited += lookEvery) {
		await pause(lookEvery);
		const now = await touchedAt(path);
		if (now == null) return false;
		if (now !== first) return true;
	}
	return false;
}

/** Whether the run a lock names is still going, this one included. */
async function isHeld(holder, path, watching) {
	if (holder == null) return false;
	if (held.has(path)) return true;
	if (holder.host != null && holder.host !== MACHINE) return isTouched(path, watching);
	// From before the computer was started again: whatever has that pid now is another program.
	if (holder.boot && BOOT && holder.boot !== BOOT) return false;
	return holder.pid !== process.pid && isRunning(holder.pid);
}

/** Remove a lock found to be a leftover, unless another run has put its own there meanwhile. */
async function clearLeftover(path, holder) {
	if (JSON.stringify(await readHolder(path)) === JSON.stringify(holder)) await rm(path, { force: true });
}

/** Whether another process, still running, holds the lock for this output. */
export async function lockedByAnother(outputPath, watching = {}) {
	const path = lockPathFor(outputPath);
	if (held.has(path)) return false;
	const holder = await readHolder(path);
	// Watched once a run. Only looked at, it is not removed: its run may be asleep.
	const said = JSON.stringify(holder);
	if (leftovers.get(path) === said) return false;
	if (await isHeld(holder, path, watching)) return true;
	leftovers.set(path, said);
	return false;
}

async function writeLock(path, id) {
	const handle = await open(path, 'wx');
	try {
		await handle.writeFile(`${JSON.stringify({ pid: process.pid, host: MACHINE, boot: BOOT ?? undefined, id, startedAt: new Date().toISOString() })}\n`);
	} finally {
		await handle.close();
	}
}

/**
 * Take the lock for one output, or explain who holds it.
 *
 * Resolves to a `release()` that is safe to call more than once. A lock left by
 * a crashed run is removed rather than inherited: the pid in it is checked, and
 * a dead owner has no claim. `onWait` is told when finding that out takes a while.
 */
export async function acquireLock(outputPath, watching = {}) {
	const path = lockPathFor(outputPath);
	const id = randomUUID();

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await writeLock(path, id);
			break;
		} catch (error) {
			if (error.code !== 'EEXIST') throw unusablePath(outputPath, error) ?? error;

			let holder = await readHolder(path);
			if (!holder) {
				await pause(HALF_WRITTEN_DELAY_MS);
				holder = await readHolder(path);
			}
			if (await isHeld(holder, path, watching)) {
				throw new UserFacingError(
					`Another download is already writing to this file (process ${holder.pid}).`,
					'Wait for it to finish, or use --output to write somewhere else. Two runs on one file corrupt each other.'
				);
			}

			// Nobody is home. Clear it and try once more; if that race is lost, the
			// second attempt throws EEXIST with a live pid and says so properly.
			await clearLeftover(path, holder);
			if (attempt === 1) {
				throw new UserFacingError(
					'Could not take the lock on this file.',
					`Remove ${path} by hand if no other download is running.`
				);
			}
			await pause(STALE_RETRY_DELAY_MS);
		}
	}

	held.add(path);
	// A computer that slept may find its lock taken over; that one is not ours to
	// touch, nor to remove.
	const touching = setInterval(async () => {
		if ((await readHolder(path))?.id !== id) return;
		const now = new Date();
		await utimes(path, now, now).catch(() => {});
	}, TOUCH_EVERY_MS);
	touching.unref();
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		clearInterval(touching);
		held.delete(path);
		if ((await readHolder(path))?.id === id) await rm(path, { force: true });
	};

	// A lock outliving its process would block every later run, so it goes on the
	// way out too — including the paths that never reach the finally in cli.js.
	const onExit = () => {
		if (!released) {
			released = true;
			try {
				// Synchronous on purpose: an exit handler gets no event loop turns.
				if (JSON.parse(readFileSync(path, 'utf8')).id === id) rmSync(path, { force: true });
			} catch {
				// Nothing useful to do while exiting.
			}
		}
	};
	process.once('exit', onExit);

	return {
		path,
		release: async () => {
			process.off('exit', onExit);
			await release();
		},
	};
}
