import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function sources(dir) {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return path.endsWith('.js') ? [path] : [];
	});
}

// A process.exit() reached while a test file runs ends that file at once: the
// runner counts it as passed and the tests after it never run. It also cuts off
// output still on its way to a pipe. process.exitCode has neither problem.
test('the program sets process.exitCode and never calls process.exit()', () => {
	const files = [...sources('src'), ...sources('bin')];
	assert.ok(files.length > 20, `only ${files.length} files found`);
	const found = files.filter((file) => /\bprocess\s*\.\s*(exit|reallyExit)\s*\(/.test(readFileSync(join(root, file), 'utf8')));
	assert.deepEqual(found, []);
});
