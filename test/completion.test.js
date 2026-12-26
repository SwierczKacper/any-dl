import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { COMPLETION_SHELLS, HELP_TEXT, OPTIONS, parseArgs } from '../src/args.js';
import { allFlags, completionScript, qualityWords, siteWords, valuesFor } from '../src/completion.js';
import { PROVIDERS } from '../src/providers/index.js';

const BIN = fileURLToPath(new URL('../bin/any-dl.js', import.meta.url));
const POSIX_SHELLS = COMPLETION_SHELLS.filter((shell) => shell !== 'powershell');

function hasShell(shell) {
	return spawnSync(shell, ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
}

/**
 * Why a shell's checks cannot run here, or false when they can. On Windows the
 * "bash" on PATH is the WSL launcher or Git Bash: neither reads the Windows
 * temp paths these tests hand it, and PowerShell is where completion is used
 * there; it has tests of its own below.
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
	assert.throws(() => completionScript('tcsh'));
});

test('parseArgs accepts --completion with a known shell only', () => {
	assert.equal(parseArgs(['--completion', 'zsh']).completion, 'zsh');
	assert.equal(parseArgs(['--completion=fish']).completion, 'fish');
	assert.equal(parseArgs(['--completion', 'powershell']).completion, 'powershell');
	assert.equal(parseArgs(['x']).completion, null);
	assert.throws(() => parseArgs(['--completion', 'tcsh']), /must be one of: bash, zsh, fish, powershell/);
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

for (const shell of POSIX_SHELLS) {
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
			env: { PATH: process.env.PATH, ANY_DL_DIR: join(dir, 'library'), XDG_STATE_HOME: join(dir, 'state') },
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
	const env = { PATH: process.env.PATH, HOME: cwd, XDG_STATE_HOME: join(cwd, 'state') };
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

for (const shell of POSIX_SHELLS) {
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

/**
 * Drives zsh's real completion system: an interactive zsh in a pseudo-terminal
 * types the line and a Tab, and a compadd wrapper logs what it is handed.
 * Ctrl+U and an echo afterwards say when the Tab has been dealt with.
 */
const ZSH_HARNESS = String.raw`
zmodload zsh/zpty
zpty -b z zsh -f -i
zpty -w z "PS1='' PS2='' RPS1=''; fpath=($1:q \$fpath); autoload -Uz compinit; compinit -u -D"
zpty -w z "compadd() { builtin compadd \"\$@\"; print -rl -- '<<' \"\$@\" '>>' >> $3:q }"
zpty -w z "echo RE''ADY"
zpty -r z line '*READY*'
zpty -n -w z "$2"$'\t'
zpty -w z $'\C-u'"echo DO''NE"
zpty -r z line '*DONE*'
zpty -d z
cat -- $3
`;

/** The words a compadd call took after its "-", i.e. the matches it added. */
function zshMatches(log) {
	const words = [];
	for (const block of log.split('<<\n').slice(1)) {
		const args = block.split('\n>>')[0].split('\n');
		const dash = args.lastIndexOf('-');
		if (dash !== -1) words.push(...args.slice(dash + 1));
	}
	return words;
}

/**
 * What Tab offers at the end of `any-dl <words> `, asked of the shell's real
 * completion entry point: _any_dl for bash, the completion system for zsh,
 * `complete -C` for fish.
 */
function completeLine(shell, file, dir, words, extraEnv = {}) {
	const env = { PATH: process.env.PATH, HOME: dir, XDG_STATE_HOME: join(dir, 'state'), TERM: 'xterm', ...extraEnv };
	const cwd = join(dir, 'cwd');
	const line = `any-dl ${words.join(' ')} `;
	let result;
	if (shell === 'bash') {
		// readline makes "=" a word of its own.
		const bashWords = ['any-dl', ...words.flatMap((word) => word.replace(/^(--[\w-]+)=/, '$1\n=\n').split('\n')), ''];
		const harness = [
			'source "$1"; shift',
			'COMP_WORDS=("$@"); COMP_CWORD=$((${#COMP_WORDS[@]} - 1)); COMPREPLY=(); _any_dl',
			'printf "%s\\n" "${COMPREPLY[@]}"',
		].join('\n');
		result = spawnSync('bash', ['--norc', '--noprofile', '-c', harness, 'bash', file, ...bashWords], { encoding: 'utf8', env, cwd });
	} else if (shell === 'zsh') {
		const fpath = join(dir, 'fpath');
		mkdirSync(fpath, { recursive: true });
		writeFileSync(join(fpath, '_any-dl'), completionScript('zsh'));
		const harness = join(dir, 'harness.zsh');
		writeFileSync(harness, ZSH_HARNESS);
		const log = join(dir, `zsh-${Math.random().toString(36).slice(2)}.log`);
		result = spawnSync('zsh', ['-f', harness, fpath, line, log], { encoding: 'utf8', env, cwd, timeout: 30_000 });
		result.stdout = zshMatches(result.stdout ?? '').join('\n');
	} else {
		result = spawnSync('fish', ['--no-config', '-c', 'source $argv[1]; complete -C $argv[2]', file, line], { encoding: 'utf8', env, cwd });
		result.stdout = result.stdout.replace(/\t.*$/gm, '');
	}
	assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
	return result.stdout.split('\n').filter(Boolean).sort();
}

/** channelFixture, plus a history file naming one channel per site and junk. */
function historyFixture(dir) {
	const paths = channelFixture(dir);
	mkdirSync(join(dir, 'state', 'any-dl'), { recursive: true });
	writeFileSync(join(dir, 'state', 'any-dl', 'channels'), 'kick histchan\ntwitch twchan\nkick two words\n\n');
	return paths;
}

for (const shell of POSIX_SHELLS) {
	test(`the ${shell} script follows --dir on the line and reads the history file`, { skip: shellSkip(shell) }, () => {
		withScript(shell, (file, dir) => {
			const { library } = historyFixture(dir);
			// Nothing on the line: the current directory's files, and the history for the site.
			assert.deepEqual(completeLine(shell, file, dir, ['kick']), ['herechan', 'histchan']);
			assert.deepEqual(completeLine(shell, file, dir, ['twitch']), ['herechan', 'twchan']);
			// A --dir typed earlier replaces the current directory, folders included.
			assert.deepEqual(completeLine(shell, file, dir, ['kick', '-d', library]), [...FROM_LIBRARY, 'histchan'].sort());
			assert.deepEqual(completeLine(shell, file, dir, ['-d', library, 'kick']), [...FROM_LIBRARY, 'histchan'].sort());
			assert.deepEqual(completeLine(shell, file, dir, ['twitch', '--dir=~/library']), [...FROM_LIBRARY, 'twchan'].sort());
			// ... and $ANY_DL_DIR too.
			assert.deepEqual(
				completeLine(shell, file, dir, ['kick', '--dir', library], { ANY_DL_DIR: join(dir, 'cwd') }),
				[...FROM_LIBRARY, 'histchan'].sort()
			);
			// Turned off, the history is not read either.
			assert.deepEqual(completeLine(shell, file, dir, ['kick'], { ANY_DL_NO_HISTORY: '1' }), ['herechan']);
		});
	});
}

// A channel name is whatever came before " - <date>" in a file name, and a
// Facebook page name is free text: none of it may be run as shell code on Tab.
for (const shell of POSIX_SHELLS) {
	test(`the ${shell} script never runs a file or folder name as a command`, { skip: shellSkip(shell) }, () => {
		withScript(shell, (file, dir) => {
			const { library, cwd } = channelFixture(dir);
			// Each would leave a file of that name in the current directory if run.
			writeFileSync(join(cwd, '$(touch ran-dollar) - 2026-12-01 - t.mp4'), '');
			writeFileSync(join(cwd, '`touch ran-tick` - 2026-12-01 - t.mp4'), '');
			mkdirSync(join(library, '$(touch ran-folder)'));

			const offered = completeLine(shell, file, dir, ['facebook']);
			const fromLibrary = completeLine(shell, file, dir, ['facebook', '-d', library]);

			for (const name of ['ran-dollar', 'ran-tick', 'ran-folder']) {
				assert.equal(existsSync(join(cwd, name)), false, `${shell} ran ${name}`);
			}
			if (shell === 'bash') {
				// Offered quoted, so accepting the match does not run it either.
				assert.ok(offered.includes('\\$\\(touch\\ ran-dollar\\)'), offered.join('\n'));
				assert.ok(fromLibrary.includes('\\$\\(touch\\ ran-folder\\)'), fromLibrary.join('\n'));
			} else {
				assert.ok(offered.includes('$(touch ran-dollar)'), offered.join('\n'));
				assert.ok(fromLibrary.includes('$(touch ran-folder)'), fromLibrary.join('\n'));
			}
		});
	});
}

/**
 * What PowerShell itself offers for each line, asked through TabExpansion2, the
 * function behind the Tab key. All lines go to one process, which takes
 * seconds to start; answers come back through a file, because 5.1 prints in
 * the console's code page. Strict mode is on, as a profile may have it.
 */
const POWERSHELL_HARNESS = String.raw`
param($Script, $Questions, $Answers, $Cwd)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Get-Content -Raw -LiteralPath $Script | Invoke-Expression
Set-Location -LiteralPath $Cwd
$found = foreach ($question in (ConvertFrom-Json ([IO.File]::ReadAllText($Questions)))) {
	$env:ANY_DL_DIR = $question.anyDlDir
	$env:ANY_DL_NO_HISTORY = $question.noHistory
	$result = TabExpansion2 -inputScript $question.line -cursorColumn $question.line.Length
	@{ words = @($result.CompletionMatches | ForEach-Object { $_.CompletionText }) }
}
[IO.File]::WriteAllText($Answers, (ConvertTo-Json -Depth 4 -InputObject @($found)))
`;

function askPowershell(command, dir, questions) {
	const paths = ['harness.ps1', 'any-dl.ps1', 'questions.json', 'answers.json'].map((name) => join(dir, name));
	const [harness, script, asked, answers] = paths;
	writeFileSync(harness, POWERSHELL_HARNESS);
	writeFileSync(script, completionScript('powershell'));
	writeFileSync(asked, JSON.stringify(questions.map((question) => ({ anyDlDir: '', noHistory: '', ...question }))));
	const result = spawnSync(
		command,
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness, script, asked, answers, join(dir, 'cwd')],
		{
			encoding: 'utf8',
			// The whole environment: on Windows PowerShell does not start without it.
			env: { ...process.env, HOME: dir, LOCALAPPDATA: join(dir, 'state'), XDG_STATE_HOME: join(dir, 'state') },
			timeout: 60_000,
		}
	);
	assert.equal(result.status, 0, `${command}: ${result.stderr}`);
	return JSON.parse(readFileSync(answers, 'utf8')).map((answer) => answer.words);
}

for (const command of process.platform === 'win32' ? ['powershell', 'pwsh'] : ['pwsh']) {
	const skip = spawnSync(command, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status !== 0 && `${command} is not installed`;

	test(`the PowerShell script completes options, values, sites and channels in ${command}`, { skip }, () => {
		withScript('powershell', (_file, dir) => {
			const { library } = historyFixture(dir);
			const sep = process.platform === 'win32' ? '\\' : '/';
			const expected = [
				['any-dl ', siteWords()],
				['any-dl --prog', ['--progress']],
				['any-dl --progress ', ['auto', 'json', 'none']],
				['any-dl -q 72', ['720p60', '720p30']],
				['any-dl --quality=1', ['--quality=1080p60', '--quality=160p30']],
				['any-dl kick somechannel --provider ', siteWords()],
				['any-dl --dir=s', [`--dir=.${sep}src`]],
				['any-dl --output her', [`'.${sep}herechan - 2026-12-03 - t.mp4'`]],
				['any-dl kick ', ['herechan', 'histchan']],
				['any-dl twitch ', ['herechan', 'twchan']],
				['any-dl --yes kick HI', ['histchan']],
				['Get-Date; any-dl kick hi', ['histchan']],
				[`any-dl kick -d '${library}' `, [...FROM_LIBRARY, 'histchan'].sort()],
				[`any-dl --dir="${library}" twitch `, [...FROM_LIBRARY, 'twchan'].sort()],
				['any-dl kick ', [...FROM_LIBRARY, 'histchan'].sort(), { anyDlDir: library }],
				['any-dl kick ', ['herechan'], { noHistory: '1' }],
			];
			// Windows PowerShell takes its home from elsewhere than the environment.
			if (process.platform !== 'win32') expected.push(['any-dl kick -d ~/library file', ['filechan']]);

			const answers = askPowershell(command, dir, expected.map(([line, , more]) => ({ line, ...more })));
			expected.forEach(([line, words], index) => assert.deepEqual(answers[index], words, line));
		});
	});

	test(`the PowerShell script quotes a file or folder name rather than running it in ${command}`, { skip }, () => {
		withScript('powershell', (_file, dir) => {
			const { library, cwd } = channelFixture(dir);
			writeFileSync(join(cwd, '$(New-Item ran-dollar) - 2026-12-01 - t.mp4'), '');
			// PowerShell ends a quoted string at a curly apostrophe as well.
			writeFileSync(join(cwd, "it's; \u2019x - 2026-12-01 - t.mp4"), '');
			// Passed on by any-dl.cmd, this would start a second command.
			writeFileSync(join(cwd, 'a&b - 2026-12-01 - t.mp4'), '');
			mkdirSync(join(library, '$(New-Item ran-folder)'));

			const [offered, quoted, fromLibrary] = askPowershell(command, dir, [
				{ line: 'any-dl facebook ' },
				{ line: "any-dl facebook 'it" },
				{ line: 'any-dl facebook ', anyDlDir: library },
			]);
			const apostrophes = "'it''s; \u2019\u2019x'";
			assert.deepEqual([...offered].sort(), ["'$(New-Item ran-dollar)'", apostrophes, 'herechan'].sort());
			assert.deepEqual(quoted, [apostrophes]);
			assert.ok(fromLibrary.includes("'$(New-Item ran-folder)'"), fromLibrary.join('\n'));
			assert.equal(existsSync(join(cwd, 'ran-dollar')), false);
			assert.equal(existsSync(join(cwd, 'ran-folder')), false);
		});
	});
}

test('the PowerShell script is plain ASCII, which 5.1 reads right in any code page', () => {
	assert.match(completionScript('powershell'), /^[\t\n\x20-\x7e]+$/);
});

test('any-dl --completion prints the script on stdout and exits 0', () => {
	const result = spawnSync(process.execPath, [BIN, '--completion', 'zsh'], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.stdout.startsWith('#compdef any-dl\n'));
	assert.equal(result.stderr, '');
});
