#!/usr/bin/env node
import net from 'node:net';
import { run } from '../src/cli.js';
import { c, error } from '../src/ui.js';

// Node 20 tries IPv6 and IPv4 in turn and gives each attempt 250 ms. On a busy
// link — an upload running alongside, say — round trips swing to half a second,
// every attempt times out, and fetch fails with nothing more than "fetch failed"
// on every request. A longer attempt window costs nothing when the link is idle.
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
	net.setDefaultAutoSelectFamilyAttemptTimeout(2500);
}

// Whoever read the output has gone (`| head`, a panel that was restarted). That is
// no reason to drop a download half way, or to answer with a stack trace.
for (const stream of [process.stdout, process.stderr]) {
	stream.on('error', (err) => {
		if (err.code !== 'EPIPE') throw err;
	});
}

try {
	process.exitCode = await run(process.argv.slice(2));
} catch (err) {
	if (err?.name === 'UserFacingError') {
		error(err.message);
		if (err.hint) process.stderr.write(`  ${c.gray(err.hint)}\n`);
	} else {
		error(err?.stack ?? String(err));
	}
	process.exitCode = 1;
}
