import { CLIP_PERIODS, CLIP_SORTS, parseSince } from './batch.js';
import { validateTemplate } from './naming.js';
import { UserFacingError } from './util.js';

export const PROGRESS_MODES = ['auto', 'json', 'none'];
export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish', 'powershell'];
// How many entries a channel listing shows when --limit does not say. --all
// has no such default: it means every VOD the site still lists.
export const DEFAULT_LIST_LIMIT = 20;

/**
 * Every option the parser accepts. This is the one list: the parser's flags and
 * short names come from it, and so does --completion, which is why a flag
 * cannot be added here and forgotten in the shell scripts. A test also checks
 * that --help mentions each one, and mentions nothing that is not here.
 *
 * `value` names the argument of an option that takes one. `values` is what a
 * shell offers for it: a list, or "site", "quality", "file" or "directory",
 * which src/completion.js resolves from the code that defines them.
 */
export const OPTIONS = [
	{ name: '--quality', short: '-q', value: 'q', values: 'quality', description: 'best, worst, or an exact variant like 1080p60' },
	{ name: '--qualities', description: 'list the available qualities and sizes, then exit' },
	{ name: '--output', short: '-o', value: 'file', values: 'file', description: 'output filename' },
	{ name: '--output-template', value: 'pattern', description: 'name files from a pattern like {channel}/{date} - {title}' },
	{ name: '--dir', short: '-d', value: 'dir', values: 'directory', description: 'output directory' },
	{ name: '--channel-dir', description: 'save into a per-channel subdirectory' },
	{ name: '--provider', value: 'site', values: 'site', description: 'which site to use for a bare channel name' },
	{ name: '--from', value: 'time', description: 'start at this position, e.g. 00:12:30' },
	{ name: '--to', value: 'time', description: 'stop at this position, e.g. 01:45:00' },
	{ name: '--length', value: 'time', description: 'stop this long after --from, e.g. 90s, 15m or 00:01:30' },
	{ name: '--chapter', value: 'name', repeatable: true, description: 'only the chapter (game) whose title contains name' },
	{ name: '--clips', description: 'work on the clips of a channel instead of its VODs' },
	{ name: '--list', short: '-l', description: 'list the VODs or clips of a channel and exit' },
	{ name: '--limit', short: '-n', value: 'n', description: 'how many entries to list, or to take with --all' },
	{ name: '--all', description: 'download every VOD (or with --clips, every clip) of a channel, skipping ones already saved' },
	{ name: '--since', value: 'date', description: 'only VODs or clips from this date on (YYYY-MM-DD)' },
	{ name: '--sort', value: 'order', values: CLIP_SORTS, description: 'with --clips: views or date' },
	{ name: '--period', value: 'p', values: CLIP_PERIODS, description: 'with --clips: day, week, month or all' },
	{ name: '--min-views', value: 'n', description: 'with --clips: only clips with at least n views' },
	{ name: '--batch', short: '-a', value: 'file', values: 'file', description: 'download every link in a file, one per line (- for stdin)' },
	{ name: '--live', description: 'record what the channel is broadcasting right now' },
	{ name: '--wait', description: 'with --live, wait for the channel to go live, then record' },
	{ name: '--from-start', description: 'with --live, begin with the start of the broadcast instead of now' },
	{ name: '--faststart', description: 'move the MP4 index to the front' },
	{ name: '--connections', value: 'n', description: 'how many pieces to fetch at once, 1-16' },
	{ name: '--split', value: 'size', values: ['auto', 'chapters'], description: 'save as several files: 2h, 10GB, auto, or chapters' },
	{ name: '--replan', description: 're-cut the parts of a --split download still to come' },
	{ name: '--yes', short: '-y', description: 'no prompts' },
	{ name: '--json', description: 'print machine-readable metadata instead of downloading' },
	{ name: '--progress', value: 'm', values: PROGRESS_MODES, description: 'auto, json or none' },
	{ name: '--no-progress', description: 'alias for --progress none' },
	{ name: '--completion', value: 'shell', values: COMPLETION_SHELLS, description: 'print a shell completion script' },
	{ name: '--help', short: '-h', description: 'show the help' },
	{ name: '--version', short: '-v', description: 'show the version' },
];

const FLAGS = new Set(OPTIONS.filter((option) => !option.value).map((option) => option.name));

const ALIASES = Object.fromEntries(
	OPTIONS.filter((option) => option.short).map((option) => [option.short, option.name])
);

/**
 * Take apart short options written as one word, the way getopt reads them:
 * "-q720" is "-q 720" and "-lq720" is "-l -q 720". The first one that takes a
 * value takes all that follows it, so "-dvideos" is a folder, never flags.
 *
 * A long option typed with one dash would pass for that: "-dir x" would save
 * into a folder named "ir". Each of those is refused by name instead, and so is
 * "-q=720", which getopt reads as the value "=720".
 */
function splitShort(word) {
	const unknown = (hint = 'Run any-dl --help to see the available options.') => new UserFacingError(`Unknown option: ${word}`, hint);
	const long = `-${word.split('=')[0]}`;
	if (OPTIONS.some((option) => option.name === long)) throw unknown(`Long options take two dashes: ${long}.`);

	const parts = [];
	for (let at = 1; at < word.length; at += 1) {
		const short = `-${word[at]}`;
		const name = ALIASES[short];
		if (!name) throw unknown();
		parts.push(short);
		if (FLAGS.has(name)) continue;
		const value = word.slice(at + 1);
		if (value.startsWith('=')) throw unknown(`Leave out the "=": ${short} ${value.slice(1) || '<value>'}, or ${name}${value}.`);
		if (value) parts.push(value);
		break;
	}
	return parts;
}

export const HELP_TEXT = `
any-dl — download videos to MP4 in full quality, straight from the terminal

Usage
  any-dl [site] <url|channel|id> [options]

Supported sites
  kick.com     VODs, clips and live streams
  twitch.tv    VODs, clips and live streams
  facebook.com public videos and reels, by link (no listings); up to 720p, and
               larger as VP9 or AV1 when asked for by name (-q 1080p-vp9)

  A link picks its site by itself. A bare channel name cannot, so name the site
  first, use --provider, or set ANY_DL_PROVIDER — otherwise you are asked which
  one you meant.

Targets
  https://kick.com/<channel>/videos/<id>     a specific VOD
  https://kick.com/<channel>?clip=clip_xxx   a specific clip
  https://www.twitch.tv/videos/<id>          a specific VOD
  https://clips.twitch.tv/<slug>             a specific clip
  https://www.facebook.com/reel/<id>         a Facebook reel or video, also
                                             /<page>/videos/<id>, watch?v=<id>,
                                             fb.watch and share links
  <channel>                                  pick from that channel's latest VODs
  <id>                                       a VOD by id

Options
  A short option can be followed directly by its value (-q720, -dvideos), and
  ones without a value can be joined (-ly).

  -q, --quality <q>     best, worst, or an exact variant like 1080p60 / 720
                        (omit it and you get a picker showing sizes)
      --qualities       list the available qualities and sizes, then exit
  -o, --output <file>   output filename, inside the output directory unless it
                        is an absolute path, which is used exactly as given
                        (default: "<channel> - <date> - <title>.mp4")
      --output-template <pattern>
                        name the file from a pattern; "/" makes folders, e.g.
                        "{channel}/{date} - {title}". Fields: {channel} {date}
                        {title} {id} {quality} {provider} {kind}
  -d, --dir <dir>       output directory (default: $ANY_DL_DIR, else current dir)
      --channel-dir     save into a per-channel subdirectory of the output directory
      --provider <site> which site to use, when a link does not already say
      --from <time>     start at this position, e.g. 00:12:30 or 12m30s
      --to <time>       stop at this position, e.g. 01:45:00
      --length <time>   stop this long after --from (or after the start), instead
                        of --to: 90s, 15m, 1.5h, or a timecode like 00:01:30
      --chapter <name>  only the chapter (Twitch: the game) whose title contains
                        name, ignoring case. With --split chapters it can be
                        given more than once, keeping a file per matching game
      --clips           operate on the channel's clips instead of its VODs
                        (or press c in the picker to swap between the two)
  -l, --list            list the channel's VODs/clips and exit
  -n, --limit <n>       how many entries to list (default: 20); with --all,
                        take only the newest n (the first n with --clips)
      --all             download every VOD of the channel, oldest first.
                        Files already saved are skipped, so running it again
                        fetches only the new ones. With --clips, every clip,
                        in --sort order
      --since <date>    with --all or --clips, only VODs or clips from this
                        date on (YYYY-MM-DD)
      --sort <order>    with --clips: views (default, most viewed first) or
                        date (newest first)
      --period <p>      with --clips: day, week, month or all (default; with
                        --since, the shortest period that reaches back to it)
      --min-views <n>   with --clips: only clips with at least n views
  -a, --batch <file>    download every link in a file, one per line; blank
                        lines and # comments are skipped, - reads stdin.
                        Files already saved are skipped, and a link that
                        fails does not stop the rest
      --live            record what the channel is broadcasting now, until the
                        stream ends or you press Ctrl+C; either way the MP4 is
                        saved. Twitch adverts are left out
      --wait            with --live, check every minute until the channel goes
                        live, then record (best quality unless --quality)
      --from-start      with --live, begin with the start of the broadcast: what
                        was already shown is fetched first, then recording
                        goes on. Uses the recording the site itself is making;
                        when there is none, recording begins now and says so
      --faststart       move the MP4 index to the front (extra pass, slow on big files)
      --connections <n> how many pieces to fetch at once, 1-16 (default: 8)
                        an interrupted download resumes when you run it again,
                        also after another --from/--to range of the same video
      --split <size>    save as several files instead of one: 2h, 10GB, auto
                        to fit the free disk, or chapters for a file per game
                        (Twitch). Stops when the disk fills up and continues
                        from the next part when you run it again
      --replan          with --split by time: re-cut only the parts not yet
                        saved, to the --split given now (auto: the space free
                        now). Finished parts and their files are left alone
  -y, --yes             no prompts: best quality, fail if it will not fit on disk,
                        and fail rather than ask which site a bare name means
      --json            print machine-readable metadata to stdout instead of downloading
      --progress <m>    auto (default), json for NDJSON on stdout, or none
      --no-progress     alias for --progress none
      --completion <shell>
                        print a completion script for bash, zsh, fish or
                        powershell (the README says where to put it)
  -h, --help            show this help
  -v, --version         show the version

Environment
  ANY_DL_DIR       default output directory, so you can run this from anywhere
  ANY_DL_PROVIDER  the site to use for bare channel names, instead of asking
  ANY_DL_NO_HISTORY
                   set to 1 to stop remembering channels for Tab completion
  CHROME_PATH      path to a Chrome/Chromium binary (auto-detected otherwise)
                   used for Kick only, when it refuses a plain request
  FFMPEG_PATH      path to an ffmpeg binary (auto-detected otherwise)

Examples
  any-dl https://kick.com/somechannel/videos/019fdd44-f600-7184-bf35-ff795a9b372c
  any-dl https://www.twitch.tv/videos/2832871456
  any-dl kick somechannel --quality 720p60 --dir ~/Videos
  any-dl twitch somechannel --list
  any-dl twitch somechannel --all --since 2026-12-01 --dir ~/Videos
  any-dl kick somechannel --clips --all --period month --min-views 1000
  any-dl --batch links.txt --dir ~/Videos --quality 720p60
  any-dl twitch somechannel --live --wait --dir ~/Videos
  any-dl https://www.facebook.com/reel/<id>
  any-dl <url> --dir ~/Videos --channel-dir
  any-dl <url> --dir ~/Videos --output-template "{channel}/{date} - {title} [{quality}]"
  any-dl <url> --from 01:00:00 --to 01:15:00 -o highlight.mp4
  any-dl <url> --from 01:00:00 --length 90s -o highlight.mp4
  any-dl <url> --chapter exodus

Not affiliated with Kick, Twitch or Facebook. For personal, lawful use only —
you are responsible for respecting each site's Terms of Service and the rights
of content creators. See the README for the full disclaimer.
`.trim();

export function parseArgs(words) {
	const argv = [...words];
	const options = {
		target: null,
		// Which site to use, when the target itself does not say. Set by
		// --provider, or by naming it first: `any-dl kick xqc`.
		provider: null,
		// null means "ask" — an explicit --quality skips the picker.
		quality: null,
		output: null,
		// A pattern such as "{channel}/{date} - {title}", checked here so a typo
		// fails before any network work. See naming.js.
		outputTemplate: null,
		// Left null so the caller can fall back to ANY_DL_DIR before the cwd.
		dir: null,
		channelDir: false,
		from: null,
		to: null,
		// --length: another way of writing --to, turned into one in range.js.
		length: null,
		// --chapter: names to match against chapter titles. One sets the range;
		// several only make sense with --split chapters, which keeps their parts.
		chapters: [],
		clips: false,
		list: false,
		qualities: false,
		// null means the default: DEFAULT_LIST_LIMIT for a listing, every VOD for --all.
		limit: null,
		// --all: every VOD of a channel. --since narrows it to a date onwards.
		all: false,
		since: null,
		// Clip listings: the order, the site's period bucket, and a view floor.
		// null for sort and period means the defaults chosen in batch.js.
		sort: null,
		period: null,
		minViews: 0,
		// --batch: a file of links (or "-" for stdin), downloaded one after another.
		batch: null,
		// Eight is where the measured gain stops improving; more connections only
		// add handshakes. See downloader.js.
		connections: 8,
		// null means one file, as before. A value is parsed later, in parts.js,
		// because "10GB" cannot be turned into a duration without the bitrate.
		split: null,
		// Re-cut the unfinished parts of an existing --split register to the
		// --split given now. Never automatic: see downloadInParts.
		replan: false,
		// --live: record the channel's current broadcast. --wait: first wait for
		// one to begin.
		live: false,
		fromStart: false,
		wait: false,
		faststart: false,
		yes: false,
		json: false,
		// auto | json | none — see PROGRESS_MODES.
		progress: 'auto',
		// bash | zsh | fish | powershell: print that shell's completion script and exit.
		completion: null,
		help: false,
		version: false,
	};

	const positionals = [];

	for (let i = 0; i < argv.length; i += 1) {
		let arg = argv[i];

		if (!arg.startsWith('-')) {
			positionals.push(arg);
			continue;
		}

		// Support -kvalue and -abc. What it comes apart into takes its place, so a
		// value split off is read by its option and never as an option itself.
		if (/^-[^-]./s.test(arg)) {
			argv.splice(i, 1, ...splitShort(arg));
			arg = argv[i];
		}

		// Support --key=value.
		let inlineValue = null;
		const eq = arg.indexOf('=');
		if (eq !== -1 && arg.startsWith('--')) {
			inlineValue = arg.slice(eq + 1);
			arg = arg.slice(0, eq);
		}

		const name = ALIASES[arg] ?? arg;
		const takeValue = () => {
			const value = inlineValue ?? argv[++i];
			if (value == null) throw new UserFacingError(`Option ${arg} needs a value.`);
			return value;
		};

		switch (name) {
			case '--quality': options.quality = takeValue(); break;
			case '--output': options.output = takeValue(); break;
			case '--output-template': options.outputTemplate = validateTemplate(takeValue()); break;
			case '--dir': options.dir = takeValue(); break;
			case '--from': options.from = takeValue(); break;
			case '--to': options.to = takeValue(); break;
			case '--length': options.length = takeValue(); break;
			case '--chapter': {
				const chapter = takeValue().trim();
				if (!chapter) throw new UserFacingError('--chapter needs a name, e.g. --chapter exodus.');
				options.chapters.push(chapter);
				break;
			}
			case '--batch': options.batch = takeValue(); break;
			case '--since': options.since = parseSince(takeValue()); break;
			case '--all': options.all = true; break;
			case '--sort': options.sort = oneOf('--sort', takeValue(), CLIP_SORTS); break;
			case '--period': options.period = oneOf('--period', takeValue(), CLIP_PERIODS); break;
			case '--min-views': {
				const minViews = Number(takeValue());
				if (!Number.isInteger(minViews) || minViews < 0) throw new UserFacingError('--min-views must be a whole number, 0 or more.');
				options.minViews = minViews;
				break;
			}
			case '--limit': {
				const limit = Number(takeValue());
				if (!Number.isInteger(limit) || limit < 1) throw new UserFacingError('--limit must be a positive integer.');
				options.limit = limit;
				break;
			}
			case '--connections': {
				const connections = Number(takeValue());
				// Capped rather than trusted: past eight it stops helping, and a large
				// number is a good way to be rate-limited by the CDN.
				if (!Number.isInteger(connections) || connections < 1 || connections > 16) {
					throw new UserFacingError('--connections must be a whole number between 1 and 16.');
				}
				options.connections = connections;
				break;
			}
			case '--split': {
				const split = takeValue();
				if (!split) throw new UserFacingError('--split needs a value, e.g. 2h, 10GB, auto, or chapters.');
				options.split = split;
				break;
			}
			case '--channel-dir': options.channelDir = true; break;
			case '--clips': options.clips = true; break;
			case '--list': options.list = true; break;
			case '--qualities': options.qualities = true; break;
			case '--faststart': options.faststart = true; break;
			case '--replan': options.replan = true; break;
			case '--live': options.live = true; break;
			case '--from-start': options.fromStart = true; break;
			case '--wait': options.wait = true; break;
			case '--yes': options.yes = true; break;
			case '--json': options.json = true; break;
			case '--no-progress': options.progress = 'none'; break;
			case '--progress': {
				const mode = takeValue();
				if (!PROGRESS_MODES.includes(mode)) {
					throw new UserFacingError(
						`--progress must be one of: ${PROGRESS_MODES.join(', ')}`,
						'auto shows a bar on a terminal and plain lines otherwise; json emits NDJSON on stdout.'
					);
				}
				options.progress = mode;
				break;
			}
			case '--provider': options.provider = takeValue(); break;
			case '--completion': {
				const shell = takeValue();
				if (!COMPLETION_SHELLS.includes(shell)) {
					throw new UserFacingError(`--completion must be one of: ${COMPLETION_SHELLS.join(', ')}`);
				}
				options.completion = shell;
				break;
			}
			case '--help': options.help = true; break;
			case '--version': options.version = true; break;
			default:
				throw new UserFacingError(`Unknown option: ${arg}`, 'Run any-dl --help to see the available options.');
		}

		if (inlineValue != null && FLAGS.has(name)) {
			throw new UserFacingError(`Option ${name} does not take a value.`);
		}
	}

	if (options.output && (/[\\/]$/.test(options.output) || options.output === '~')) {
		throw new UserFacingError(
			`--output names a file, and ${options.output} is a folder.`,
			'Choose the folder with --dir, or add a file name.'
		);
	}
	if (options.output && options.outputTemplate) {
		throw new UserFacingError(
			'--output and --output-template both name the file; use one of them.',
			'--output takes an exact name, --output-template a pattern with fields.'
		);
	}

	if (options.replan && !options.split) {
		throw new UserFacingError(
			'--replan re-cuts the parts of a --split download, so it needs --split.',
			'Give the new part size with it, e.g. --split auto --replan.'
		);
	}
	if (options.replan && String(options.split).trim().toLowerCase() === 'chapters') {
		throw new UserFacingError(
			'--replan re-cuts parts by time; a --split chapters plan follows the games and has nothing to re-cut.',
			'To cut the rest of the video by time instead, start a separate download with --split 2h or --split auto.'
		);
	}

	checkRangeOptions(options);
	checkBulkOptions(options);
	checkLiveOptions(options);

	// A batch takes its links from the file, so the only argument it accepts is
	// the site, for lines that are a bare id: `any-dl twitch --batch ids.txt`.
	if (options.batch) {
		if (positionals.length > 1) {
			throw new UserFacingError(
				`Unexpected extra argument: ${positionals[1]}`,
				'--batch reads its links from the file; on the command line it takes at most the site.'
			);
		}
		if (positionals.length === 1) {
			if (options.provider && options.provider !== positionals[0]) {
				throw new UserFacingError(`Two different sites given: ${positionals[0]} and --provider ${options.provider}.`);
			}
			options.provider = positionals[0];
		}
		return options;
	}

	// One argument is the target. Two means the site was named first, as in
	// `any-dl kick xqc` — which is also how you reach a channel whose name
	// happens to match a site.
	if (positionals.length > 2) {
		throw new UserFacingError(
			`Unexpected extra argument: ${positionals[2]}`,
			'Expected at most a site and a target, e.g. any-dl kick somechannel.'
		);
	}

	if (positionals.length === 2) {
		if (options.provider && options.provider !== positionals[0]) {
			throw new UserFacingError(
				`Two different sites given: ${positionals[0]} and --provider ${options.provider}.`
			);
		}
		options.provider = positionals[0];
		options.target = positionals[1];
	} else {
		options.target = positionals[0] ?? null;
	}

	return options;
}

function oneOf(flag, value, allowed) {
	const wanted = String(value).trim().toLowerCase();
	if (!allowed.includes(wanted)) throw new UserFacingError(`${flag} must be one of: ${allowed.join(', ')}`);
	return wanted;
}

/**
 * What --live and --wait cannot be combined with. A broadcast still running
 * has no end to measure a range or a part size against, and no list to take
 * from, so these are refused up front rather than quietly ignored.
 */
function checkLiveOptions(options) {
	if (options.wait && !options.live) {
		throw new UserFacingError('--wait waits for a channel to go live, so it needs --live.', 'Example: any-dl twitch somechannel --live --wait');
	}
	if (options.fromStart && !options.live) {
		throw new UserFacingError(
			'--from-start records a running broadcast from its beginning, so it needs --live.',
			'Example: any-dl kick somechannel --live --from-start'
		);
	}
	if (!options.live) return;

	for (const [flag, set] of [
		['--from', options.from != null],
		['--to', options.to != null],
		['--length', options.length != null],
		['--chapter', options.chapters.length > 0],
		['--split', options.split != null],
		['--clips', options.clips],
		['--list', options.list],
		['--all', options.all],
		['--batch', options.batch != null],
	]) {
		if (set) {
			throw new UserFacingError(
				`${flag} cannot be combined with --live.`,
				'--live records a broadcast as it happens, from now until it ends. Once it is over, the VOD can be downloaded with any of the usual options.'
			);
		}
	}
}

/**
 * The ways of choosing a range that contradict each other. --length is an end
 * by another name, and --chapter is a whole range, so either beside the options
 * it stands in for would leave one of them quietly ignored. So would --json
 * beside --qualities.
 */
function checkRangeOptions(options) {
	if (options.qualities && options.json) {
		throw new UserFacingError(
			'--qualities prints a plain list, so it cannot be combined with --json.',
			'--json alone has them too, under "availableQualities".'
		);
	}
	if (options.length != null && options.to != null) {
		throw new UserFacingError(
			'--length and --to both say where to stop; use one of them.',
			'--length counts from --from, e.g. --from 01:00:00 --length 90s.'
		);
	}
	if (options.chapters.length === 0) return;
	for (const [flag, set] of [
		['--from', options.from != null],
		['--to', options.to != null],
		['--length', options.length != null],
	]) {
		if (set) {
			throw new UserFacingError(
				`--chapter already sets the range, so it cannot be combined with ${flag}.`,
				'Without --chapter, the times printed under "Chapters:" can be given to --from and --to directly.'
			);
		}
	}
	const byChapter = String(options.split ?? '').trim().toLowerCase() === 'chapters';
	if (options.chapters.length > 1 && !byChapter) {
		throw new UserFacingError(
			'Several --chapter names need --split chapters: one file cannot hold games that are apart.',
			'Example: any-dl <url> --split chapters --chapter fortnite --chapter exodus'
		);
	}
}

/**
 * The combinations --batch and --all cannot honour, refused before anything is
 * fetched rather than half-done item by item.
 */
function checkBulkOptions(options) {
	for (const [flag, set] of [
		['--clips', options.clips],
		['--since', options.since != null],
		['--sort', options.sort != null],
		['--period', options.period != null],
		['--min-views', options.minViews > 0],
	]) {
		if (set && options.batch) {
			throw new UserFacingError(
				`${flag} does not apply to --batch.`,
				"It chooses from a channel's list; every line of the file is downloaded."
			);
		}
	}
	if (options.since && !options.all && !options.clips) {
		throw new UserFacingError(
			'--since applies to --all, or to a channel\'s clips.',
			'Example: any-dl twitch somechannel --all --since 2026-12-01'
		);
	}
	for (const [flag, set] of [
		['--sort', options.sort != null],
		['--period', options.period != null],
		['--min-views', options.minViews > 0],
	]) {
		if (set && !options.clips) {
			throw new UserFacingError(
				`${flag} applies to a channel's clips; add --clips.`,
				'Example: any-dl kick somechannel --clips --all --min-views 1000'
			);
		}
	}

	const bulk = options.batch ? '--batch' : options.all ? '--all' : null;
	if (!bulk) return;

	if (options.batch && options.all) {
		throw new UserFacingError('--batch and --all are two different lists; use one of them.');
	}
	if (options.output) {
		throw new UserFacingError(
			`--output names one file, and ${bulk} saves many.`,
			'Use --output-template to name them, e.g. "{channel}/{date} - {title}".'
		);
	}
	for (const [flag, set] of [
		['--list', options.list],
		['--json', options.json],
		['--qualities', options.qualities],
	]) {
		if (set) throw new UserFacingError(`${flag} cannot be combined with ${bulk}.`);
	}
	if (options.chapters.length > 0) {
		throw new UserFacingError(
			`--chapter cannot be combined with ${bulk}.`,
			'Each video has its own chapters; pick one video and run --chapter on it.'
		);
	}
	if (options.batch && options.limit != null) {
		throw new UserFacingError('--limit does not apply to --batch.', 'Every line of the file is downloaded; remove the ones you do not want.');
	}
}
