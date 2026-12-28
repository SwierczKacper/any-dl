import readline from 'node:readline';
// The promise-returning question() lives here; the callback-style one in
// node:readline returns undefined.
import { createInterface } from 'node:readline/promises';
import { c } from './ui.js';

export function isInteractive() {
	return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

function terminalWidth() {
	return process.stderr.columns || 80;
}

// Chinese, Japanese and Korean characters and emoji take two columns.
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f/u;
const NO_WIDTH = /^[\p{M}\p{Cf}\p{Cc}]+$/u;
const graphemes = new Intl.Segmenter();

const columnsOf = (character) => (NO_WIDTH.test(character) ? 0 : WIDE.test(character) ? 2 : 1);

const COLOUR_CODE = /(\x1b\[[\d;]*m)/;

/**
 * Cut a string so a rendered line never wraps. Only line breaks and tabs are
 * flattened — runs of spaces are load-bearing, since callers use them to align
 * columns. Colour codes take no columns and are all kept, so that whatever is
 * switched on before the cut is switched off after it.
 */
export function fit(text, reserved = 4) {
	const max = Math.max(20, terminalWidth() - reserved);
	const flat = String(text).replace(/[\r\n\t]+/g, ' ');
	let columns = 0;
	let short = '';
	for (const [i, text] of flat.split(COLOUR_CODE).entries()) {
		if (i % 2 === 1) {
			short += text;
			continue;
		}
		if (columns > max) continue;
		for (const { segment } of graphemes.segment(text)) {
			columns += columnsOf(segment);
			if (columns < max) short += segment;
			if (columns <= max) continue;
			short += '…';
			break;
		}
	}
	return columns > max ? short : flat;
}

/**
 * Arrow-key list picker rendered on stderr.
 *
 * Resolves with the chosen choice's `value`, or null if the user cancels.
 *
 * `actions` adds single-key shortcuts alongside the list — each is
 * `{ key, hint, value }`, and pressing it resolves with that `value` instead of
 * a choice. The picker itself stays ignorant of what they mean; the caller
 * compares the result against whatever sentinel it passed in.
 */
export function select({ message, choices, pageSize = 8, actions = [] }) {
	if (choices.length === 0) return Promise.resolve(null);
	if (!isInteractive()) {
		return Promise.reject(new Error('An interactive terminal is required to choose from a list.'));
	}

	return new Promise((resolve) => {
		const out = process.stderr;
		let index = 0;
		let offset = 0;
		let renderedLines = 0;

		readline.emitKeypressEvents(process.stdin);
		process.stdin.setRawMode(true);
		process.stdin.resume();
		out.write('\x1b[?25l'); // hide cursor

		const finish = (value) => {
			process.stdin.off('keypress', onKeypress);
			process.stdin.setRawMode(false);
			process.stdin.pause();
			clear();
			out.write('\x1b[?25h'); // show cursor
			resolve(value);
		};

		const clear = () => {
			if (renderedLines === 0) return;
			readline.moveCursor(out, 0, -renderedLines);
			readline.cursorTo(out, 0);
			readline.clearScreenDown(out);
			renderedLines = 0;
		};

		const render = () => {
			clear();

			if (index < offset) offset = index;
			if (index >= offset + pageSize) offset = index - pageSize + 1;

			const hints = ['↑/↓ move', 'Enter select', ...actions.map((action) => action.hint), 'q quit'];
			const lines = [fit(`${c.cyan('?')} ${c.bold(message)} ${c.gray(`— ${hints.join(', ')}`)}`, 1)];

			choices.slice(offset, offset + pageSize).forEach((choice, i) => {
				const active = offset + i === index;
				const label = fit(choice.name, 6);
				lines.push(active ? `${c.cyan('❯')} ${c.cyan(label)}` : `  ${label}`);
				if (active && choice.description) lines.push(`    ${c.gray(fit(choice.description, 8))}`);
			});

			if (choices.length > pageSize) {
				lines.push(c.gray(`  ${index + 1}/${choices.length}`));
			}

			out.write(`${lines.join('\n')}\n`);
			renderedLines = lines.length;
		};

		const onKeypress = (_str, key) => {
			if (!key) return;

			if ((key.ctrl && key.name === 'c') || key.name === 'escape' || key.name === 'q') {
				finish(null);
				return;
			}
			if (key.name === 'return' || key.name === 'enter') {
				finish(choices[index].value);
				return;
			}

			// Checked before navigation, so a shortcut cannot collide with j/k.
			const action = actions.find((candidate) => candidate.key === key.name);
			if (action) {
				finish(action.value);
				return;
			}

			if (key.name === 'up' || key.name === 'k') index = (index - 1 + choices.length) % choices.length;
			else if (key.name === 'down' || key.name === 'j') index = (index + 1) % choices.length;
			else if (key.name === 'pageup') index = Math.max(0, index - pageSize);
			else if (key.name === 'pagedown') index = Math.min(choices.length - 1, index + pageSize);
			else if (key.name === 'home') index = 0;
			else if (key.name === 'end') index = choices.length - 1;
			else return;

			render();
		};

		process.stdin.on('keypress', onKeypress);
		render();
	});
}

/** Free-text question. Returns null when there is no TTY, on Ctrl+C or Ctrl+D, or for an empty answer. */
export async function input({ message }) {
	if (!isInteractive()) return null;

	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		// Ctrl+C and Ctrl+D close the prompt and leave the question unanswered for
		// ever, which Node ends with an exit code of its own.
		const closed = new Promise((resolve) => rl.once('close', () => resolve(null)));
		const answer = await Promise.race([rl.question(`${c.cyan('?')} ${c.bold(message)}: `), closed]);
		return answer?.trim() || null;
	} finally {
		rl.close();
	}
}

/**
 * Yes/no question answered by a single keypress — y, n, or Enter for the
 * default. No Enter needed after the letter.
 *
 * Returns the default when stdin is not a TTY, so piped and scripted runs
 * behave exactly as before.
 */
export function confirm({ message, defaultValue = true }) {
	if (!isInteractive()) return Promise.resolve(defaultValue);

	return new Promise((resolve) => {
		const out = process.stderr;
		const suffix = defaultValue ? 'Y/n' : 'y/N';
		out.write(`${c.cyan('?')} ${c.bold(message)} ${c.gray(`(${suffix})`)} `);

		readline.emitKeypressEvents(process.stdin);
		process.stdin.setRawMode(true);
		process.stdin.resume();

		const finish = (value) => {
			process.stdin.off('keypress', onKeypress);
			process.stdin.setRawMode(false);
			process.stdin.pause();
			// Echo the answer, since raw mode does not.
			out.write(`${value ? 'y' : 'n'}\n`);
			resolve(value);
		};

		const onKeypress = (_str, key) => {
			if (!key) return;

			// Raw mode swallows Ctrl+C, so treat it as a refusal ourselves.
			// Escape is deliberately not handled: readline cannot tell a lone ESC
			// from the start of an arrow-key sequence, so it never fires on its own.
			if (key.ctrl && key.name === 'c') return finish(false);
			if (key.name === 'y') return finish(true);
			if (key.name === 'n') return finish(false);
			if (key.name === 'return' || key.name === 'enter') return finish(defaultValue);
			// Anything else: keep waiting rather than guessing.
		};

		process.stdin.on('keypress', onKeypress);
	});
}
