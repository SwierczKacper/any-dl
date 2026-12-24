# Roadmap

What is planned, roughly in the order it is likely to happen. This is a
direction rather than a promise or a schedule, and it moves: a one-line issue
asking for something is the quickest way to push an item up the list.

Nothing here is claimed to work yet. For what does work today, see the
[README](README.md).

---

## More sites

The provider layer landed in 3.0.0, so each of these is a self-contained module
rather than surgery on the core. Twitch arrived in 4.0.0 and was the proof that
the interface holds: it needed no change to anything outside its own module.
YouTube needed two small additions, both optional for every other site: a
separate audio URL for ffmpeg to join, and a refusal an item can carry.

- **YouTube, past the first minute.** YouTube is a site here, but every
  stream address it hands out — to the iOS, Android and VR app clients alike —
  is served for roughly the first minute of the video and answered with 403
  past it (measured December 2026: the cut fell at ~62 s of a 635 s video,
  regardless of format). The rest needs a GVS proof-of-origin token, which
  YouTube's player computes by running an obfuscated attestation script in a
  real browser. So Shorts and short videos download and longer ones are
  refused up front. What remains, and what each needs:
  - **A token.** Either run the attestation in the Chrome that `browser.js`
    already drives for Kick, or find a client that is not asked for one. The
    first is real work and the kind of moving part that breaks; worth it only
    if it can be kept as robust as the rest.
  - **Fetching in ranges once that is solved.** ffmpeg reads a googlevideo
    URL with one open-ended request, which YouTube throttles and refuses on
    large files; even the first minute of a long video fails that way, since
    the request asks past the cut. Full-length downloads should fetch the
    video and audio files in ~10 MB `range=` pieces through the downloader, so
    they resume like HLS pieces do, with the DASH index (`indexRange`) mapping
    `--from`/`--to` to byte offsets.
  - **Live streams and `--live`.** Not looked into; live HLS may be served
    differently.
  - **Playlists, YouTube's own clips, and Shorts/Live tabs in listings.**
  - Only observed from a VPN address, where YouTube also asks some clients to
    "confirm you're not a bot"; whether the minute limit applies everywhere is
    not known. The download path checks rather than assumes, so it will notice.
- **Facebook** — video and reels.
- **TikTok** and **Instagram** — deliberately last. Signed requests and forced
  logins make them a different class of problem from the HLS sites, and they
  are the least forgiving about being automated.

Want one that is not listed? Ask — the order is not fixed.

## Features

- **Completing still more channel names with Tab.** Completion offers the
  channels of the folders under `$ANY_DL_DIR` and of files saved under the
  default name in the output directory. It does not follow a `--dir` typed on
  the same command line, read names out of an `--output-template` other than
  `{channel}/...`, or know channels never downloaded — asking a site would cost
  a request per Tab press. A small local list of channels used before would
  cover the rest without the network.
- **Quality names from the VOD itself in completion.** Tab offers the ladder
  both sites usually encode at; the variants a particular VOD really has are
  only known after fetching its playlist.
- **Reaching a channel's clips past the first 100 on Twitch.** `--clips
  --all` takes at most the 100 most-viewed clips of a period there, because
  the next page is answered with an integrity check, and Twitch refuses to
  list clips newest first at all. A narrower `--period` reaches different
  clips, but "every clip" of a busy channel is out of reach until the signed
  request the web player makes is understood. Kick has no such limit.
- **Reaching a channel's VODs past the newest 100 on Twitch.** `--all` takes
  what the listing returns, and Twitch's listing stops at one page of 100:
  asking for the next page meets the same integrity challenge as clips. Rare
  for VODs, which Twitch keeps for weeks rather than years, but a channel that
  streams several times a day can exceed it, and `--all` can only warn.
- **Re-planning a `--batch` from what is on disk.** A batch skips an item when
  its file is already there, which is decided by name. A file renamed or moved
  since is fetched again, and an item whose title was edited on the site gets a
  new name and is fetched again too. Matching on the id written into the MP4's
  metadata instead would survive both, at the cost of reading every file in the
  output directory first.
- **Reaching content that needs an account**, such as a subscriber-only VOD.
  Currently no site is given credentials at all, which is the reason nothing
  gated is downloadable; whether that should change is a decision, not an
  oversight.

## Settled

Kept because the answer was not what this list assumed, and the next person to
wonder should not have to measure it again.

- **Parallel downloading arrived in 4.2.0, and it is not the win this file
  claimed it was.** The old entry here promised "the difference between an hour
  and a quarter of one". Measured against both sites: eight connections is about
  1.5x the raw fetching rate of one, sixteen is no better than eight, and end to
  end — including the remux — the whole thing came out about 11% faster on a
  fast line, where a single connection already saturates it. It should help more
  where round trips rather than bandwidth are the limit. What actually justified
  fetching segments here was resuming, retrying a single piece, and `--from` no
  longer reading through everything before it.

## Ideas

Not planned — things worth looking into, kept here so they are not lost. Each
needs someone to work out whether it is possible and whether it is worth doing
before it becomes anything more than a line in this section.

- **`--chapter` across a whole channel.** `--all --split chapters --chapter
  <game>` could archive only one game from every VOD, but today `--chapter` is
  refused in bulk: a VOD without that game would count as a failed item. Whether
  it should be skipped instead, and said so in the summary, needs deciding first.
- **A chapter's name in the file name.** A single file cut with `--chapter` is
  named like the whole VOD, so a second cut of the same VOD gets " (2)". Adding
  the game, as `--split chapters` parts do, would change the default name for
  this case, which resuming and skipping rely on.
- **Chapters for Kick.** Kick has no chapter markers, so `--split chapters`
  works on Twitch only. A channel's category changes while it is live, and
  whether any trace of that survives into the VOD has not been looked into.
- **Reaching a broadcast that is no longer listed.** Deleted and unlisted
  streams often stay on the CDN for a while after they stop being linked
  anywhere, and other tools go looking for them by reconstructing the address
  from what is known about the stream. It works, but it works by guessing at
  URLs, it breaks whenever a site changes how it names things, and it is a
  different thing from reading a public page — worth a decision about whether
  it belongs here at all before any of it is written.
- **Fetching only the clips you do not already have, without listing them
  all again.** `--clips --all` skips what is on disk, but on Kick it still
  pages through the whole listing to find out what is new. Stopping at the
  first page that holds nothing but saved clips would make a daily re-run
  cheap on a date listing; whether that is safe when clips are deleted or
  their view counts move between runs is the part to think through.
- **Kick's channel lookup without a browser.** The clip listing itself needs
  no browser any more, but the numeric channel id it is keyed on still comes
  from `kick.com/api/v2/channels/<slug>`, read through Chrome.
  `kick.com/api/v1/channels/<slug>` answered a plain request in December
  2026; if that holds, Kick's channel listings would not need Chrome at all.
- **Saving a stream's chat alongside the video.** A VOD replays its chat in the
  browser, so the messages exist somewhere and can be fetched — as a file next
  to the MP4 at first, and perhaps burned into the picture later. Twitch does
  expose a replay that can be paged through; whether the other sites do, what
  format the file should take, and whether rendering chat into video belongs in
  a tool this small are all still open.
- **Recording a live stream from its very beginning.** Kick's live playback
  answer (web.kick.com, `stream/<id>/playback`) also carries a `dvr` playlist
  reaching back to the start of the broadcast, packed by byte range, which the
  segment reader refuses today. It could let `--live` take in what happened
  before the command was run, not only the last half minute.
- **Keeping watch after a stream ends.** `--live --wait` records one broadcast
  and exits; staying on to record the next one into its own file would make it
  something left running for days. How the files and the exit code would work
  needs thinking through first.
- **Avoiding Twitch's preroll.** Every anonymous viewer gets one, so a Twitch
  recording begins with half a minute of advert left out. Other player types in
  the token request are said to be served without one; not yet tried.
- **Reading kick.com/api without a browser elsewhere too.** `--live` asks it
  with a plain request first and falls back to Chrome only when Cloudflare
  refuses; the VOD and clip lookups still always start a Chrome.
- **More from `--output-template`.** Three things it does not do yet, each
  worth a look rather than agreed: a default pattern kept in the environment
  the way `ANY_DL_DIR` keeps a directory, so it need not be typed every time;
  more fields — the start time, the category, a part number for `--split`
  instead of the fixed " - part NN" suffix; and tidying the separators left
  behind when a field in the middle of a name comes out empty, which today
  leaves "channel - - title" for a video with no date.

## Maintenance

- Regenerate the sample output in the README whenever the display changes; it
  must come from a real run rather than being edited by hand.

## Known issues

- **Ctrl+C while the pieces are being combined** stops cleanly and keeps the
  pieces, but the next run fetches that range again rather than going straight
  to combining: the record of which pieces are done is dropped as soon as the
  fetching finishes, before the remux has succeeded. Keeping it until the MP4
  is written would make that window resumable like the rest.
- **On Node 18.0-18.16 a request that can be interrupted has no timeout.**
  Joining the timeout with the Ctrl+C signal needs `AbortSignal.any`, which
  arrived in 18.17; without it the timeout is dropped. A single download only
  waits until someone presses Ctrl+C, but an unattended `--live` recording
  whose playlist request hangs would wait indefinitely. Joining the two by hand,
  with the listener removed after each request, would close it.

If you hit something, please
[report it](https://github.com/SwierczKacper/any-dl/issues/new/choose) — no site
here offers a public API, and Kick has broken once already.

---

Requests are as welcome as code, and no request is too small or too obvious.
See [CONTRIBUTING.md](CONTRIBUTING.md).
