import { rmSync } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';

import { UserFacingError } from './util.js';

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
 * So the output is locked for the length of a run. The lock is advisory and
 * local; it exists to catch the accident of starting the same command twice,
 * not to arbitrate between machines sharing a directory over a network.
 */

const STALE_RETRY_DELAY_MS = 50;
// A lock is made first and filled in a moment later. One that says nothing is
// looked at again after this long before it is taken for a leftover.
const HALF_WRITTEN_DELAY_MS = 250;

// The locks this process holds itself. A container gives every run the same pid,
// so a lock with our pid that is not among them was left by an earlier run.
const held = new Set();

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

/** Whether the run a lock names is still going, this one included. */
function isHeld(holder, path) {
	if (holder?.pid === process.pid) return held.has(path);
	return holder != null && isRunning(holder.pid);
}

/** Whether another process, still running, holds the lock for this output. */
export async function lockedByAnother(outputPath) {
	const holder = await readHolder(lockPathFor(outputPath));
	return holder != null && holder.pid !== process.pid && isRunning(holder.pid);
}

async function writeLock(path) {
	const handle = await open(path, 'wx');
	try {
		await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
	} finally {
		await handle.close();
	}
}

/**
 * Take the lock for one output, or explain who holds it.
 *
 * Resolves to a `release()` that is safe to call more than once. A lock left by
 * a crashed run is removed rather than inherited: the pid in it is checked, and
 * a dead owner has no claim.
 */
export async function acquireLock(outputPath) {
	const path = lockPathFor(outputPath);

	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await writeLock(path);
			break;
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;

			let holder = await readHolder(path);
			if (!holder) {
				await pause(HALF_WRITTEN_DELAY_MS);
				holder = await readHolder(path);
			}
			if (isHeld(holder, path)) {
				throw new UserFacingError(
					`Another download is already writing to this file (process ${holder.pid}).`,
					'Wait for it to finish, or use --output to write somewhere else. Two runs on one file corrupt each other.'
				);
			}

			// Nobody is home. Clear it and try once more; if that race is lost, the
			// second attempt throws EEXIST with a live pid and says so properly.
			await rm(path, { force: true });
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
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		held.delete(path);
		await rm(path, { force: true });
	};

	// A lock outliving its process would block every later run, so it goes on the
	// way out too — including the paths that never reach the finally in cli.js.
	const onExit = () => {
		if (!released) {
			released = true;
			try {
				// Synchronous on purpose: an exit handler gets no event loop turns.
				rmSync(path, { force: true });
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
