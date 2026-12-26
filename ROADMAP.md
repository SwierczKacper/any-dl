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
Facebook needed one small addition, optional for every other site: `--split`
cutting a whole video served as one file.

- **YouTube** — next in line. Regular videos first, live replays if they turn
  out not to be a separate problem.
- **Facebook, past what a visitor sees.** Public videos and reels download
  by link. Measured with no account, from a single address: uploaded videos
  and reels open whatever their age or length (a sample of recent ones: all of
  them; older ones, including two-hour documentaries: five of seven), while
  recorded live broadcasts mostly do not — their page holds nothing about the
  video, exactly like a private or deleted one. What remains:
  - **Above 720p.** Facebook's larger sizes are DASH files, VP9 or AV1
    picture separate from AAC sound. An MP4 can hold VP9 or AV1 by stream copy,
    so offering them as an opt-in (named as such, like `1080p-vp9`) would need
    a second ffmpeg input for the sound and nothing else. Whether any video
    still gets H.264 DASH sizes above the progressive files is not known.
  - **Page listings.** Not shown without logging in; an unauthenticated
    GraphQL query for a page's video tab was not looked for.
  - **Recorded live broadcasts.** Whether the embed player or another
    endpoint serves them to a visitor is not known; neither the page nor
    `plugins/video.php` did for the ones tried.
  - **Live streams and `--live`.** Not looked into.
  - **Resuming.** ffmpeg reads the file directly, so an interrupted download
    starts again. Fetching it in ranges through the downloader would let it
    resume like HLS pieces do.
  - **Channel history.** A downloaded video's page name is added to the
    channels Tab completion offers, like any site's, although Facebook has
    no listings to offer it for. Harmless, but pointless; the history could
    skip sites with `channels: false`.
- **TikTok** and **Instagram** — deliberately last. Signed requests and forced
  logins make them a different class of problem from the HLS sites, and they
  are the least forgiving about being automated.

Want one that is not listed? Ask — the order is not fixed.

## Features

- **Channel names from any `--output-template` in completion.** Tab reads
  channels out of folders, default file names and the history of channels
  looked up, but not out of files saved under a template other than
  `{channel}/...`. The history covers most of that ground; reading arbitrary
  templates back into names would mean matching each one in four shells.
- **The middle of a Twitch channel with more than 200 VODs.** `--all` takes
  the newest 100 and the oldest 100 and says what lies between. Some channels
  keep hundreds (736 and 1,630 were seen). `options: { gameIDs: [...] }` on the
  same listing reaches more — each game's newest 100 — but a VOD is filed under
  every game played in it and one game usually covers almost all of them, so it
  narrows the gap without closing it. A listing that takes a date, as the clip
  listing does, has not been found for VODs.
- **Twitch clips with a single view, on very busy channels.** The window
  listing returns a slightly different selection of them on each request
  (seen on 2 of 4 channels; never a clip with more than a handful of views),
  and a ten-minute stretch with more than 100 clips gives only its most
  viewed. Asking for each crowded window twice would add some; whether that is
  worth the requests is open.
- **What a batch still cannot tell from what is on disk.** A saved file is
  recognised by name or by the link in its metadata, but only within the
  output directory and a folder or so below it: one moved further away is
  fetched again. `--split` parts kept without their `.parts.json` are recognised
  only when they are the whole item cut the way the run would cut it. Parts of a
  `--from` / `--to` range are not, because their metadata does not say where in
  the video they were cut, and neither is a plan re-cut with `--replan`. Writing
  the range into each part's metadata would settle both, for files saved from
  then on.
- **Reaching content that needs an account**, such as a subscriber-only VOD.
  Currently no site is given credentials at all, which is the reason nothing
  gated is downloadable; whether that should change is a decision, not an
  oversight.

## Settled

Kept because the answer was not what this list assumed, and the next person to
wonder should not have to measure it again.

- **Twitch's next page cannot be had without its web player, and does not
  need to be.** Any `after:` cursor — the real one, a made-up one, on another
  root (`user(id:)`), under another operation name, inlined rather than a
  variable — is answered with "failed integrity check" before the cursor is
  even read. `X-Device-Id` alone changes nothing. A token from
  `POST gql.twitch.tv/integrity` (client id, device id, browser headers) comes
  back without complaint and valid for 16 hours, and is still refused: the
  answer carries Kasada headers, so the bot check the web player runs is what
  makes a token count. What does work is asking for first pages that differ:
  `sort: TIME_ASC` gives a channel's oldest 100 VODs, and the clip listing
  takes `criteria: { startAt, endAt }`, read as whole ten-minute stretches, so
  splitting windows reaches every clip. `sort: TRENDING` ignores the window,
  `VIEWS_ASC` and `CREATED_AT_*` give "service error", `isFeatured: true`
  gives the few featured clips, and introspection is off.

- **Parallel downloading arrived in 4.2.0, and it is not the win this file
  claimed it was.** The old entry here promised "the difference between an hour
  and a quarter of one". Measured against both sites: eight connections is about
  1.5x the raw fetching rate of one, sixteen is no better than eight, and end to
  end — including the remux — the whole thing came out about 11% faster on a
  fast line, where a single connection already saturates it. It should help more
  where round trips rather than bandwidth are the limit. What actually justified
  fetching segments here was resuming, retrying a single piece, and `--from` no
  longer reading through everything before it.
- **Twitch's adverts depend on which player asks.** Measured in December 2026
  for an anonymous viewer on nine large channels, the second round with the
  order of the requests rotated to rule out a limit per viewer. Asked for as `site`,
  the channel page, a stream began with an advert 11 times out of 17; as
  `popout`, `embed`, `frontpage` or `mobile_web`, 0 out of 11 each, also between
  two `site` requests that both got one. `picture-by-picture` had none either
  but stops at 360p. Over ten minutes on six channels `site` was given 198
  seconds of adverts on three of them and `popout` none. The qualities are
  identical, so `--live` asks as `popout`. The filter stays: this is what was
  seen, not something Twitch promises.
- **Where a running broadcast can be read from its first second.** Measured in
  December 2026 for `--from-start`. Kick: the `dvr` list in the playback answer,
  present on 24 of 24 running broadcasts of every size, starts 2 to 6 seconds
  before the start time shown, has every quality, gains ten seconds every ten,
  and ends with `#EXT-X-ENDLIST` within about a minute of the broadcast, while
  the channel still shows as live a little longer. The plain `playlist.m3u8`
  beside it needs no byte ranges but moves every thirty seconds and claims
  `#EXT-X-ENDLIST` from the start, so it cannot say when the end is real.
  Twitch: the VOD of the running broadcast (`stream { archiveVideo { id } }`),
  readable on 24 of 29 large channels; two kept no VODs and three answered 403,
  as subscriber-only VODs do. It appears about fifteen seconds after going live.
- **Tab offers the usual quality ladder, not the variants of the VOD on the
  line, and that is deliberate.** The real variants are known only after
  fetching the VOD's playlist — for Kick through Chrome — so every Tab press
  would wait on the network, fail offline, and could not be cached without the
  completion scripts keeping state of their own. `--quality` already falls
  back to the nearest variant a VOD has, and `--qualities` prints the exact
  list, so a wrong guess from the ladder costs nothing.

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
- **Saving a stream's chat alongside the video.** A VOD replays its chat in the
  browser, so the messages exist somewhere and can be fetched — as a file next
  to the MP4 at first, and perhaps burned into the picture later. Twitch does
  expose a replay that can be paged through; whether the other sites do, what
  format the file should take, and whether rendering chat into video belongs in
  a tool this small are all still open.
- **Keeping watch after a stream ends.** `--live --wait` records one broadcast
  and exits; staying on to record the next one into its own file would make it
  something left running for days. How the files and the exit code would work
  needs thinking through first.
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

- **Completion accepts short options with the value attached, any-dl does not.**
  The bash, zsh and fish scripts complete `-q72` or `-dDIR`, which the tool then
  refuses as an unknown option. Either side could give way.
- **A `--split` plan keeps its name even when nothing was saved from it.** A run
  that stops before its first part, for lack of disk space say, leaves a
  `.parts.json` with no part finished. Repeated in another quality, it is saved
  as `… (2)` although nothing stands in the way. Taking over a plan with no
  parts and no pieces would be safe on disk, but the first command, run again,
  would then find its plan gone.
- **A VOD split while the stream is still running starts over once it has
  grown.** The longer video is another range, so its parts go to `… (2)` and the
  first minutes are downloaded again. Nothing is lost; carrying on from the last
  finished part would save the time.
- **A cut of a Kick clip can pass for the whole when it misses only the end.**
  Kick's clips run up to four seconds longer than the site lists them (a clip
  listed as 46 s is 50 s as a file), and a file is compared with the listed
  length, so a cut that leaves out just those seconds is not told apart.
- **Kick refused a VOD's playback request for a while.** Seen once, in
  December 2026: while several channels were being read at the same time, most
  requests for one channel's VODs got HTTP 403, and minutes later the same VODs
  were served without a complaint, thirty-odd requests in a row. A batch counts
  such an item as failed and fetches it on the next run. Whether it is a rate
  limit, and so worth waiting out as the clip listing does, is not known.
- **Folding accents also strips emoji variation selectors.** U+FE0F goes, so
  `❤️` in a title is saved as the plain-text `❤`. Harmless, and left alone on
  purpose: keeping it would rename files that resuming and skipping look for.
- **A name clash with files that name no video is handled as before.** Two
  VODs with the same channel, date and title are told apart by what the files
  already under the name say: the link in a finished MP4's metadata, the
  `.parts.json`, or the resume state. An MP4 saved before files were tagged,
  or an unfinished download whose resume state predates recording the video,
  says nothing, so a single download still gets ` (2)`, a batch still skips it
  by name, and a different VOD with that name still discards such a partial
  instead of going to `[<id>]`.
- **A Twitch channel with exactly 200 VODs can be reported as having a gap.**
  The newest and oldest pages are taken as whole when they share a VOD or add
  up to `totalCount`. That count often runs a few above the real one, and then
  two pages that meet end to end still warn about a few VODs "between" them.

If you hit something, please
[report it](https://github.com/SwierczKacper/any-dl/issues/new/choose) — no site
here offers a public API, and Kick has broken twice already.

---

Requests are as welcome as code, and no request is too small or too obvious.
See [CONTRIBUTING.md](CONTRIBUTING.md).
