# any-dl

**Download videos in full quality, straight to MP4 — from a link or just a channel name.**

[![npm](https://img.shields.io/npm/v/any-dl)](https://www.npmjs.com/package/any-dl)
[![CI](https://github.com/SwierczKacper/any-dl/actions/workflows/ci.yml/badge.svg)](https://github.com/SwierczKacper/any-dl/actions/workflows/ci.yml)
[![Node.js 18+](https://img.shields.io/badge/node-%E2%89%A518-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

```bash
npm install -g any-dl
```

Paste a link, get the file. No re-encoding, no quality cap, **no required dependencies**.

**Supported sites:** [kick.com](https://kick.com) and [twitch.tv](https://twitch.tv)
— VODs, clips and live streams on both — and [facebook.com](https://facebook.com),
for public videos and reels by link (see [Facebook](#facebook)). More are planned;
[ask for one](https://github.com/SwierczKacper/any-dl/issues/new/choose).

A command-line VOD and clip downloader for Kick and Twitch, which also saves
public Facebook videos and reels: it saves past broadcasts at up to 1080p60,
cuts a slice out of a long stream, records a channel while it is live, and works
from a link or just a channel name.

```bash
any-dl https://kick.com/somechannel/videos/019fdd44-f600-7184-bf35-ff795a9b372c
any-dl https://www.twitch.tv/videos/2832871456
```

```
› GTA VI MARATHON: MRGH & NEEX [DAY 8]
› 2026-11-25 14:06 · 01:59:21 · Grand Theft Auto VI (GTA) · 81,125 views
› File:    ~/Videos/xmerghani - 2026-11-25 - GTA VI MARATHON MRGH & NEEX [DAY 8].mp4

? Select quality (12.3 GB free) — ↑/↓ move, Enter select, q quit
❯ 1080p60  1920x1080  8.89 Mbps     ~7.4 GB   — not enough space
  720p60   1280x720   3.33 Mbps     ~2.8 GB
  480p30   852x480    1.34 Mbps     ~1.1 GB
  360p30   640x360    0.63 Mbps   ~537.8 MB
  160p30   284x160    0.23 Mbps   ~196.3 MB
```

Pick one with a single keypress and it starts, showing what it is actually doing:

```
  █████████░░░░░░░░░░░░░░░   36.2%   ETA 00:00:34
  00:43:11 / 01:59:21   87.3 MB / ~241.2 MB   3.0 MB/s
```

Or give it a site and a channel name, and choose from that channel's recent
streams:

```bash
any-dl kick xmerghani
```

```
› Fetching VODs for xmerghani…
? Select a VOD — ↑/↓ move, Enter select, c clips, q quit
❯ 🔥WIELKI FINAŁ🔥GTA VI MARATHON: MRGH & NEEX [DAY 10]  (43:49:42)
    2026-11-26 02:59 · 43:49:42 · Grand Theft Auto VI (GTA) · 127,411 views
  GTA VI MARATHON: MRGH & NEEX [DAY 8]  (10:52:10)
  GTA VI MARATHON: MRGH & NEEX [DAY 8]  (01:59:21)
```

Press `c` in that list to swap between the channel's VODs and its clips.

Or record a channel while it is live, adverts left out, until the stream ends
or you press Ctrl+C — see [Recording a live stream](#recording-a-live-stream):

```bash
any-dl twitch tfue --live
```

Name the site first when you are giving a channel rather than a link, since a
name on its own does not say where it lives:

```bash
any-dl twitch moistcr1tikal --list -n 3
```

```
› Fetching VODs for moistcr1tikal…
 1. Castlevania 2
    2026-12-22 04:20 · 03:20:03 · Castlevania II: Simon's Quest · 34,797 views
    https://www.twitch.tv/videos/2965538606
 2. Bodycams then gaming
    2026-12-19 21:49 · 04:50:46 · Just Chatting · 58,154 views
    https://www.twitch.tv/videos/2963389851
 3. PoE 2 Getting to Endgame #sponsored
    2026-12-18 03:18 · 04:12:08 · Path of Exile 2 · 45,300 views
    https://www.twitch.tv/videos/2961781033
```

> **Not affiliated with Kick, Twitch or Facebook.** Please read
> [Legal & disclaimer](#️-legal--disclaimer) before use.

---

## Missing something? Just ask

**If this tool does not do something you need, [open an
issue](https://github.com/SwierczKacper/any-dl/issues/new/choose) and it will
probably get added.** No request is too small or too obvious — a flag you
expected to exist, output you find hard to read, a step that annoys you every
time. You do not need to know how it should work, or whether it is possible.

Most of what is here came from exactly that: someone said the filenames were
ugly, or asked what a number on the progress bar meant, and it changed.

What is already planned — more sites among other things — is listed in the
[roadmap](ROADMAP.md). Asking for something is the quickest way to move it up.

If it stops working entirely, that is worth reporting too — no site here offers
a public API for this, and Kick has broken twice already.

---

## Table of contents

- [Why another one](#why-another-one)
- [Requirements](#requirements)
- [Install](#install)
- [Usage](#usage)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Legal & disclaimer](#️-legal--disclaimer)
- [Contributing](#contributing)
- [License](#license)

---

## Why another one

Most existing downloaders hardcode a low quality, ship a bundled ffmpeg binary
that crashes on some systems, or install a full headless-browser framework
(150+ packages) just to read a single JSON endpoint.

This one:

- **Offers every quality up to 1080p60**, with the best one preselected
- **Tells you the size before you commit**, and warns when it will not fit on disk
- **Prefers your ffmpeg**, falling back to a bundled one, so it works either way
- **No required npm dependencies, and no browser framework** — when Kick refuses
  an ordinary request, it falls back to a Chrome you already have on disk
- **Real progress reporting**, because it knows the VOD duration up front
- **Grabs just a slice** of an 8-hour stream with `--from` / `--to`, or
  `--from` and a `--length` such as `90s`
- **Picks a game by name** with `--chapter exodus`: the range comes from the
  Twitch chapter whose title matches, so there are no timestamps to look up
- **Keeps up with Kick's video API**, which moved to new VOD ids and a new
  playback endpoint in December 2026, the change that broke other Kick tools
- **Reads Twitch without a browser at all**, and without the persisted-query
  hashes that break other tools whenever Twitch changes its schema
- **Saves Facebook videos and reels** from any form of their link, short and
  share links included, without an account or a browser
- **Gets Facebook's 1080p and larger too**, when asked for: they are VP9 or AV1,
  often with the sound in a file of its own, and are joined without re-encoding
- **Names files the way you organise them** with `--output-template`, from
  the channel, date, title, id and quality, in folders of your choosing
- **Never overwrites** an existing file
- **Resumes an interrupted download** — stop it with Ctrl+C, run the same
  command again, and it carries on from the piece it reached (stopped while
  the pieces are being combined, it goes straight back to combining)
- **Retries a single failed piece** rather than losing hours of transfer to one
  bad response
- **Labels the file itself** with the title, channel, stream date, source link,
  quality and which stretch of the video it holds, so it still says what it is
  after being moved or renamed
- **Tab completion for bash, zsh, fish and PowerShell** — options, quality
  names, sites, and the channels you have used before
- **Keeps Twitch's chapters** — what was played and when — as real chapters in
  the MP4, so a player can jump from one game to the next. A `--from` / `--to`
  slice or a `--split` part gets the chapters that fall inside it, moved to
  match
- **Saves a file per game** with `--split chapters`: each Twitch chapter
  becomes its own part, named and titled after the game
- **Downloads in bulk** — every VOD of a channel with `--all`, every clip
  with `--clips --all` (by views or by date, above a view count, within a
  period), or a file of links with `--batch`. What is already saved is
  skipped — recognised by the link in its metadata even after you rename or
  move it — so running the same command again fetches only what is new, and
  one broken link does not stop the rest
- **Records a channel while it is live** with `--live`, Twitch adverts left
  out, saving an MP4 when the stream ends or you press Ctrl+C; `--wait` starts
  it as soon as the channel goes live, and `--from-start` begins with the first
  second of a broadcast that is already running
- **Takes a stream bigger than your disk in parts** with `--split`, and when
  the free space changes halfway, `--replan` re-cuts only the parts still to
  come

---

## Requirements

| Tool | Why it's needed | Install |
| --- | --- | --- |
| **Node.js ≥ 18** | runtime | [nodejs.org](https://nodejs.org) |
| **ffmpeg** | writes the MP4 from the downloaded stream, without re-encoding | comes with `npm install` — see below |
| **Chrome / Chromium** | **Optional, Kick only.** Looking up a Kick channel is sometimes refused by Cloudflare, and is then asked again through a browser | `apt install chromium-browser`, or any Chrome / Brave / Edge you already have (on Windows, Edge comes with the system) |

Twitch and Facebook never use a browser, and neither does downloading a Kick
VOD from its link. Kick's channel listings, `--live` and the odd old clip ask an
endpoint that usually answers an ordinary request too; Chrome is only started
when it refuses one.

**ffmpeg is included.** `ffmpeg-static` is an optional dependency, so a normal
install brings a working binary with it and there is nothing else to set up. A
system ffmpeg is still **preferred** when present, because the prebuilt static
builds crash on some systems — WSL2 in particular. Skip the download entirely
with `npm install --omit=optional` if you would rather use your own.

Both tools are auto-detected — including a Chrome that Puppeteer downloaded for
some other project. Override either with an environment variable:

```bash
export CHROME_PATH=/usr/bin/chromium
export FFMPEG_PATH=/usr/local/bin/ffmpeg
```

On Windows, Chrome, Brave and Edge are looked for under Program Files and in
your own `AppData\Local`, where Chrome goes when it is installed without admin
rights. A system ffmpeg is one `winget install ffmpeg` away. In PowerShell the
overrides are:

```powershell
$env:CHROME_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:FFMPEG_PATH = "C:\ffmpeg\bin\ffmpeg.exe"
```

Two more exist: `ANY_DL_DIR` sets where downloads go — see
[Where files land](#where-files-land-and-what-theyre-called) — and
`ANY_DL_PROVIDER` answers the "which site?" question for bare channel names,
so you are not asked each time. `ANY_DL_NO_HISTORY=1` turns off the list of
channels used before that [Tab completion](#tab-completion) offers.

No Chrome anywhere on the machine, and Kick keeps refusing? Fetch a private copy (this does **not** add a
dependency to the project — it just puts a browser on disk):

```bash
npx @puppeteer/browsers install chrome@stable
```

---

## Install

### From npm (recommended)

```bash
npm install -g any-dl
any-dl --help
```

That is everything — a working ffmpeg comes with it. Add `--omit=optional` to
skip the bundled binary and use your own. To remove it later:
`npm uninstall -g any-dl`.

Or run it once without installing anything:

```bash
npx any-dl <url>
```

### From source

For hacking on it, or if you would rather not install from a registry:

```bash
git clone https://github.com/SwierczKacper/any-dl.git
cd any-dl
npm install         # optional bundled ffmpeg
npm link            # puts `any-dl` on your PATH
```

There is no build step, so `node bin/any-dl.js --help` works straight from the
clone as well.

### Tab completion

`any-dl --completion <shell>` prints a completion script for bash, zsh, fish or
PowerShell. It completes every option, the values of the ones with a fixed set
(`--quality` names like `1080p60`, `--progress` modes, `--provider` sites), the
site word in `any-dl kick <channel>`, and files and folders for `--output` and
`--dir`. After a site word it offers the channels you have used before:

- every channel any-dl has looked up on that site — listed, downloaded from,
  recorded live or taken from in a batch — from a small history file, so a
  channel you only ever ran `--list` on is offered too;
- the channel at the front of every file saved under the default name,
  `<channel> - <date> - <title>.mp4`, in the output directory;
- the folders in the output directory, made by `--channel-dir` or an
  `--output-template` starting with `{channel}/`. They are not taken from the
  current directory, whose folders are rarely channels.

The output directory is a `-d`/`--dir` typed earlier on the same line, else
`$ANY_DL_DIR`, else the current one. Only that directory's listing and the
history file are read, and nothing is fetched from the sites while you press
Tab — which is also why `--quality` offers the usual ladder (`1080p60`,
`720p60`, …) rather than the variants of the VOD on the line: those are known
only once its playlist has been fetched.

**The history file** holds one `<site> <channel>` line per channel, the 500
most recently used, and nothing else — no titles, links or times. It lives at:

| System | Path |
| --- | --- |
| Linux | `$XDG_STATE_HOME/any-dl/channels`, by default `~/.local/state/any-dl/channels` |
| macOS | `~/Library/Application Support/any-dl/channels` |
| Windows | `%LOCALAPPDATA%\any-dl\channels` |

Delete the file to clear it. Set `ANY_DL_NO_HISTORY=1` to stop any-dl from
writing it and completion from reading it. Failing to write it never fails a
download.

**bash** — needs the `bash-completion` package, which loads it on first use:

```bash
mkdir -p ~/.local/share/bash-completion/completions
any-dl --completion bash > ~/.local/share/bash-completion/completions/any-dl
```

Or, without `bash-completion`, add `source <(any-dl --completion bash)` to
`~/.bashrc`.

**zsh** — save it as `_any-dl` in a folder on your `$fpath`:

```zsh
mkdir -p ~/.zfunc
any-dl --completion zsh > ~/.zfunc/_any-dl
# in ~/.zshrc, before compinit runs:
fpath=(~/.zfunc $fpath)
```

Or add `source <(any-dl --completion zsh)` to `~/.zshrc`, after `compinit`.

**fish**:

```fish
any-dl --completion fish > ~/.config/fish/completions/any-dl.fish
```

**PowerShell** — Windows PowerShell 5.1 and PowerShell 7. Add this line to your
profile, the file `$PROFILE` names (it may not exist yet):

```powershell
any-dl --completion powershell | Out-String | Invoke-Expression
```

It asks any-dl for the script each time a shell starts, so there is nothing to
re-run after an upgrade. A profile only loads where scripts are allowed to run;
if yours does not, `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` allows
it. Two things differ from the other shells, both PowerShell's own doing: where
there is nothing to suggest, such as after `--from`, it offers file names; and
Windows PowerShell 5.1 completes long options only once a letter follows the
dashes (`--q`, not `-` or `--`).

Open a new shell afterwards. For the scripts saved to a file, re-run the command
after upgrading so new options are completed too.

---

## Usage

```
any-dl [site] <url|channel|id> [options]
```

Run it with no arguments at all and it will ask for a link or channel name; with
no terminal to ask on, it prints the help and exits with `1`.

### What you can pass as a target

| Input | What happens |
| --- | --- |
| `https://kick.com/<channel>/videos/<id>` | downloads that VOD |
| `https://kick.com/<channel>?clip=clip_xxx` | downloads that clip |
| `https://kick.com/<channel>/clips/<clip_id>` | downloads that clip |
| `https://www.twitch.tv/videos/<id>` | downloads that VOD |
| `https://www.twitch.tv/<channel>/clip/<slug>` | downloads that clip |
| `https://clips.twitch.tv/<slug>` | downloads that clip |
| `https://www.facebook.com/<page>/videos/<id>`, `.../reel/<id>`, `.../watch/?v=<id>` | downloads that Facebook video or reel — see [Facebook](#facebook) |
| `https://fb.watch/<code>`, `https://www.facebook.com/share/v/<code>`, `.../share/r/<code>` | the same, from a short or share link |
| `<channel>` | shows an arrow-key picker over that channel's recent VODs |
| `<channel> --live` | records what the channel is broadcasting right now |
| `<id>` | a VOD by id (on Kick, old-style ids only — see [FAQ](#faq)) |

A channel page and its tabs work as targets too, so
`https://www.twitch.tv/<channel>/clips` is the same as naming the channel, and
`https://www.twitch.tv/<channel> --live` records it. A channel link without
`--live` still opens the VOD picker, even while the channel is live: what a
command does should not depend on the moment it is run.

### Which site it uses

A link says which site it belongs to, so nothing needs deciding. A bare channel
name does not — `somechannel` looks the same everywhere — so it is resolved in
this order:

1. a site named before the target: `any-dl twitch somechannel`
2. `--provider twitch`
3. the `ANY_DL_PROVIDER` environment variable
4. a picker, asking which site you meant

Facebook is never the answer to a bare name: it has no channel listings (see
[Facebook](#facebook)), so the picker offers only the sites that do.

Naming the site first is also how you reach a channel whose name happens to
match a site. Where there is nobody to ask — no terminal, or `--yes`, which
promises no prompts — a bare name fails telling you to be explicit rather than
guessing at one site and silently downloading from the wrong place. Set
`ANY_DL_PROVIDER` once if your scripts always mean the same site:

```bash
export ANY_DL_PROVIDER=twitch
```

### Options

A short option can be followed directly by its value (`-q720`, `-dvideos`), and
ones without a value can be joined (`-ly`).

| Option | Description |
| --- | --- |
| `-q, --quality <q>` | `best`, `worst`, or an exact variant: `1080p60`, `720p60`, `720`, … Omit it to pick from a list. Facebook's sizes above 720p are taken only by their full name, such as `1080p-vp9` — see [Facebook](#facebook) |
| `--qualities` | list what this VOD offers, with estimated sizes, then exit |
| `-o, --output <file>` | output filename (default: `<channel> - <date> - <title>.mp4`); an absolute path is used as given, ignoring `--dir` and `ANY_DL_DIR` |
| `--output-template <pattern>` | name the file from a pattern, where `/` makes folders: `"{channel}/{date} - {title}"`. Fields: `{channel}` `{date}` `{title}` `{id}` `{quality}` `{provider}` `{kind}` — see [Where files land](#where-files-land-and-what-theyre-called) |
| `-d, --dir <dir>` | output directory (default: `$ANY_DL_DIR`, otherwise the current directory) |
| `--channel-dir` | save into a per-channel subdirectory of the output directory |
| `--provider <site>` | which site to use, when a link does not already say |
| `--from <time>` | start at this position, e.g. `01:12:30`, or with units, `1h12m30s` or `72m` |
| `--to <time>` | stop at this position |
| `--length <time>` | stop this long after `--from` (or after the start), instead of `--to`: `90s`, `15m`, `1h30m`, `1.5h`, or a timecode such as `00:01:30` |
| `--chapter <name>` | only the chapter (Twitch: the game) whose title contains `name`, ignoring case; with `--split chapters` it can be repeated, keeping a file per matching game — see the [FAQ](#faq) |
| `--clips` | work on the channel's clips instead of its VODs |
| `-l, --list` | print the channel's VODs/clips and exit |
| `-n, --limit <n>` | how many entries to list (default: 20); with `--all`, take only the newest n (with `--clips`, the first n in `--sort` order) |
| `--all` | download every VOD of a channel, oldest first, skipping the ones already saved; with `--clips`, every clip — see [Downloading in bulk](#downloading-in-bulk) |
| `--since <date>` | with `--all` or `--clips`, only VODs or clips from this date on (`YYYY-MM-DD`, local time) |
| `--sort <order>` | with `--clips`: `views` (default, most viewed first) or `date` (newest first), on both sites — see [A channel's clips](#a-channels-clips) |
| `--period <p>` | with `--clips`: `day`, `week`, `month` or `all` (default; with `--since`, the shortest period that reaches back to it) |
| `--min-views <n>` | with `--clips`: only clips with at least n views |
| `-a, --batch <file>` | download every link in a file, one per line; blank lines and `#` comments are skipped, `-` reads stdin |
| `--live` | record what the channel is broadcasting now, until the stream ends or Ctrl+C; either way the MP4 is saved — see [Recording a live stream](#recording-a-live-stream) |
| `--wait` | with `--live`, check every minute until the channel goes live, then record; asks nothing, so it can be left running |
| `--from-start` | with `--live`, begin with the start of the broadcast instead of now: what was already shown is fetched first, then recording goes on — see [From the start of the broadcast](#from-the-start-of-the-broadcast) |
| `--faststart` | move the MP4 index to the front — nicer for streaming, slow on huge files |
| `--connections <n>` | how many pieces to fetch at once, 1–16 (default: 8) |
| `--split <size>` | save as several files: `2h`, `10GB`, `auto` to fit the free disk, or `chapters` for one file per game played (Twitch) |
| `--replan` | with `--split` by time: re-cut only the parts not yet saved to the `--split` given now (`auto`: the space free now); finished parts and their files are untouched — see the [FAQ](#faq) |
| `-y, --yes` | no prompts: takes the best quality, fails rather than asking if it will not fit, and fails rather than asking which site a bare channel name means |
| `--json` | print metadata + the direct stream URL to stdout instead of downloading; with `--list`, prints the whole listing as JSON; with `--live`, describes the broadcast — see [Driving it from another program](#driving-it-from-another-program) |
| `--progress <m>` | `auto` (default), `json` for NDJSON on stdout, or `none` |
| `--no-progress` | alias for `--progress none` |
| `--completion <shell>` | print a Tab completion script for `bash`, `zsh`, `fish` or `powershell` ([how to install it](#tab-completion)) |
| `-h, --help` / `-v, --version` | help / version |

Timecodes accept `90`, `1:30`, or `01:23:45`. `--length` takes those too, or a
duration with a unit the way `--split` does: `45s`, `90m`, `1.5h`.

### Examples

```bash
# Best available quality, into ~/Videos
any-dl https://kick.com/xqc/videos/<id> -d ~/Videos

# Browse a channel's recent streams and pick one
any-dl kick xqc
any-dl twitch somechannel

# What qualities does this VOD have?
any-dl <url> --qualities

# A 15-minute highlight out of an 8-hour stream
any-dl <url> --from 01:00:00 --to 01:15:00 -o highlight.mp4

# The same, giving its length instead of where it ends
any-dl <url> --from 01:00:00 --length 15m -o highlight.mp4

# Just the part of the stream where Exodus was played (Twitch chapters)
any-dl <url> --chapter exodus

# One folder per channel, files named by date with the quality on the end
any-dl <url> -d ~/Videos --output-template "{channel}/{date} - {title} [{quality}]"

# Smaller file, no questions asked
any-dl <url> -q 720p60 --yes

# List recent VODs with their links
any-dl kick xqc --list -n 10

# Everything a channel streamed this month; run it again tomorrow for the new ones
any-dl twitch somechannel --all --since 2026-12-01 -q 720p60 -d ~/Videos

# This month's clips with at least 1,000 views, most viewed first
any-dl kick somechannel --clips --all --period month --min-views 1000 -d ~/Videos

# A list of links, one per line
any-dl --batch links.txt -d ~/Videos

# Record a stream that is on right now, at 720p60
any-dl kick somechannel --live -q 720p60 -d ~/Videos

# Leave it running: start recording as soon as the channel goes live
any-dl twitch somechannel --live --wait -d ~/Videos

# Tuned in late? Record it from its first second, then carry on live
any-dl kick somechannel --live --from-start -d ~/Videos

# Grab the direct stream URL for your own tooling
any-dl <url> --json | jq -r .sourceUrl
```

### Downloading in bulk

Two ways to hand over more than one item. **`--batch <file>`** takes a text
file of links, one per line — blank lines and lines starting with `#` are
skipped, and `-` reads the list from stdin. **`--all`** takes every VOD a
channel still has listed, or with `--clips` its clips (see
[A channel's clips](#a-channels-clips)):

```bash
any-dl --batch links.txt -d ~/Videos -q 720p60
any-dl kick somechannel --all -d ~/Videos
any-dl twitch somechannel --all --since 2026-12-01   # only from that date on
any-dl twitch somechannel --all -n 5                 # only the newest five
```

```
› 3 items to download.

› [1/3] line 2: https://www.twitch.tv/videos/2965963307

› Pogging
› 2026-12-22 18:11 · 06:31:30 · Just Chatting · 205,810 views
› Chapters:
›          00:00:00  Just Chatting
›          04:35:13  Stranger Than Heaven
› Range:   00:00:00 → 00:00:10
› File:    ~/Videos/lirik - 2026-12-22 - Pogging.mp4

› Quality: 720p60 (1280x720, 2.80 Mbps)
› Combining 1 parts…
✓ Saved ~/Videos/lirik - 2026-12-22 - Pogging.mp4 (1.2 MB)

› [2/3] line 3: https://www.twitch.tv/videos/2965044712

› Gaming and things
› 2026-12-21 18:08 · 06:24:00 · Just Chatting · 197,159 views
› Chapters:
›          00:00:00  Just Chatting
›          04:11:14  Software and Game Development
›          04:37:11  Just Chatting
› Range:   00:00:00 → 00:00:10
› File:    ~/Videos/lirik - 2026-12-21 - Gaming and things.mp4

› Quality: 720p60 (1280x720, 2.73 Mbps)
› Combining 1 parts…
✓ Saved ~/Videos/lirik - 2026-12-21 - Gaming and things.mp4 (1.7 MB)

› [3/3] line 4: https://www.twitch.tv/videos/1000000000
✗ Twitch has no video 1000000000.
  It may have been deleted, or expired — Twitch keeps VODs for a limited time.

! Done: 2 saved, 0 already present, 1 failed (of 3).
  failed: line 4: https://www.twitch.tv/videos/1000000000 — Twitch has no video 1000000000.
```

Each item goes through exactly the path a single download does, with the same
`--quality`, `--from` / `--to` / `--length`, `--split`, `--dir`,
`--output-template` and the rest. What differs:

- **It never asks.** Without `--quality` every item is taken in the best
  quality it has; a quality an item lacks falls back the way it always does, to
  the nearest one below it. An item that will not fit on the disk fails instead
  of asking whether to try anyway.
- **What is already saved is skipped**, not saved again as `… (2).mp4`. The
  file name is decided the same way every time — from channel, date and title,
  or from your `--output-template` — so running the same command again finds
  what the last run wrote and fetches only the rest. A `--split` download counts
  as saved once its `.parts.json` says it is complete and covers what this run
  asks for — a finished `--from` / `--to` range does not stand in for the whole
  video — even with the parts moved away; without that file, a complete set of parts still counts (see below). A
  half-finished item is resumed, not skipped. A file is only taken for
  the item if nothing in it names a different one: a second VOD that merely has
  the same channel, date and title is downloaded as `… [<id>].mp4` instead of
  being skipped (see [Where files land](#where-files-land-and-what-theyre-called)).
- **A renamed or moved file is still recognised.** Every MP4 this tool writes
  carries the item's link in its metadata, so an item not found under its name
  is looked up by that link among the MP4s in the output directory and one
  folder below it (deeper when your `--output-template` has more folders) —
  a file you renamed, sorted into a channel folder, or saved under a title the
  site has edited since. Only each file's header is read, a few hundred bytes
  however big the video, and only once per run. Files from versions before
  4.3.0, which have no link in them, are still recognised by name only:

  ```
  › [1/2] line 1: https://www.twitch.tv/shroud/clip/DelightfulModernSandstormPogChamp-naCORUnyW-uWir2s
  › Already saved as ~/Videos/funny one.mp4 (recognised by the link in its metadata)

  › [2/2] line 2: https://www.twitch.tv/videos/2963389851
  › Already saved: ~/Videos/moistcr1tikal - 2026-12-19 - Bodycams then gaming.mp4

  ✓ Done: 0 saved, 2 already present (1 by name, 1 by id), 0 failed (of 2).
  ```
- **A cut does not stand in for the whole, or for another cut.** The
  description in each MP4 says which stretch of the video it holds:

  ```
  Video from 00:10:00 to 00:10:20 (of 04:43:59)
  Video from 04:43:50 to 04:43:59, its end (of 04:43:59)
  Video from 05:20:55 to 05:22:13.95, its end so far (of 05:22:17)
  ```

  The time in brackets is how long the site listed the video as when it was
  saved; "so far" means the stream was still running. A file counts when that
  stretch includes what the run asks for — the whole item, or its `--from` /
  `--to` range — and the file is as long as it says. Otherwise the item is
  downloaded next to it, as `… (2).mp4` if the name is taken, and so is a VOD
  that has grown since. An edited description that no longer reads like this
  counts for nothing. Files from earlier versions do not have it: those have to
  be about as long as the item to pass for the whole, and a run with a range
  goes by their name.
- **With `{quality}` in the `--output-template`, each quality counts on its
  own.** Every MP4 names its quality in its keywords, `Quality: 720p60`, so a
  720p60 file does not stand in for the 1080p60 one, even renamed to its name,
  and is still found after a rename when 720p60 is asked for. Without
  `{quality}` in the name, a video saved in any quality counts as saved. Files
  that do not name their quality, as earlier versions left them, go by their
  name alone when the template has `{quality}`.
- **`--split` parts are recognised without their `.parts.json`** when, by the
  same description, they hold everything the run asks for with no gap, however
  they were cut: at another `--split`, re-cut with `--replan`, or carried on
  after the stream had grown. They must sit in one folder and be numbered from
  one name (or all be renamed), and each be as long as it says. Parts from
  earlier versions only say "part 2 of 5", so those have to be the whole item,
  each once, saved in order and as long as this run's `--split` would make it
  (with `--split chapters`, also named after the same chapters; `--split auto`
  accepts any even cut). Anything else is downloaded. An unfinished
  `.parts.json` is always resumed instead. A video saved as one file counts for a
  `--split` run too, whatever its name. A run without `--split` wants one
  file, so it takes a part only when that one holds everything asked for by its
  description, as with a video that fitted in a single part:

  ```
  › [1/1] line 1: https://www.twitch.tv/videos/2940771271
  › Already saved in 5 parts in ~/Videos (recognised by the links in their metadata)

  ✓ Done: 0 saved, 1 already present (0 by name, 1 by id), 0 failed (of 1).
  ```
- **A failed item does not stop the batch.** The summary at the end lists every
  failure with its reason, and the exit code is `1` if there was any.
- **Ctrl+C stops the whole batch.** The item underway keeps its pieces and
  resumes on the next run, exactly as a single download does, and the ones after
  it are not started.

`--all` takes VODs oldest first, so a run that is stopped has the older ones
and the next one adds the new ones at the end. `--limit n` keeps the newest n —
the same ones `--list -n n` shows — and `--since` drops anything that started
before that date, read in local time like the dates in file names. Twitch
refuses to page through a channel's VODs, but lists the newest 100 and the
oldest 100: a channel with up to 200 is taken whole, and for a larger one
`--all` says which stretch in the middle it cannot reach.

#### A channel's clips

`--clips --all` takes a channel's clips, narrowed and ordered: `--sort views`
(the default, most viewed first) or `--sort date` (newest first),
`--min-views n` for a floor, `--period day|week|month|all` for the sites' own
buckets, and `--since YYYY-MM-DD` on top of that. `--limit n` keeps the first n
in that order. The same options work with `--clips --list`, which shows exactly
what `--all` would take.

```bash
any-dl twitch xqc --clips --list --sort date --period week --min-views 20000 -n 3
```

```
› Fetching clips for xqc (past week, newest first, at least 20,000 views)…
 1. indie game dev copies KSP
    2026-12-22 22:51 · 00:01:00 · Just Chatting · 38,715 views
    https://www.twitch.tv/xqc/clip/AgileTallMacaroniAllenHuhu-227f0gUhB825vpe6
 2. BAND
    2026-12-19 23:31 · 00:00:29 · Just Chatting · 75,300 views
    https://www.twitch.tv/xqc/clip/TangentialSarcasticGrouseRickroll-AdAofb-7MbFT0jPx
 3. ANALYZE
    2026-12-19 23:10 · 00:00:41 · Just Chatting · 57,295 views
    https://www.twitch.tv/xqc/clip/SolidPluckyCheetahDxCat-WGOlqmXG90xEC657
```

With `--all -d ~/Videos` in place of `--list` those three are downloaded, and
running the same command again passes over the ones already saved.

"All clips" is not the same thing on both sites, and the tool says which limit
is the site's:

- **Kick** sorts by views or by date and pages through everything, a page of 20
  at a time with a short pause between pages. With `--min-views` on a views
  listing, or `--since` on a date listing, it stops as soon as the rest cannot
  qualify. If Kick starts refusing requests part way (HTTP 429), the run waits
  and retries, then carries on with what it listed and says how far it got.
- **Twitch** sorts by views only and answers only a listing's first page, but
  it takes a time window, so the tool asks for narrower and narrower windows
  until each fits a page of 100 — the newer half first, so `--sort date` is a
  real date order. `--min-views`, and `--limit` in either order, stop it asking
  for windows that cannot add anything: every clip of a channel with at least
  20,000 views, all time, took 20 to 70 seconds on the busiest channels tried,
  where every clip of a busy channel's whole history is thousands of requests,
  with a short pause between them. When more than 100 clips were made within
  ten minutes (a very busy channel at its peak), only the 100 most viewed of
  those can be had, and the run says so, with the most views a missing one
  can have.

Clip titles repeat — an evening's clips are often all called the same — so in
bulk a clip's file name carries its id: `<channel> - <date> - <title> [<id>]`.
Without it the second clip of the same name would be taken for the first and
skipped. Your own `--output-template` is used as given, with a warning if it
has no `{id}`: the first clip then gets the name as it is, and others of the same
name get their id added.

In a batch file every line has to be a single VOD or clip: a link, or an id
with the site named in front (`any-dl twitch --batch ids.txt`). A bare channel
name would need the picker, so it fails as that item; use `--all` for a whole
channel. `--output`, `--list`, `--json` and `--qualities` describe one item and
cannot be combined with either flag.

### Recording a live stream

`--live` records what a channel is broadcasting right now, from the moment you
run it until the stream ends or you press Ctrl+C. Either way the recording is
combined into an MP4, exactly like a VOD:

```bash
any-dl twitch moonmoon --live -q 480p30 -y -d ~/Videos
```

```
› Checking whether moonmoon is live on Twitch…

› A Very Mario Christmas
› live since 2026-12-26 00:18 · Super Mario Maker 2 · 11,522 watching

› Quality: 480p30 (852x480, 1.43 Mbps)
› File:    ~/Videos/moonmoon - 2026-12-26 - A Very Mario Christmas.mp4
› Recording — Ctrl+C stops it and saves what has been recorded.

  ● REC   00:01:06   7.7 MB   147.4 KB/s
```

and after Ctrl+C:

```
› Stopped.
› Combining 00:01:06 of recording…
✓ Saved ~/Videos/moonmoon - 2026-12-26 - A Very Mario Christmas.mp4 (7.1 MB, 00:01:05)
```

- **It starts about half a minute back.** A live playlist holds the last
  twenty to thirty seconds, and all of it is taken on the first look.
- **Twitch adverts are left out.** Twitch splices them into the same playlist
  as the broadcast; each advert segment is recognised (by its title, and by the
  date ranges Twitch marks adverts with) and skipped, and a message says so.
  The broadcast underneath an advert is not sent, so that stretch is lost. It
  should be rare: the stream is asked for the way Twitch's pop-out player asks,
  which was given no adverts where the channel page got one before the stream
  and more during it. Kick has not been seen to insert any.
- **The length is unknown while it runs**, so instead of a bar and an ETA the
  display shows how much has been recorded, its size and the rate. Combining
  the recording afterwards does get a bar and an ETA: by then the length is
  known.
- **The file stays playable if anything goes wrong.** Pieces are only ever
  appended whole to `<name>.mp4.part`, an MPEG-TS that any player opens and that
  `ffmpeg -i "<name>.mp4.part" -c copy "<name>.mp4"` turns into an MP4. If the
  process is killed or the machine loses its connection, running the same
  command again while the stream is still live carries the same file on: what
  is already there is not fetched again, and the part in between is reported as
  missing.
- **The end is noticed by itself**: the playlist says so, or stops answering
  and the channel no longer shows as live, or nothing at all arrives for five
  minutes. Recording also stops while there is still room on the disk for the
  MP4, which needs about as much space again as the pieces.
- **A lost connection is waited out, for a while.** While neither the playlist
  nor the site answers, it keeps asking (and waits as long as a rate limit's
  `Retry-After` says, up to a minute). After fifteen minutes of that it stops,
  saves what it has and exits with code `75`, so an unattended recording does
  not poll a dead network indefinitely.

`--wait` checks once a minute until the channel goes live and then records, so
it can be left running before a stream is due. Nothing is asked once it is in
play — without `--quality` it takes the best — because nobody may be at the
keyboard when the stream starts. A stream that cannot be opened just as the
channel goes live is tried again every five seconds for a minute, then every
minute. Ctrl+C while waiting simply stops.

`--json` and `--qualities` work with `--live` too, describing the broadcast
under way. `--from`, `--to`, `--length`, `--chapter`, `--split`, `--clips`,
`--list`, `--all` and `--batch` need a finished video and cannot be combined
with `--live`; once the broadcast is over, its VOD can be downloaded with all
of them.

#### From the start of the broadcast

`--live` begins where the broadcast is now. With `--from-start` it begins where
the broadcast began: everything shown so far is fetched first, as fast as your
connection allows, and recording then carries on until the stream ends or you
press Ctrl+C.

```bash
any-dl kick catalinapaz24 --live --from-start -q 480p30 -y -d ~/Videos
```

```
› Checking whether catalinapaz24 is live on Kick…

› CASINITO EN BETWINNER CON VISTA AL MAR
› live since 2026-12-26 01:44 · Slots & Casino · 43 watching

› Quality: 480p30 (852x480, 1.49 Mbps)
› File:    ~/Videos/catalinapaz24 - 2026-12-26 - CASINITO EN BETWINNER CON VISTA AL MAR.mp4
› From the start: 00:05:45 broadcast so far, about 61.6 MB
› Recording — Ctrl+C stops it and saves what has been recorded.

› Caught up with the broadcast at 00:05:50; recording on as it goes.
  ● REC   00:06:20   64.4 MB   189.5 KB/s
```

It reads the recording the site itself is making, the one that becomes the VOD,
which both Kick and Twitch publish while the broadcast runs. That has a few
consequences:

- **There are no adverts in it**, so on Twitch nothing has to be left out.
- **It runs ten to twenty seconds behind.** New pieces appear every ten
  seconds, so stopping with Ctrl+C leaves out the last few moments. When the
  broadcast ends by itself, the recording goes to its very end.
- **A lost connection costs nothing.** What passed in the meantime is still
  there and is fetched once the network is back, also when the process was
  killed and the same command is run again.
- **Ctrl+C while catching up saves what has been fetched**, which then ends
  well before now; a message says how much is not in it.
- **Not every broadcast has one.** Twitch channels can keep no VODs, or keep
  them for subscribers. Recording then begins now, as without the option, and a
  warning says so.

With `--wait`, it makes sure the first moments before the start was noticed are
in the file too. A long broadcast is a lot of video: the size so far is shown
before it begins, and the disk needs room for about twice that.

### Facebook

A public video or reel downloads from its link, whichever form it was copied
in — a page's `/videos/` link, `/reel/`, `watch/?v=`, the `m.` site, `fb.watch`
or a share link:

```bash
any-dl https://www.facebook.com/reel/1104865445899822 --dir ~/Videos
```

```
› 🌹✨ A ROSE THAT BLOOMS INTO 2027! 🎆❤️
› 2026-12-22 19:53 · 00:00:10 · 129,281,011 views
› File:    ~/Videos/WonderBurst - 2026-12-22 - 🌹✨ A ROSE THAT BLOOMS INTO 2027 🎆❤.mp4

? Select quality (11.8 GB free) — ↑/↓ move, Enter select, q quit
❯ 720p       2.56 Mbps     ~3.0 MB   (recommended)
  360p       0.53 Mbps   ~644.7 KB
  1440p-av1  4.55 Mbps     ~5.4 MB   — AV1, not every player shows it
  1080p-av1  4.22 Mbps     ~5.0 MB   — AV1, not every player shows it

› Quality: 720p (2.56 Mbps)
› Writing the MP4…
✓ Saved ~/Videos/WonderBurst - 2026-12-22 - 🌹✨ A ROSE THAT BLOOMS INTO 2027 🎆❤.mp4 (3.1 MB)
```

What there is and what there is not:

- **Up to 720p in H.264**, the format every player opens. A Facebook video comes
  as two finished MP4 files, picture and sound together — typically 720p and
  360p, sometimes only a small one for an old upload. A vertical reel is named by
  its shorter side, so a 720x1280 reel is `720p`. In the rare case Facebook hands
  over a file that is not H.264, its name says so (`480p-vp9`).
- **Larger sizes when you ask for them.** Where Facebook has a larger picture, it
  is VP9 or AV1, and the name says which: `1080p-vp9`, `1440p-av1`. An MP4 can
  hold both, and current browsers, VLC and most phones play them, but many TVs
  and older players show no picture. So they stand at the end of the list, and
  only the full name takes one: `--quality 1080p-vp9`. With `best`, no
  `--quality` in a script, or a plain `--quality 1080` you get the H.264 file, and
  the last of these says what else there is. For some old videos it matters most:
  the H.264 file is 224p and the VP9 one 1080p. When the best H.264 file is under
  480p, a run without the list says so at the end and names the larger size. Many of these sizes have their
  sound in a second file. Both are fetched, each resuming on its own, and joined
  without re-encoding. `--from`, `--to`, `--length` and `--split` work on them and
  fetch only the pieces around each cut. A size named in full that the video does not have is replaced by the
  next smaller H.264 one, with a message saying so.
- **Videos and reels of any length**, uploaded last week or years ago, two-hour
  documentaries included. A whole video is fetched in pieces and
  [resumes](#how-it-works) when interrupted, like a stream. `--from`, `--to`,
  `--length` and `--split` work too, but there ffmpeg seeks in the file on
  Facebook's side, so an interrupted range or part starts again. (One of a size
  with its sound in a second file does resume.)
- **No listings.** Facebook does not show a page's videos to a visitor who is
  not logged in, so `--list`, `--all` and `--clips` say so instead of listing.
  A page link, or `any-dl facebook <name>`, is refused the same way.
- **Most recorded live broadcasts are not available.** Facebook keeps them, and
  anything private, removed, or limited to some countries or ages, behind a
  login. Its page then says nothing about the video at all, so these cannot be
  told apart and get one message. A broadcast still under way is refused as
  such; recording Facebook live (`--live`) is not supported.
- **A share link that leads to a post** (some `/share/v/` links do) cannot be
  followed without logging in. Open it in a browser and copy the video's own
  address.
- **`--json`** gives the post's first line as the title (a Facebook video rarely
  has a title of its own), the page or person as `channel`, the publication time,
  length and views (`0` where the page shows no count),
  and `provider: "facebook"`, `kind: "vod"`. A size whose sound is a file of its
  own has that file's address in `soundUrl`.

### Choosing a quality

With no `--quality`, the download opens a list instead of silently taking the
best one — because "best" on an eight-hour stream is several gigabytes, and it is
better to know that first:

```
? Select quality — ↑/↓ move, Enter select, q quit
❯ 1080p60  1920x1080  8.66 Mbps     ~3.6 GB   (recommended)
  720p60   1280x720   3.33 Mbps     ~1.4 GB
  480p30   852x480    1.34 Mbps   ~573.6 MB
  360p30   640x360    0.63 Mbps   ~270.4 MB
  160p30   284x160    0.23 Mbps    ~98.7 MB
```

Sizes cover the range actually being fetched, so they shrink with `--from`/`--to`,
`--length` and `--chapter`.
They are derived from the playlist's advertised bitrate, which is a *peak*
figure, so expect the real file to come in a few per cent under. Picking an entry
starts the download — there is no second confirmation.

Free disk space is checked against those estimates, and anything that will not
fit is called out before you commit to it:

```
? Select quality (7.8 GB free) — ↑/↓ move, Enter select, q quit
❯ 1080p60  1920x1080  8.66 Mbps    ~29.5 GB   — not enough space
  720p60   1280x720   3.33 Mbps    ~11.4 GB   — not enough space
  480p30   852x480    1.34 Mbps     ~4.6 GB
```

Choosing one of those asks for confirmation, defaulting to no. With `--yes` or no
terminal there is nobody to ask, so it fails instead of filling the disk. If the
free space cannot be read, the check is skipped rather than guessed at.

Clips get the same list where the site serves more than one size. There is less
to show — Twitch states a height and sometimes a frame rate, but no width and no
bitrate, so there is nothing to estimate a size from and those columns are left
out rather than filled with "unknown":

```
? Select quality (88.7 GB free) — ↑/↓ move, Enter select, q quit
❯ 1080p   (recommended)
  720p
  480p
  360p
```

A clip served as a single file skips the question, as it always did.

Passing `--quality` skips the list entirely, as do `--yes` and any run without a
terminal, which keeps scripts and CI working exactly as before.

### Where files land, and what they're called

By default the file is written to the current directory, like any other CLI tool.
To have one fixed destination no matter where you run the command from, set
`ANY_DL_DIR` once:

```bash
echo 'export ANY_DL_DIR="$HOME/Videos/kick"' >> ~/.bashrc
```

`--dir` always overrides it, and `--channel-dir` adds a per-channel subdirectory:

```
~/Videos/kick/xmerghani/xmerghani - 2026-08-07 - LAST DANCE GTA RP.mp4
```

A relative `--output` name lands inside that directory too. An absolute one is
taken exactly as written: `-o /tmp/x.mp4` writes `/tmp/x.mp4`, whatever
`--dir`, `ANY_DL_DIR` or `--channel-dir` say.

Filenames are built as `<channel> - <date> - <title>.mp4`. Stream titles
tend to end in a run of chat commands that describe nothing, so those are stripped,
along with exclamation marks (which upset shell history expansion) and anything a
filesystem rejects.

A channel that streams twice in a day under the same title gives both VODs the
same name. When the files already under a name belong to another video — the
link in a finished MP4's metadata, the `.parts.json` of a `--split` download or
the resume state of an unfinished one says so — the new one is saved with its
id added: `<channel> - <date> - <title> [<id>].mp4`, and its `--split` parts
as `<channel> - <date> - <title> [<id>] - part 01.mp4`. It never resumes into,
overwrites or replaces the other video's files. Each keeps its name on later
runs, so both resume where they stopped; with no clash the name is exactly what
it always was. The same goes for `--output` and `--output-template`.

Accents are folded to plain ASCII, so names survive being moved between
filesystems, shells and machines: `STREAMERÓW` → `STREAMEROW`, `Łódź` → `Lodz`,
`Straße` → `Strasse`. Scripts with no ASCII equivalent — Cyrillic, Greek, CJK —
are left as they are, since folding them would destroy the name rather than
simplify it.

A long title is shortened to fit. File systems limit a name to 255 *bytes*, and
a character in Japanese or Chinese takes three of them, so the name is capped in
bytes as well as characters, with room left for an id, a ` (2)`, a
` - part 03` and the resume file next to an unfinished download. The cut falls
between whole characters, never halfway through one or through an emoji.

```
before:  LAST DANCE GTA RP - STREFA.RP [DAY 1]| !sklep !skins !holy !swap !steel
after:   xmerghani - 2026-08-07 - LAST DANCE GTA RP - STREFA.RP [DAY 1].mp4
```

#### Your own naming: `--output-template`

To arrange a library your own way, give a pattern. Each `/` in it is a folder,
created under the output directory as needed, and fields in braces are filled in
from the video:

| Field | Value |
| --- | --- |
| `{channel}` | the channel name |
| `{date}` | the stream's start date, `YYYY-MM-DD` |
| `{title}` | the title, with the trailing chat commands removed as above |
| `{id}` | the VOD or clip id |
| `{quality}` | the quality downloaded, e.g. `1080p60` (`original` for a clip served as one file) |
| `{provider}` | `kick`, `twitch` or `facebook` |
| `{kind}` | `vod` or `clip` |

```bash
any-dl https://www.twitch.tv/videos/2910652115 --from 0 --to 15 -q 160p30 --yes \
  -d ~/Videos --output-template "{channel}/{date} - {title} [{quality}]"
```

lands in:

```
~/Videos/ewroon/2026-10-25 - [ENES CC]🔥QSMP EWRON POLSKA🔥DZIEN 5 VODY na [160p30].mp4
```

When the pattern uses `{quality}` and no `--quality` is given, the name is
worked out once you have picked one, so the `File:` line comes after the
`Quality:` line rather than before the picker.

Every value is cleaned the same way the default name is — accents folded,
characters a filesystem rejects removed, trailing dots and spaces trimmed,
reserved Windows names such as `CON` avoided, and each value and each folder
capped in length. A value can never add a folder or step out of the output
directory: a title containing `/` or `..` just loses those characters. Folders
that come out empty, say `{date}` on a video with no start date, are left out.
`.mp4` is added unless the pattern already ends in it.

A field the tool does not know stops the run straight away, before anything is
fetched, and lists the ones it does:

```
✗ Unknown field in --output-template: {titel}
  Available fields: {channel} {date} {title} {id} {quality} {provider} {kind}
```

It works with everything else: `--dir` and `ANY_DL_DIR` choose where the pattern
starts, `--channel-dir` adds its folder first, an existing file still gets
` (2)` rather than being overwritten, an interrupted download resumes when the
same command runs again, and `--split` parts land beside the pattern's file as
`<name> - part 01.mp4` (`<name> - part 01 - <game>.mp4` with `--split
chapters`). `--json` and `--list --json` are unaffected. Without a
template, names are exactly what they always were.

### Driving it from another program

Three things make this usable as a backend rather than only at a prompt.

Every item, wherever it came from, is described by the same fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | number | currently `1`; bumped only when a field is removed or changes meaning, never when one is added |
| `provider` | string | which site it came from: `kick`, `twitch` or `facebook` |
| `kind` | string | `vod` or `clip`; `live` for a broadcast under way (`--live --json`) |
| `id` | string | the site's own identifier for the item |
| `channel` | string | the account it belongs to |
| `title` | string | the title as the site gives it, chat commands and all |
| `startTime` | string or null | when it started (a clip: when it was made), in UTC, e.g. `"2026-12-22T03:20:20Z"` |
| `durationSec` | number or null | its length in seconds; `null` for a live broadcast, or when the site does not say |
| `views` | number | view count, `0` when the site does not say; for `live`, the number watching now |
| `category` | string or null | the game or category |
| `webUrl` | string | the page a person would open |

**A channel listing as JSON**, for polling a channel for new streams:

```bash
any-dl twitch somechannel --list --json -n 5
```

Entries carry the fields above and nothing else. The stream URL is deliberately
absent: producing one means fetching every playlist, and a listing has to stay
cheap enough to poll.

A channel with nothing to list prints `[]` and exits 0, with `--clips` too, so
an empty channel can be told from a failure. A channel that does not exist, or a
site that cannot be reached, prints nothing on stdout and exits 1. Without
`--json`, an empty listing is still an error.

**Metadata and the direct stream URL** for one VOD, without downloading:

```bash
any-dl <url> --json
```

That adds five fields to the ones above:

| Field | Type | Meaning |
| --- | --- | --- |
| `sourceUrl` | string | the stream to hand to a player or to ffmpeg: the variant's media playlist, or a clip's MP4 |
| `soundUrl` | string or null | the sound, where `sourceUrl` is a picture without any (a Facebook size such as `1080p-vp9`); `null` when it is inside, which is nearly always |
| `selectedQuality` | string | the variant `--quality` picks (`best` without it), e.g. `"1080p60"`; `"original"` for a clip served as one file |
| `availableQualities` | array of strings | every variant on offer, best first, then the ones only taken by name (Facebook's `1080p-vp9`); empty for a clip served as one file |
| `chapters` | array of objects | what was played and when, as `{ "title", "startSec", "durationSec" }` |

`chapters` is measured against the whole VOD. It is always an array, empty for
a Kick VOD, a clip, a live broadcast, or a Twitch VOD that stayed on one game —
Twitch only marks a broadcast up when the game changes.

```json
"chapters": [
  { "title": "Fortnite", "startSec": 0, "durationSec": 6532 },
  { "title": "Exodus", "startSec": 6532, "durationSec": 5322 }
]
```

Clips are described the same way. Where a site serves one in several sizes,
they are listed like a VOD's — Twitch reports a height and sometimes a frame
rate, but no width and no bitrate, so a clip carries no size estimate. A site
that serves a single file gives an empty `availableQualities` and
`"original"` as the selection.

**Progress as NDJSON on stdout**, one object per line, roughly twice a second:

```bash
any-dl <url> --from 0 --to 30 -q 720p60 --yes --progress json
```

```json
{"event":"progress","seconds":10,"totalSeconds":30,"bytes":7645324,"estimatedBytes":11921794,"ratio":0.33333,"speed":8.984725965858042}
{"event":"progress","seconds":20,"totalSeconds":30,"bytes":10923678,"estimatedBytes":11921794,"ratio":0.66667,"speed":12.38390092879257}
{"event":"combining","seconds":0,"totalSeconds":30,"bytes":48,"estimatedBytes":11921794,"ratio":0,"speed":0}
```

A stream, or a whole Facebook video, is fetched and then combined into the MP4,
and the two phases report separately: `progress` while the pieces are arriving, then `combining` for the
pass that writes the file. Both carry the same fields and each counts from zero,
so a reader that only knows `progress` should ignore other events rather than
treat them as one run — otherwise the ratio appears to restart. Clips are a
single file and emit `progress` only. The `combining` ratio is measured against
the length of what was fetched, so it is a number for a whole VOD as well as for
a `--from`/`--to` range (4.7.2 and earlier left it `null` without a range).

| Field | Type | Meaning |
| --- | --- | --- |
| `event` | string | `progress` or `combining`; the other events are below |
| `seconds` | number | how much of the requested range has been written, in seconds of video |
| `totalSeconds` | number or null | the length of the requested range; `null` while recording live |
| `bytes` | number | bytes written so far in this phase |
| `estimatedBytes` | number or null | the expected size, from the playlist's advertised bitrate (when combining a live recording, the size recorded); `null` while recording live or when unknown |
| `ratio` | number or null | `0` to `1`, rounded to five places; `null` when there is no total to measure against |
| `speed` | number | seconds of video per second of waiting (a multiple of realtime), not rounded |

With `--batch` or `--all`, every `progress` and `combining` line also carries
`item` — its position in the batch, counting from 1 — and `id`, the VOD or clip
id, so lines from different items can be told apart. Each item then ends with
one `item` line saying how it went:

| Field | Type | Meaning |
| --- | --- | --- |
| `item` | number | its position in the batch, counting from 1 |
| `total` | number | how many items the batch has |
| `id` | string or null | the VOD or clip id; `null` when the item failed before it was identified |
| `status` | string | `saved`, `skipped` (already on disk), `failed` or `stopped` (Ctrl+C) |
| `file` | string or null | the absolute path of the file written or found; with `--split`, the name the parts are numbered from (the first part itself, for renamed parts recognised by their metadata) |
| `reason` | string or null | why it failed; `null` otherwise |
| `skippedBy` | string or null | for a skipped item, how the file on disk was recognised: `name` (under the name this run would give it) or `id` (by the link in its metadata, after a rename, a move or a title edited on the site); `null` otherwise |

```json
{"event":"item","item":1,"total":2,"id":null,"status":"failed","file":null,"reason":"Twitch has no video 9999999999.","skippedBy":null}
{"event":"progress","seconds":0,"totalSeconds":10,"bytes":17508,"estimatedBytes":310135,"ratio":0,"speed":0,"item":2,"id":"2963389851"}
{"event":"combining","seconds":0,"totalSeconds":10,"bytes":75,"estimatedBytes":310135,"ratio":0,"speed":0,"item":2,"id":"2963389851"}
{"event":"item","item":2,"total":2,"id":"2963389851","status":"saved","file":"/videos/moistcr1tikal - 2026-12-19 - Bodycams then gaming.mp4","reason":null,"skippedBy":null}
```

And an item found on disk after it was renamed:

```json
{"event":"item","item":1,"total":1,"id":"DelightfulModernSandstormPogChamp-naCORUnyW-uWir2s","status":"skipped","file":"/videos/funny one.mp4","reason":null,"skippedBy":"id"}
```

A single download writes exactly what it always has: no `item` fields and no
`item` lines.

With `--live`, `progress` lines keep the same fields, with what cannot be known
left `null` — there is no total, so `totalSeconds`, `estimatedBytes` and
`ratio` are null — and add three more:

| Field | Type | Meaning |
| --- | --- | --- |
| `live` | boolean | always `true`; present only on a recording's `progress` lines |
| `advertSeconds` | number | adverts left out so far, in seconds |
| `missedSeconds` | number | broadcast that passed while it could not be fetched, in seconds |

and three events of their own:

| Event | Fields | When |
| --- | --- | --- |
| `advert` | `seconds` | after each advert left out, with its length |
| `missed` | `seconds`, `reason` | after each stretch that could not be fetched; `reason` is `window` (it left the playlist before it could be fetched, as after a lost connection), `failed` (a piece kept failing) or `lost` (recorded by an earlier run, but gone from the file, as after a power cut) |
| `waiting` | `provider`, `channel`, `nextCheckSec` | with `--wait`, once before each check while the channel is not live, or its stream cannot be opened yet |

When the recording stops, it is combined into the MP4 with `combining` lines as
usual. Those do carry `totalSeconds` and `ratio`, since the recorded length is
known by then.

```json
{"event":"waiting","provider":"twitch","channel":"moistcr1tikal","nextCheckSec":60}
{"event":"advert","seconds":30.235}
{"event":"progress","seconds":10,"totalSeconds":null,"bytes":366788,"estimatedBytes":null,"ratio":null,"speed":0.26,"live":true,"advertSeconds":30.235,"missedSeconds":0}
```

`--live --json` describes the broadcast with the fields of `--json`:
`kind: "live"`, the broadcast's id, `startTime` when it went live,
`durationSec: null`, `views` as the number watching, `webUrl` the channel page
and `chapters` empty.

Parse this rather than the human-readable display, which is free to change. In
`--progress json` mode nothing else is written to stdout, so the stream is safe
to read line by line. Exit codes are listed [below](#exit-codes), and errors go
to stderr.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | success; with `--live`, also a recording stopped with Ctrl+C, since the file is saved |
| `1` | error (bad arguments, VOD unavailable, channel not live, ffmpeg failure, no target and no terminal to ask for one, …); with `--batch` or `--all`, at least one item failed |
| `75` | stopped because the disk is full (`--split`), or nearly full (`--live`, which saves what it has first); free space and run it again. Also `--live` stopping after fifteen minutes without a connection, with what it had saved |
| `130` | cancelled by the user (Ctrl+C, `q` in a picker, or "no" at a prompt); with `--batch` or `--all`, Ctrl+C part way; with `--live`, Ctrl+C while waiting or before anything was recorded |

---

## How it works

Four steps, no magic. The first differs per site; the rest are shared.

**1. Read the VOD metadata.**

*Kick* is behind Cloudflare, which refuses a client that claims to be Chrome
without connecting like one, so this tool does not claim to be: a plain request
with a generic user-agent is answered. Looking up a channel can still be refused
after many requests in a row. Instead of installing a browser-automation
framework for that case, it launches a Chrome you already have with
`--dump-dom` and reads the JSON straight out of the rendered page.

*Twitch* needs none of that: its GraphQL API answers an ordinary request. The
queries are written out in full rather than sent as *persisted queries* — an
operation name plus a hash of a query Twitch already knows. Hashes are what most
tools use and they are the usual reason those tools break, because Twitch
rotates them whenever the schema moves and every client pinned to an old hash
fails on the same afternoon. Sending the query itself costs one larger request
and survives those changes.

Twitch answers only the first page of a listing — the next one is refused with
an integrity check, which a token fetched without its web player does not pass — so listings
are made of first pages asked for in ways that reach different things. A
channel's VODs are the newest 100 and the oldest 100. Its clips are asked for
by time window: Twitch files each clip under the ten-minute stretch it was made
in, and a window's first page is its 100 most viewed clips, so a window that
holds more is split in two until every half fits. That reaches all of a
channel's clips, and newest first is the windows walked newest first.

A Twitch VOD's chapters — the markers its player shows for each game played —
come from the same API, in a second query sent alongside the first, so they cost
no extra wait. They are shown before the download starts, timed against the
whole VOD so they can be handed straight to `--from`:

```
› trying to master the art of forknife first person mode...
› 2026-12-18 21:16 · 13:54:37 · Fortnite · 300,574 views
› Chapters:
›          00:00:00  Fortnite
›          01:48:52  Exodus
›          03:17:34  Just Chatting
›          03:19:34  World of Warcraft
›          10:44:31  Lost Ark
› Range:   01:45:00 → 01:55:00
```

If Twitch cannot produce them, the download goes ahead without.

*Facebook* has no API a visitor can use, so the video's own page is read: the
page a browser gets carries a few dozen JSON blocks, and among them the video
with two finished MP4 files, picture and sound together. The page also
describes related videos in exactly the same shapes, so everything is matched
on the video's id. The title, owner, time and view count come from wherever the
page says them, which differs between a post and a reel. The page is asked for
with a bare `Mozilla/5.0` user-agent and a browser's navigation headers: a full
Chrome user-agent without them is sometimes answered with 400. The first 64 KB
of each file are then read for its picture size and codec, which is how the
qualities get their names. A short or share link is opened first and the id
read off where it lands. The page lists only what it thinks the browser can play,
and to that bare user-agent it names H.264 alone. So when the larger sizes can
matter — for the list, `--qualities`, `--json`, a `--quality` above what there
is, or a best H.264 file under 480p — the page is asked for once more as Firefox
would, and the VP9 or AV1 sizes are read from it. In the last case that happens
while the video downloads, and is given up on two seconds after it is saved.

**2. Ask each site for the stream.** In December 2026 Kick gave every VOD a new
id and stopped putting the stream URL in its listings: the old endpoints now
return an empty `source` or a 404. The site's own player instead posts to
`web.kick.com/api/v1/stream/<id>/playback`, and so does this tool. The answer
offers a playlist behind an ad-insertion proxy, but its thumbnail URL points into
the plain recording, and the master playlist sits right next to it. Some VODs
come back without a thumbnail; for those the proxy's own playlist is read, since
its segments point straight into the same recording. Either way, that recording is
what gets downloaded: the stream exactly as it was recorded, with nothing spliced
in. The ids are UUIDv7, whose first 48 bits are the stream's start time, which
fills in the date when the listing cannot be read. Twitch ids are plain numbers.

**3. Pick a quality.** The metadata leads to an HLS master playlist — on Kick's
CDN directly, on Twitch via a signed playback token. Either way it is parsed
into variants (typically 1080p60 / 720p60 / 480p30 / 360p30 / 160p30), sorted by
bitrate, and `--quality` selects one. Clips are plain MP4s and skip this step,
as do Facebook videos, whose files are the qualities.

**4. Download.** A stream is not one file: it is a playlist of ten-second pieces.
Those pieces are fetched here — several at once, written strictly in order — and
ffmpeg is then handed the finished local file to copy into an MP4 with `-c copy`,
so there is **no re-encoding**: bit-for-bit the same video and audio the site
served. Because the pieces are fetched here rather than by ffmpeg, a download can
stop and be resumed, one bad response costs one piece instead of the whole
transfer, and `--from` picks the right pieces instead of reading through
everything before them.

A piece that fails is tried four times in all, a few seconds apart. A
connection that goes silent for 30 seconds counts as a failure rather than
something to wait on, an empty answer is not taken for a piece, and a server
that answers `429` or `503` with a `Retry-After` of up to a minute is waited
out for that long; one asking for longer fails the piece at once and says how
long it asked for. When a piece cannot be had, the run stops with the reason
(`the connection was refused`, `HTTP 404`, …) and what was fetched is kept for
the next run. The playlist itself gets three tries on a server error or a
dropped connection; a `404` or `403` there is an answer and ends the run at
once. A file ffmpeg reads straight from its address (clips, and a range or a
`--split` part of a Facebook video) is given a 30-second read timeout so a
silent connection reconnects, and a download that has written nothing for two
minutes even so is stopped with an error rather than left waiting.

The pieces come in one of two formats. Kick, and older Twitch VODs, serve
MPEG-TS, where every piece stands alone and they join by appending. Since
December 2026 many Twitch VODs are fragmented MP4 instead: the playlist names an
initialisation segment holding the codec setup, and each piece is meaningless
without it. For those, that segment is written once at the start of the file and
the pieces follow it, which is itself a valid MP4 that ffmpeg copies the same
way. A resumed download checks that the file still begins with it before adding
anything. After the broadcaster has reconnected the playlist may name another
one; if it holds the same thing the video is saved as usual, and if not you are
told where it changes, to save each side with `--to` and `--from`. The clock in
the pieces has usually moved on during such a break, which would leave the
picture standing still; that is closed up before ffmpeg gets the file. A live
recording has it done piece by piece as it is written, also where an advert was
left out or a piece could not be had. Encrypted streams are not supported.

The same pass writes the chapters into the MP4. They are handed to ffmpeg as a
small metadata file alongside the video — still no re-encoding — after being
moved to the range being saved: a slice starting at 01:45:00 has Exodus begin at
00:03:52 rather than 01:48:52, a chapter cut by either edge is shortened, and the
ones outside the range are left out. Each `--split` part gets its own, and
`--split chapters` cuts the parts at the chapters themselves.

The pieces accumulate in a `.part` file beside the output, along with a small
file recording how far it got. Both disappear once the MP4 is written; if the
download stops, both stay, and running the same command again continues from
there.

Every cut of a video has the same name as the whole of it, so what is unfinished
is told apart by the range noted in that small file. Running another range beside
an interrupted download leaves it as it is and works in `<name>.mp4.2.part`, or
the first number that is free; each is found again when its own range is asked for,
even if another one has been saved as `<name>.mp4` since. Nothing unfinished is
removed for being old. A run that works beside one says so, in a line beginning
with `Kept:` that has its range, its size and the name of the file, so that it can
be finished or deleted. An unfinished `--live` recording is stepped around the same
way.

Asking for the same range in another quality does start its partial over.

A whole Facebook video is not a playlist but one finished MP4. It is fetched the
same way all the same, two megabytes at a time, and the `.part` file is then
simply the beginning of that MP4. Its address is signed anew on every run and
says nothing about whether the file is still the same, so before adding to an
earlier `.part` its size and its first and last 64 KB are compared with what the
site has now, along with the `ETag` where one is sent. Any difference means
starting over rather than joining two files. An address that expires part way is
looked up again. When the site will not serve parts of the file, or there is
room for the video but not for it twice, ffmpeg reads it straight from its
address instead; a message says so, because that download cannot be resumed. A
`.part` file some other program left under the same name is not touched.

A Facebook size with its sound apart is two such files, `.part` and
`.sound.part`, each checked and resumed on its own. The sound comes first: it is
small, and if it cannot be had there is no point in the rest. ffmpeg then copies
both into the MP4, which is checked for a sound as long as the picture before the
working files go, so a video never comes out mute without a word. ffmpeg 4.4 is
enough for that; it misplaces the sound of such files by a tenth of a second, and
the download works around it.

Both files consist of short fragments, five seconds of picture or two of sound,
with an index of them at the start. For `--from` and `--to`, and for each `--split` part,
only that index and the fragments that hold the range are fetched. Each fragment of the picture begins with
a keyframe, so the MP4 holds up to five seconds more before the start of the range,
with a note telling the player to begin at the exact place; the sound begins at the
same keyframe, so a player that ignores the note is early but still in sync. An
index that is missing, or does not cover the whole video, is an error.

**This needs roughly twice the final size while it runs**, since the pieces and
the MP4 built from them are on disk together until the last moment. The picker
and the space check both account for that, so a quality that would not survive
the assembly is flagged before it starts rather than two thirds of the way in.

Progress is the count of what has been written against the duration you asked
for, so the percentage and ETA are real rather than guessed.

```
  █████████░░░░░░░░░░░░░░░   36.2%   ETA 00:00:34
  00:43:11 / 01:59:21   87.3 MB / ~241.2 MB   3.0 MB/s
```

When the last piece has arrived, the local file is copied into its MP4 container
and the working files are removed:

```
› Combining 73 parts…
  █████████████░░░░░░░░░░░   54.6%   ETA 00:00:04
  00:06:33 / 00:12:00   153.0 MB / ~280.0 MB   92.4 MB/s
```

This pass gets its own bar because on a long stream it is minutes of work, and a
line that just says "combining" tells you nothing about how much longer. It
reads from disk rather than the network, so it runs far faster than the fetch
did.

Reading left to right on the second line: how much of the requested range has
been written, how large the file is against its projected final size, and the
transfer rate. The projected size is extrapolated from bytes actually received
rather than the playlist's advertised bitrate, so it sharpens as the download
proceeds. On a terminal under 72 columns this collapses to a single compact line.

There is also a multiple of realtime — how many seconds of video arrive per
second of waiting. That drives the ETA but is not displayed, since it means
nothing without knowing what it measures. It does appear when output is not a
terminal, where the reader is a log rather than a person:

```
› 00:03:36 · 35.3 MB · 49.2x realtime
```

### Project layout

```
bin/any-dl.js           entry point and top-level error handling
src/providers/          one module per supported site, plus the registry
src/providers/kick.js   Kick endpoints, link parsing, playback requests
src/providers/twitch.js Twitch GraphQL, link parsing, playback tokens
src/providers/facebook.js Facebook video pages, link parsing, file probing
src/contract.js         the machine-readable output shapes, built explicitly
src/http.js             plain HTTP, for everything that needs no browser
src/browser.js          Chrome detection + reading the Cloudflare-protected API
src/hls.js              master playlist parsing and quality selection
src/segments.js         media playlist parsing and range selection
src/downloader.js       fetching segments, in order, with resume and retry
src/join.js             picture and sound served as two files: index, lengths, ffmpeg 4.4
src/single-file.js      fetching a video served as one MP4 in ranges, so it resumes
src/working.js          which .part file a download uses, so a cut and the whole do not share one
src/live.js             --live: polling a live playlist, leaving adverts out, and
                        --from-start: following the site's own recording
src/parts.js            --split planning, --replan and the parts register
src/lock.js             one run per output file, so two cannot corrupt each other
src/ffmpeg.js           ffmpeg detection, remux, progress parsing
src/chapters.js         fitting chapters to a range, and the file ffmpeg reads them from
src/prompt.js           arrow-key list picker and prompts (no dependencies)
src/cli.js              orchestration, for one item or a batch of them
src/batch.js            --batch and --all: the list, the order, clip filters, what is already saved
src/mp4tags.js          an MP4's tags read from its header, to recognise saved files
src/args.js             argument parsing and the option table
src/range.js            --from, --to and --length turned into one range
src/stretch.js          the stretch of the video and the quality a file says it holds, written and read back
src/completion.js       bash, zsh, fish and PowerShell completion, generated from that table
src/history.js          the channels looked up before, offered by completion
src/ui.js               colours and formatting
src/naming.js           file names: the default, --output and --output-template
src/util.js             sanitising, timecodes, date handling
```

---

## Troubleshooting

**`Kick refused the request (HTTP 429).`** (or 403)
Too many requests in a short time, most often. Wait a minute and run the command
again, or install any Chromium-based browser (or set `CHROME_PATH` to one) so
there is something to fall back on. See [Requirements](#requirements).

**`Kick keeps refusing the playback request (HTTP 403).`** (or 429)
Kick at times refuses to hand out VODs for some minutes and then serves the same
ones again. The run asks again after 5 and then 20 seconds, or after as long as
Kick asks for if that keeps the whole wait under a minute, before it gives up.
In a bulk run the item then counts as failed, and the ones after it are asked
again only once, two seconds later, until Kick serves one, so a refusal that
lasts does not hold up a long list. Run the same command later: it fetches what is missing.

**`ffmpeg was not found on your PATH.`**
Install ffmpeg, or set `FFMPEG_PATH`. Note that some bundled/static ffmpeg builds
crash under WSL2 — if you hit a segfault, use your distribution's package instead.

**`The Kick API did not return JSON.` / Cloudflare challenge**
Cloudflare occasionally serves an interstitial. Wait a few seconds and retry — the
clearance cookie is cached in a temporary Chrome profile, so it usually only happens
on the first run. It can only happen on Kick, after an ordinary request was refused.

**`VOD … has no playable source.`**
The stream is private, was deleted, or Kick has pruned it. If you passed a bare
new-style id, use the full link that includes the channel name instead.

**`Twitch has no video …`**
It was deleted, or it expired — Twitch keeps VODs for a limited time, and for
non-partnered channels that is a fortnight.

**`Twitch will not play video …`**
The VOD is subscriber-only. This tool uses no account and bypasses no access
control, so there is nothing to be done about it here.

**`Facebook does not show this video to a visitor who is not logged in.`**
The video is private, removed, limited to some countries or ages, or a
recorded live broadcast, which Facebook mostly keeps behind a login. This tool
uses no account. If the same link plays in a private browser window, please
[report it](https://github.com/SwierczKacper/any-dl/issues/new/choose).

**`Could not reach www.facebook.com` / `video-….fbcdn.net`**
Facebook's hosts have IPv6 addresses as well as IPv4 ones; on a network where
IPv6 goes nowhere and connections are slow to open (a VPN, say), Node used to
give up on IPv4 after 250 ms. That wait is now two seconds. If it still happens,
`NODE_OPTIONS=--dns-result-order=ipv4first any-dl …` makes IPv4 the first try.

**`<channel> is not live on … right now.`**
`--live` records a broadcast under way. Add `--wait` to start as soon as the
channel goes live, or use `-l` to list the VODs of past broadcasts.

**`ffmpeg produced an empty file — nothing was downloaded.`**
The `--from`/`--to` range was shorter than the distance to the next keyframe.
Nothing is re-encoded, so copying can only start at a keyframe, and a range of a
few seconds can fall entirely between two of them. Ask for 10 seconds or more.

**The CDN returns HTTP 404**
Old VODs get pruned. Nothing can be done about that.

**The download is slow**
`-c copy` means the bottleneck is your connection, not your CPU. 30–60× realtime is
typical; an 8-hour 1080p60 VOD is roughly 25–30 GB.

---

## FAQ

**My other Kick downloader stopped working — why?**
In December 2026 Kick gave its VODs new ids and stopped returning a stream URL
from the endpoints most tools read: the channel listing now carries an empty
`source`, and `api/v1/video/<id>` answers 404. This tool asks the player's own
playback endpoint instead. See [How it works](#how-it-works). Links copied before
the change carry the old ids and no longer resolve; open the VOD on Kick again
for its current link.

**Does this work on live streams?**
Yes, with `--live`: it records from the moment you run it until the stream ends
or you press Ctrl+C, `--wait` starts it when the channel goes live, and
`--from-start` includes what was broadcast before you ran it. See
[Recording a live stream](#recording-a-live-stream). Once the broadcast is
over, its VOD downloads like any other.

**Does it download chat?**
No. It is on the [roadmap](ROADMAP.md) as an idea worth investigating, not as
something promised.

**Why is 1080p the highest Twitch quality I see?**
Because that is what Twitch offers to a viewer who is not signed in. Anything
above it is gated behind an account, and this tool deliberately uses none.

**Why is 720p the highest Facebook quality?**
It is the best one Facebook encodes in H.264, which is what every player opens.
The larger ones are VP9 or AV1, and turning those into H.264 means re-encoding,
which this tool never does. If your player shows VP9 or AV1, take one by its name:
`--qualities` lists them, `--quality 1080p-vp9` downloads it.

**Can I download all of a Facebook page's videos?**
No. Facebook shows a page's video list only to someone logged in, and this tool
uses no account. Videos and reels download one link at a time, or from a list
of links with `--batch`.

**Why does a Twitch download have silent stretches?**
Twitch mutes sections of a VOD when it detects copyrighted music. The audio is
already gone from what it serves, so nothing downstream can recover it.

**Can I get every clip of a Twitch channel, newest first?**
Yes. Twitch itself lists clips by views only and one page at a time, but it
takes a time window, so the tool asks for ever narrower windows until each one
fits a page — see [How it works](#how-it-works). `--sort date` is a real date
order, and `--min-views` or `--limit` stop it from asking for windows that
cannot add anything. Two limits remain, both on very busy channels and both
about clips nobody watched: when more than 100 clips were made within ten
minutes, only the 100 most viewed of those can be had, and the run says so
with the most views a missing one can have (a handful, in every case
measured); and clips with a single view come back as a slightly different
selection each time, so a repeated run can add a few.

**A bare channel name now asks which site — can I stop that?**
Yes: name the site (`any-dl twitch somechannel`), or set `ANY_DL_PROVIDER` once.
The question only exists because a name genuinely does not say where it lives.

**Is `--from` frame-accurate?**
No. Seeking happens at keyframe boundaries, so a cut can land a couple of seconds
off. That's the trade-off for not re-encoding — pass the file through a re-encode
afterwards if you need an exact cut.

**The file is bigger than my disk. Can I take it in pieces?**
Yes — `--split` saves it as several files instead of one:

```bash
any-dl <url> --split auto      # parts sized to fit the free disk
any-dl <url> --split 2h        # two hours per part
any-dl <url> --split 10GB      # about ten gigabytes per part
any-dl <url> --split chapters  # one part per game played (Twitch)
```

It downloads parts one after another, and stops with exit code `75` when the
disk can no longer hold the next one. Move the finished parts somewhere else and
run **the same command again** — it carries on from the next part.

What is done is recorded in a `.parts.json` file beside the output, not worked
out from which files are present, precisely because you are going to move the
finished parts away. **Keep that file** until everything is downloaded; delete
the parts freely. Once the last part is written it stays behind, marked
complete: running the same command again then says so instead of downloading
the stream a second time, and a script can read it to tell a finished run from
one that never started. To download everything again, delete it together with
the parts still beside it. (`--all` and `--batch` can do without the file once
every part is there — see [Downloading in bulk](#downloading-in-bulk).)

Parts already there are never written over. If the name is taken by another
download of the same video — a different range, quality or choice of chapters,
or parts whose `.parts.json` is gone — the new one is numbered from `… (2)`,
with a `.parts.json` of its own, and says so. Run either command again and each
finds its own parts. Only a plan nothing was ever saved from, left by a run that
stopped before its first part, gives up its name:

```
› Parts:   saved as "moistcr1tikal - 2026-11-25 - Gta 6 (2) - part NN.mp4"; the plain name already has parts of another download of this video (range 00:00:00 → 00:01:00).
› Splitting into 5 parts of about 00:00:25.
```

The parts are planned once, when the download starts, and a run that resumes it
keeps that plan even if `--split` now says something else — `auto` in
particular works out to a different size whenever the free space has changed.
It says so:

```
› Kept the earlier plan of 4 x 00:00:30 (--split 20s now means 00:00:20); add --replan to re-cut the parts still to come, or delete /videos/t.parts.json and its parts to start over.
› 4 parts of about 00:00:30, 2 already done.
```

`--replan` re-cuts only the parts not saved yet, to the `--split` given with it.
Finished parts, their files and their names stay exactly as they are, the parts
still to come are numbered on from the last finished one, and the register keeps
a record of each re-cut. Use it when the disk has filled up and the next part no
longer fits (`--split auto --replan`), or when it has more room than before:

```
› Re-cut the 2 parts still to come into 3 of about 00:00:20 (parts 3-5); parts 1-2 are unchanged.
› 5 parts, 2 already done; the rest about 00:00:20 each.

› Part 3/5   00:01:00 → 00:01:20
```

It never happens by itself: re-cutting renames the files still to come, which a
script waiting for particular names would not expect. Finished parts keep the
"part N of M" they were saved with. If the new total needs another digit, the
new parts get it and the finished ones keep theirs, so a file manager that does
not sort numbers naturally may list them out of order. A `--split chapters` plan
follows the games and cannot be re-cut.

A Twitch VOD can be split while its stream is still running. Run the same
command again later and it carries on: finished parts stay as they are, moved
away or not, and new ones follow from where the last one ended:

```
› The video has grown since this download was planned, from 19:49:54 to 19:51:49: carrying on to its new end; the 3 finished parts are kept.
› 6 parts of about 00:00:45, 3 already done.
```

That needs a split with no `--to`. Each run goes up to the end of the video as it
is then, so the last part of every run may be a short one. With `--split chapters`
the last part is fetched again if its game went on, as one game is one file; the
games before it are kept. Kick gives a VOD no length until its stream is over, so
there `--split` asks for `--from` and `--to` until then.

A 22-hour stream at 1080p60 is 87 GB, and assembling it needs twice that at
once — which is why one file is not always an option.

**Can I get one file per game?**
On Twitch, yes: `--split chapters` cuts at the chapters the player shows, so
each game played becomes its own part, with the game in the file name and in the
title tag (`… (part 2/2: Exodus)`). It goes through the same machinery as any
other `--split` — the register, resuming, the free-space check before each part
— and respects `--from` / `--to`, keeping only the chapters the range touches,
cut at its edges:

```bash
any-dl https://www.twitch.tv/videos/2962393040 --from 1:46:40 --to 1:51:40 --split chapters
```

```
› Splitting into 2 parts, one per chapter.

› Part 1/2   01:46:40 → 01:48:52   Fortnite
› Combining 14 parts…
✓ Part 1/2: shroud - 2026-12-18 - trying to master the art of forknife first person mode - part 01 - Fortnite.mp4 (3.8 MB)

› Part 2/2   01:48:52 → 01:51:40   Exodus
› Combining 17 parts…
✓ Part 2/2: shroud - 2026-12-18 - trying to master the art of forknife first person mode - part 02 - Exodus.mp4 (4.8 MB)
```

A chapter of only a few seconds — a game opened and closed again — is folded
into its neighbour rather than saved as a file of its own. Kick has no chapters,
and Twitch marks them only when the game changes, so a single-game VOD has none:
those stop before anything is fetched and suggest a time-based split such as
`--split 2h`. Parts split by time are named exactly as before.

To keep only some of the games, name them with `--chapter`, once per game. The
other parts are not downloaded, and the ones kept are numbered from 1:

```bash
any-dl https://www.twitch.tv/videos/2962393040 --split chapters --chapter exodus --chapter "just chat" -q 160p30
```

```
› Splitting into 2 parts, one per chapter.

› Part 1/2   01:48:52 → 03:17:34   Exodus
› Combining 533 parts…
✓ Part 1/2: shroud - 2026-12-18 - trying to master the art of forknife first person mode - part 01 - Exodus.mp4 (150.4 MB)

› Part 2/2   03:17:34 → 03:19:34   Just Chatting
› Combining 13 parts…
✓ Part 2/2: shroud - 2026-12-18 - trying to master the art of forknife first person mode - part 02 - Just Chatting.mp4 (3.4 MB)
```

A game played twice in one stream matches twice, and each time becomes a part.
Which games were kept is part of what the `.parts.json` register is keyed on, so
running it again with other names makes a new plan, saved as `… (2)`, rather than
resuming one that leaves them out.

**Can I get just one game, without the rest?**
Yes, with `--chapter` and part of the game's name, ignoring case. The range is
the one `--split chapters` would give that game — until the next chapter
begins — so there are no timestamps to copy:

```bash
any-dl https://www.twitch.tv/videos/2962393040 --chapter "just chat" -q 160p30
```

```
› Chapters:
›          00:00:00  Fortnite
›          01:48:52  Exodus
›          03:17:34  Just Chatting
›          03:19:34  World of Warcraft
›          10:44:31  Lost Ark
› Range:   03:17:34 → 03:19:34   Just Chatting
```

A name that fits several chapters is refused rather than guessed at, with their
times, and so is one that fits none:

```
✗ "o" matches 4 chapters:
  00:00:00  Fortnite
  01:48:52  Exodus
  03:19:34  World of Warcraft
  10:44:31  Lost Ark
  Give more of the title to pick one, or add --split chapters to save each match as a file of its own.
```

A title equal to the name wins over titles that only contain it, so `--chapter
minecraft` picks "Minecraft" over "Minecraft Dungeons". `--chapter` is the whole
range, so `--from`, `--to` and `--length` cannot be added to it — the times it
prints under "Chapters:" can be given to them directly instead. It combines with
`--split 1h` and the like, cutting just that game by time, and with `--split
chapters` as above. A video without chapters (any Kick VOD, or a Twitch VOD of a
single game) stops before anything is downloaded.

For a cut that is not a whole game, `--length` saves working out an end time:
`--from 1:48:52 --length 90s` is `--from 1:48:52 --to 1:50:22`.

**How much free space do I need?**
About twice the size of the finished file. The pieces are assembled into a
`.part` file first, and ffmpeg writes the MP4 from it before the pieces are
removed, so both exist at once. A 7-hour stream at 1080p60 is ~26 GB of video
and therefore wants ~52 GB free.

If you are on WSL, note that `df` inside Linux reports the virtual disk's own
free space, which can be far more than the Windows drive backing it actually
has. This tool can only see the former.

**Can I resume an interrupted download?**
Yes. Ctrl+C leaves a `.part` file beside the output and tells you so; run the
same command again and it continues from the last piece it finished, re-fetching
at most what arrived in the last couple of seconds. The exceptions are clips,
and a range or a `--split` part of a Facebook video, which start again (unless it
is of a size with its sound in a second file, such as `1080p-vp9`). Running
out of disk is the same story: free some space and run it again. Change the
quality and it starts again, because that is a different set of pieces. Another
`--from` / `--to` range is a download of its own: the unfinished one is kept,
with a line saying where, and resumes when you ask for its range again. If you no
longer want it, delete the `.part` file and the `.part.state` beside it.

**Can I run the same download twice at once?**
No, and the tool now refuses to. Two runs share the `.part` file, the resume
state and the parts register, and the last one to write any of them wins: one
truncates the pieces the other is still assembling, ffmpeg reads a short file
and exits successfully, and you get a part that is missing half an hour of video
and recorded as finished. The second run stops with a message naming the process
that holds the file. Use `--output` if you really want two copies.

As a second net, the assembled file is measured against the pieces it was built
from — a result materially shorter than its input is reported as a failure, and
the pieces are kept so the next run can finish the job. If that next run finds
every piece still there and the result comes out short again, the pieces
themselves are at fault: they are removed, so the run after fetches them afresh
instead of combining the same short pieces every time.

**Does `--connections` make it faster?**
Sometimes, and less than you would hope. On a fast line one connection already
saturates it — eight was about 11% quicker end to end in testing here, and
sixteen was no better than eight. It earns its keep where round trips rather
than bandwidth are the limit. For Facebook videos no gain was measured at all.
The reason to fetch pieces individually is
resuming and retrying, not speed; `--connections 1` is a perfectly reasonable
setting.

**Why Chrome instead of a scraping library?**
Because a library that gets through Cloudflare needs a real browser engine anyway.
Using the browser directly keeps the dependency count at zero. It is only
started when Kick refuses an ordinary request, and never for Twitch or Facebook.

---

## ⚖️ Legal & disclaimer

**This project is not affiliated with, associated with, authorised by, endorsed by,
or in any way officially connected to Kick, Kick Streaming Pty Ltd, Twitch, Twitch
Interactive, Inc., Amazon, Facebook, Meta Platforms, Inc., or any of their
subsidiaries or affiliates.** The names "Kick", "Twitch" and "Facebook", their
logos, and all related marks are the property of their
respective owners and are used here only to describe what this software
interoperates with.

**This software is provided for personal, lawful use only.** It is a convenience
tool around ffmpeg: it reads publicly accessible metadata, fetches a publicly
accessible stream, and has ffmpeg copy it into an MP4. It contains **no DRM circumvention**, does not
bypass authentication, paywalls, subscriptions, or any access control, and cannot
access private, unlisted, or subscriber-only content.

**You are responsible for how you use it.** Before downloading anything, make sure
you have the right to do so. In particular:

- Downloading may be restricted by **the Terms of Service of the site you are
  downloading from**. Review them and comply with them — using this tool does
  not exempt you from that agreement.
- Streams are the **copyrighted work of the creators** who made them, and often
  contain third-party copyrighted material (music, games, video) as well.
- **Do not redistribute, re-upload, or monetise** downloaded content without
  permission from the rights holders.
- Personal exceptions such as private copying or fair use/fair dealing **vary by
  country** and may not cover your situation.
- Be considerate of the site's infrastructure: don't run this in bulk or hammer it.

**No warranty.** This software is provided "as is", without warranty of any kind,
express or implied, as set out in the [LICENSE](LICENSE). The authors and
contributors accept **no liability** for any claim, damage, loss, account
suspension, or other consequence arising from its use or misuse.

**This is not legal advice.** If you are unsure whether a particular use is lawful
where you live, consult a qualified lawyer.

**Unofficial and unstable.** No site here provides a public API for this, so the tool
relies on endpoints that can change or disappear without notice — as already happened
twice with Kick's changes to its video ids and endpoints. Expect occasional breakage.

If you represent any of these sites and would like this project changed or taken down,
please open an issue.

---

## Contributing

Issues and pull requests are welcome — especially fixes for API changes at either
site, and new sites: adding one means writing a single module, and
[CONTRIBUTING.md](CONTRIBUTING.md) walks through it.
There is no build step: clone it, edit it, run `node bin/any-dl.js` to try it.
Please add no required dependencies — the only one is `ffmpeg-static`, and it is
optional precisely so the tool still works when it is absent.

Tests use the built-in Node test runner, so there is still nothing to install:

```bash
npm test
```

They cover link parsing, playlist parsing, quality selection, ffmpeg argument
construction, filename and timecode handling, and the interactive prompts, plus
whole downloads — fetching, resuming, `--split`, the lock — run end to end
against a local server with a stand-in ffmpeg. The prompt tests run under a
real pty via `script(1)` and skip themselves on platforms without it.
Everything there is offline — nothing contacts either site.

Because of that, a separate check exercises the real thing:

```bash
npm run smoke
```

It reads the live API, resolves a VOD from whichever of a handful of channels
answers first, and copies about 12 seconds of the *lowest* quality before
deleting it. That is what catches an API move or a new id scheme. It runs daily
in CI and can be triggered by hand, but is deliberately **not** attached to pull
requests — both sites are third parties, and their downtime should not block work
here.

Work happens on short-lived branches (`fix/…`, `feat/…`, `docs/…`) merged into
`main` through a pull request once CI is green. `main` stays releasable, and
releases are SemVer tags.

## Author

Świercz Kacper — [swierczkacper.pl](https://swierczkacper.pl)

## License

[MIT](LICENSE) © 2026 Świercz Kacper — do what you like, at your own risk, keep the notice.
