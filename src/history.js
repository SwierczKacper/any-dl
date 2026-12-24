import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/**
 * The channels looked up before, kept so Tab can offer them without asking a
 * site. One line per channel, "<site> <channel>", oldest first; nothing else
 * is stored — no titles, links or times. The completion scripts in
 * completion.js read the same file, so its place and shape are shared with
 * them: change one, change both.
 *
 * Recording is a convenience and must never cost a download: every failure
 * here is swallowed. Set ANY_DL_NO_HISTORY to turn it off, which also stops
 * completion from reading the file.
 */

export const HISTORY_LIMIT = 500;

// What a channel name looks like on the sites this reads: Twitch logins and
// Kick slugs are letters, digits, "_" and "-". Anything else — a provider's
// fallback, a stray link — is not worth remembering and would break the
// one-line-per-channel format.
const CHANNEL = /^[a-z0-9_-]{1,100}$/;
const SITE = /^[a-z0-9]{1,30}$/;

/**
 * Off when ANY_DL_NO_HISTORY is set to anything but "0". Also off under
 * `node --test`, which sets NODE_TEST_CONTEXT in every test process and its
 * children, so the suite never writes to the real file of whoever runs it.
 */
export function historyDisabled(env = process.env) {
	const value = env.ANY_DL_NO_HISTORY;
	if (value !== undefined && value !== '' && value !== '0') return true;
	return Boolean(env.NODE_TEST_CONTEXT);
}

/** Where the file lives: the platform's place for state an app keeps. */
export function historyPath({ env = process.env, platform = process.platform, home = homedir() } = {}) {
	if (platform === 'win32') {
		return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'any-dl', 'channels');
	}
	if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'any-dl', 'channels');
	// The XDG spec says a relative value is to be ignored.
	const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, '.local', 'state');
	return join(state, 'any-dl', 'channels');
}

/** The entries in a history file's text, oldest first, malformed lines dropped. */
export function parseHistory(text) {
	const entries = [];
	for (const line of text.split(/\r?\n/)) {
		const [site, channel, extra] = line.trim().split(' ');
		if (extra === undefined && SITE.test(site ?? '') && CHANNEL.test(channel ?? '')) entries.push({ site, channel });
	}
	return entries;
}

export function readHistory(path) {
	try {
		return parseHistory(readFileSync(path, 'utf8'));
	} catch {
		return [];
	}
}

/**
 * The list with one channel added as the newest: an earlier line for it is
 * dropped rather than kept twice, and only the newest `limit` survive.
 */
export function addToHistory(entries, site, channel, limit = HISTORY_LIMIT) {
	const kept = entries.filter((entry) => entry.site !== site || entry.channel !== channel);
	kept.push({ site, channel });
	return kept.slice(-limit);
}

/**
 * Write the text to a temporary file next to the target and rename it over
 * the target, so a reader — a Tab press, another run — sees the old list or
 * the new one, never half of either.
 */
export function writeAtomically(path, text, fs = { writeFileSync, renameSync, rmSync }) {
	const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		fs.writeFileSync(temporary, text);
		fs.renameSync(temporary, path);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

/**
 * Remember that a channel was looked up. Returns true when the file was
 * written, false when there was nothing to do or it could not be — never
 * throws. Two runs finishing at the same instant can lose one of their two
 * additions; for a list of suggestions that is fine.
 */
export function rememberChannel(site, channel, { env = process.env, platform = process.platform, home } = {}) {
	try {
		if (historyDisabled(env) || typeof site !== 'string' || typeof channel !== 'string') return false;
		const name = channel.toLowerCase();
		// A provider falls back to its own key when a response names no channel.
		if (!SITE.test(site) || !CHANNEL.test(name) || name === site) return false;
		const path = historyPath({ env, platform, home: home ?? homedir() });
		const entries = readHistory(path);
		const last = entries[entries.length - 1];
		// --all and a batch record the same channel once per item.
		if (last && last.site === site && last.channel === name) return false;
		mkdirSync(dirname(path), { recursive: true });
		const next = addToHistory(entries, site, name);
		writeAtomically(path, next.map((entry) => `${entry.site} ${entry.channel}\n`).join(''));
		return true;
	} catch {
		return false;
	}
}
