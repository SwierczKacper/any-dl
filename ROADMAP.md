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

- **YouTube** — next in line. Regular videos first, live replays if they turn
  out not to be a separate problem.
- **Facebook** — video and reels.
- **TikTok** and **Instagram** — deliberately last. Signed requests and forced
  logins make them a different class of problem from the HLS sites, and they
  are the least forgiving about being automated.

Want one that is not listed? Ask — the order is not fixed.

## Features

- **Recording a stream while it is still live**, rather than waiting for the
  broadcast to end and become a VOD. The natural companion is waiting for a
  channel to come online and starting by itself, which turns the tool into
  something you can leave running. Both sites hand a live playlist to anyone
  who asks, so the fetching is much like a VOD; the awkward parts are elsewhere
  — the length is unknown while it runs, so progress cannot be a percentage,
  the file has to stay playable if the stream drops or the machine sleeps, and
  on Twitch adverts are spliced into the same playlist as the broadcast.
- **Re-cutting the parts still to come when the free space has changed.**
  `--split` plans every part once, from the space available at the time, and a
  register planned on a roomy disk then asks for parts that no longer fit — the
  run stops with nothing left to do but edit the register by hand. The parts
  already finished are fixed, but the remaining range could be split again
  whenever a run starts.
- **Cutting a clip out of a VOD** more directly than `--from` / `--to` — for
  example giving a length instead of an end timestamp.
- **Choosing a range by chapter name.** `--split chapters` already saves a file
  per game; what remains is picking one game — "just the Exodus bit" — by name
  instead of by timestamps, which would also let `--split chapters` keep only
  some of the games.
- **Completing more channel names with Tab.** Completion now offers the
  channels already downloaded into their own folder under `$ANY_DL_DIR`
  (`--channel-dir`, or a template starting with `{channel}/`); channels saved
  any other way, or never downloaded, are not offered, because asking a site would cost a
  request per Tab press. Reading the channel out of existing filenames, or
  keeping a small local list of channels used before, would cover most of the
  rest without the network.
- **Quality names from the VOD itself in completion.** Tab offers the ladder
  both sites usually encode at; the variants a particular VOD really has are
  only known after fetching its playlist.
- **Downloading a channel's clips in bulk**, ordered and narrowed rather than
  taken as they come: by views or by date, above a view count, or within a
  period. What the sites give differs, and the difference is the awkward part:
  - Kick sorts by date or by views and pages through the lot, so "all of them"
    is genuinely reachable there.
  - Twitch sorts by views only — asking it for newest-first is refused — and
    only the first page is available at all. Paging further is answered with an
    integrity challenge, which is a signed-request problem rather than a
    missing feature.
  - Both offer periods in coarse buckets (a week, a month, all time) rather
    than arbitrary date ranges.

  So an honest version of this filters on top of what each site returns, tells
  you when a limit is the site's rather than the tool's, and does not pretend
  "all clips" means the same thing everywhere. `--all` already does this for
  VODs — oldest first, skipping what is on disk — and refuses `--clips` for
  exactly these reasons; this is where `--all --clips` would come from.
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
- **Fetching only the clips you do not already have.** Ask for a channel's
  clips and get the ones missing rather than the whole list again. The obvious
  design is a file recording what was taken before, and that is the part worth
  thinking about twice: nothing is written outside the output directory today,
  and a record kept elsewhere is immediately wrong the moment a file is moved,
  renamed or deleted. The cheaper version now exists for VODs: `--all` and
  `--batch` skip whatever is already on disk under the name a download would
  use, with no state kept anywhere. Clips would get the same once `--all`
  covers them; if that turns out not to be enough, the reasons will say what a
  record needs to hold.
- **Saving a stream's chat alongside the video.** A VOD replays its chat in the
  browser, so the messages exist somewhere and can be fetched — as a file next
  to the MP4 at first, and perhaps burned into the picture later. Twitch does
  expose a replay that can be paged through; whether the other sites do, what
  format the file should take, and whether rendering chat into video belongs in
  a tool this small are all still open.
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

Nothing open. If you hit something, please
[report it](https://github.com/SwierczKacper/any-dl/issues/new/choose) — no site
here offers a public API, and Kick has broken once already.

---

Requests are as welcome as code, and no request is too small or too obvious.
See [CONTRIBUTING.md](CONTRIBUTING.md).
