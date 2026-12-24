import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { COMPLETION_SHELLS, HELP_TEXT, OPTIONS, parseArgs } from '../src/args.js';
import { allFlags, completionScript, qualityWords, siteWords, valuesFor } from '../src/completion.js';
import { PROVIDERS } from '../src/providers/index.js';

const BIN = fileURLToPath(new URL('../bin/any-dl.js', import.meta.url));

function hasShell(shell) {
	return spawnSync(shell, ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
}

/**
 * Why a shell's checks cannot run here, or false when they can. On Windows the
 * "bash" on PATH is the WSL launcher or Git Bash: neither reads the Windows
 * temp paths these tests hand it, and none of the three shells is where
 * completion is used there.
 */
function shellSkip(shell) {
	if (process.platform === 'win32') return `${shell} completion is not checked on Windows`;
	return !hasShell(shell) && `${shell} is not installed`;
}

function withScript(shell, fn) {
	const dir = mkdtempSync(join(tmpdir(), 'any-dl-completion-'));
	try {
		const file = join(dir, `any-dl.${shell}`);
		writeFileSync(file, completionScript(shell));
		return fn(file, dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('every shell named by --completion has a script', () => {
	for (const shell of COMPLETION_SHELLS) {
		assert.ok(completionScript(shell).length > 0, shell);
	}
	assert.throws(() => completionScript('powershell'));
});

test('parseArgs accepts --completion with a known shell only', () => {
	assert.equal(parseArgs(['--completion', 'zsh']).completion, 'zsh');
	assert.equal(parseArgs(['--completion=fish']).completion, 'fish');
	assert.equal(parseArgs(['x']).completion, null);
	assert.throws(() => parseArgs(['--completion', 'tcsh']), /must be one of: bash, zsh, fish/);
	assert.throws(() => parseArgs(['--completion']), /needs a value/);
});

test('parseArgs derives flags and short names from the option table', () => {
	for (const option of OPTIONS) {
		if (!option.short) continue;
		const argv = option.value ? ['x', option.short, 'auto'] : ['x', option.short];
		// Only checks that the short name is known; values are validated elsewhere.
		try {
			parseArgs(argv);
		} catch (err) {
			assert.doesNotMatch(err.message, /Unknown option/, option.short);
		}
	}
	assert.throws(() => parseArgs(['x', '--json=yes']), /does not take a value/);
});

test('--help lists every option in the table, and nothing that is not in it', () => {
	const known = new Set(allFlags());
	for (const flag of known) {
		assert.match(HELP_TEXT, new RegExp(`(^|[\\s,])${flag}(?=[\\s,=]|$)`, 'm'), `${flag} missing from --help`);
	}
	const options = HELP_TEXT.slice(HELP_TEXT.indexOf('\nOptions\n'), HELP_TEXT.indexOf('\nEnvironment\n'));
	const mentioned = options.match(/^\s+(-\w, )?--[\w-]+/gm).map((line) => line.trim().split(', ').pop());
	for (const flag of mentioned) assert.ok(known.has(flag), `${flag} is in --help but not in OPTIONS`);
});

test('fixed values come from the code that defines them', () => {
	const byName = Object.fromEntries(OPTIONS.map((option) => [option.name, option]));
	assert.deepEqual(valuesFor(byName['--provider']).words, PROVIDERS.map((provider) => provider.key));
	assert.deepEqual(valuesFor(byName['--progress']).words, ['auto', 'json', 'none']);
	assert.deepEqual(valuesFor(byName['--completion']).words, COMPLETION_SHELLS);
	assert.equal(valuesFor(byName['--output']).kind, 'file');
	assert.equal(valuesFor(byName['--dir']).kind, 'directory');
	assert.ok(qualityWords().includes('best'));
	assert.ok(qualityWords().includes('1080p60'));
});

test('each script mentions every flag and every fixed value', () => {
	for (const shell of COMPLETION_SHELLS) {
		const script = completionScript(shell);
		for (const option of OPTIONS) {
			const spellings =
				shell === 'fish'
					? [`-l ${option.name.slice(2)}`, ...(option.short ? [`-s ${option.short.slice(1)}`] : [])]
					: allFlags([option]);
			for (const spelling of spellings) assert.ok(script.includes(spelling), `${shell}: ${spelling}`);
			for (const word of valuesFor(option).words ?? []) {
				assert.ok(script.includes(word), `${shell}: ${option.name} value ${word}`);
			}
		}
		for (const site of siteWords()) assert.ok(script.includes(site), `${shell}: site ${site}`);
	}
});

test('a newly registered site is completed without touching the generator', () => {
	const providers = [...PROVIDERS, { key: 'example', label: 'Example' }];
	for (const shell of COMPLETION_SHELLS) {
		assert.ok(completionScript(shell, { providers }).includes('example'), shell);
	}
});

for (const shell of COMPLETION_SHELLS) {
	test(`the ${shell} script parses`, { skip: shellSkip(shell) }, () => {
		withScript(shell, (file) => {
			const result = spawnSync(shell, ['-n', file], { encoding: 'utf8' });
			assert.equal(result.status, 0, result.stderr);
		});
	});
}

test('the bash script completes flags, values, sites and channels', { skip: shellSkip('bash') }, () => {
	withScript('bash', (file, dir) => {
		mkdirSync(join(dir, 'library', 'somechannel'), { recursive: true });
		// Called the way readline calls it: COMP_WORDS and COMP_CWORD set, reply read back.
		const harness = [
			'source "$1"',
			't() { COMP_WORDS=("$@"); COMP_CWORD=$((${#COMP_WORDS[@]} - 1)); COMPREPLY=(); _any_dl; echo "${COMPREPLY[*]}"; }',
			't any-dl ""',
			't any-dl --prog',
			't any-dl --progress ""',
			't any-dl -q 72',
			't any-dl --quality = 1',
			't any-dl kick ""',
			't any-dl somechannel ""',
			't any-dl --provider ""',
		].join('\n');
		const result = spawnSync('bash', ['--norc', '--noprofile', '-c', harness, 'bash', file], {
			encoding: 'utf8',
			env: { PATH: process.env.PATH, ANY_DL_DIR: join(dir, 'library') },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.stdout.trimEnd().split('\n'), [
			siteWords().join(' '),
			'--progress',
			'auto json none',
			'720p60 720p30',
			'1080p60 160p30',
			'somechannel',
			'',
			siteWords().join(' '),
		]);
	});
});

/**
 * A folder of what downloads leave behind: a --channel-dir folder, files under
 * the default name (one a --split part, one with a date in its title too), and
 * files that are not downloads at all. Plus a second directory standing in for
 * the current one, used when ANY_DL_DIR is not set.
 */
function channelFixture(dir) {
	const library = join(dir, 'library');
	const cwd = join(dir, 'cwd');
	mkdirSync(join(library, 'folderchan'), { recursive: true });
	mkdirSync(join(cwd, 'src'), { recursive: true });
	for (const name of [
		'filechan - 2026-12-01 - Some title.mp4',
		'filechan - 2026-12-02 - Another one - part 03.mp4',
		'under_score - 2026-11-30 - Recap of 2026-01-01.mp4',
		'random.mp4',
		'notes - 2026-12-01 - not a video.txt',
	]) {
		writeFileSync(join(library, name), '');
	}
	writeFileSync(join(cwd, 'herechan - 2026-12-03 - t.mp4'), '');
	return { library, cwd };
}

// Folders come from $ANY_DL_DIR only; files from the output directory.
const FROM_LIBRARY = ['filechan', 'folderchan', 'under_score'];
const FROM_CWD = ['herechan'];

/** Run one shell's channel listing, with ANY_DL_DIR set or (null) unset. */
function listChannels(shell, file, { anyDlDir, cwd }) {
	const env = { PATH: process.env.PATH, HOME: cwd };
	if (anyDlDir) env.ANY_DL_DIR = anyDlDir;
	const command = {
		bash: ['bash', ['--norc', '--noprofile', '-c', 'source "$1"; _any_dl_channels', 'bash', file]],
		zsh: ['zsh', ['-f', '-c', 'compdef() { :; }; source "$1"; _any_dl_channel_names', 'zsh', file]],
		fish: ['fish', ['--no-config', '-c', 'source $argv[1]; __any_dl_channels', file]],
	}[shell];
	const result = spawnSync(command[0], command[1], { encoding: 'utf8', env, cwd });
	assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
	return result.stdout.split('\n').filter(Boolean).sort();
}

for (const shell of COMPLETION_SHELLS) {
	test(`the ${shell} script offers channels from folders and from default file names`, { skip: shellSkip(shell) }, () => {
		withScript(shell, (file, dir) => {
			const { library, cwd } = channelFixture(dir);
			assert.deepEqual(listChannels(shell, file, { anyDlDir: library, cwd }), FROM_LIBRARY);
			// Unset, the output directory is the current one, and its folders are not channels.
			assert.deepEqual(listChannels(shell, file, { anyDlDir: null, cwd }), FROM_CWD);
			assert.deepEqual(listChannels(shell, file, { anyDlDir: join(dir, 'missing'), cwd }), []);
		});
	});
}

test('any-dl --completion prints the script on stdout and exits 0', () => {
	const result = spawnSync(process.execPath, [BIN, '--completion', 'zsh'], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.stdout.startsWith('#compdef any-dl\n'));
	assert.equal(result.stderr, '');
});
