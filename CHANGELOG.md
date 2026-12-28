# Changelog

## 4.24.1

- **A disk that fills up in the last moment no longer ends in "Saved".** ffmpeg can
  say all is well when only the index of the MP4 did not fit: the file did not
  play, and the pieces were already removed. Now it is an error and they are kept.
- **A cut or a `--split` part of a Facebook video that lost its last seconds** to a
  dropped connection is an error, not a finished part. Up to 15 s could be missing.
- **A live recording carried on later says what it missed also when it begins with
  an advert**, or when the playlist has only dates and no numbers.
- **A recording that lost its end in a power cut goes back to the last whole piece**
  it still has. It went on in the middle of one, without a word. With
  `--from-start` the rest is fetched again; otherwise what is gone is reported.
- **A live piece that only trickles in is given up on.** One very slow answer held
  up the whole recording for as long as it lasted.
- **Ctrl+C no longer waits up to half a minute for a site that does not answer**
  while `--live` looks for the stream again or `--wait` asks whether it is on.
- **A lock left from before the computer was restarted is no longer in the way** on
  Linux, whatever program has its process number now.
- **The picker is no longer garbled by a fairly long title**, which could swallow
  the start of the next line, and does not leave copies of its header behind in a
  narrow terminal.
- **A clip saved with `--clips --all` keeps its whole id in the name.** A long title
  cut it off; now the title is what gets shorter. Clips already saved are still
  recognised.
- **`--batch` refuses `--clips`, `--since`, `--sort`, `--period` and `--min-views`**
  instead of ignoring them.
- **`~` works in `--output=~/...` and `--batch=~/...`**, and `--output` with only a
  folder is refused: it saved a hidden file named `.mp4`.
- **No colour codes in a log** made with `2>file`, and zsh offers `--chapter` again
  after the first one.

## 4.24.0

- **`--split chapters` carries on when the stream has grown**, as a split by time
  does, instead of starting over as ` (2)`. Finished games are kept and new ones
  added; the last one is fetched again if it went on, so one game is one file.
- **A Kick stream saved by its VOD link while it was still running is no longer
  taken for finished.** A later `--batch` said "already saved", though there was
  more of it. Such a file made by an earlier version is still taken for whole:
  delete it to fetch the rest.
- **A piece that does not arrive costs `--live` a few seconds, not a minute and a
  half** of what was broadcast meanwhile.
- **A live recording stopped with Ctrl+C and carried on later says what it missed**
  while stopped, also when a piece was just being fetched.
- **A long clip listing survives a server error or a dropped connection.** It asks
  again, and if that does not help goes on with what it has.
- **`--list` with a link to one video no longer downloads it**; it says that a
  channel is needed. `--qualities` with `--json` is refused too: it printed plain
  text.
- **`--split 500M` is refused** as unclear. It made parts of 500 minutes; write
  `500MB` or `500m`.
- **Free space is measured where the file goes**, also when `--output` names a
  folder on another disk, and an end past the video no longer counts as if it
  were that long.
- **A download goes on when whatever read its output has gone**, such as
  `| head` or a program reading `--progress json`.
- **A folder that cannot be written to is explained** instead of printing a stack
  trace.
- **Batch files saved by Windows PowerShell (UTF-16) are read.**
- **The picker keeps its shape with Japanese, Chinese and Korean titles and emoji.**
- **A Kick clip that could not be looked up is not called deleted**, links to the
  tabs of a Kick channel work, and control characters in titles are left out.

## 4.23.6

- **A live recording no longer freezes where something is missing from it.** When
  the broadcaster reconnected, an advert was left out, a piece could not be had or
  the recording was carried on later, the picture stood still for as long. This is
  about streams that come as fragmented MP4, with `--live` and with `--from-start`;
  4.23.5 did the same for downloads. Recordings made before are not changed.

## 4.23.5

- **Twitch VODs of a broadcast that was interrupted download again.** Some of them
  stopped with "This stream changes its initialisation segment part way through",
  about one in thirty of the newer kind. The segment had a new name, but the same
  content. When it really differs, the message now says where, and how to save the
  video as two files.
- **A break in such a broadcast no longer costs the end of a range or a part.** The
  picture stood still for as long as the break, and `--split`, `--from`/`--to` and
  chapters lost as many seconds at the end of the piece it was in. The break is now
  closed up. This is about Twitch VODs saved as fragmented MP4; to see whether a
  saved part has it, look for a picture that freezes for some seconds.

## 4.23.4

(4.23.3 was tagged but never reached npm; this has its changes too.)

- **A `--split` of a running stream no longer misses a piece.** A part cut short by
  the end of the stream as it then was could be taken for a full one, and
  everything reported as saved. It took a `--to` past that end and a later run,
  with 4.23.1 or 4.23.2 on a download begun earlier, or two runs of 4.22.0 or
  before. Each part is now checked against the next, going by the register and by
  what the file itself says, and what is missing is fetched, also in downloads
  that were reported as complete. A part that has been moved away cannot always be
  checked: if you have one from such a download, compare its length.
- **A split up to a `--to` a second or two past the end of a running stream is
  carried on** once the stream gets there, instead of starting over as ` (2)`.
- **Runs on different computers or in different containers recognise each other
  without comparing clocks**, also when containers share a host name. A lock left
  by a run that is gone is cleared after about half a minute, and the wait is
  explained.
- **A live recording saved as ` (2)` is safe from another run given that name with
  `--output`.**
- **`--live --qualities` works without ffmpeg again.**
- **A full disk while the list of parts is saved is explained** instead of printing
  a stack trace.

## 4.23.2

- **A missing ffmpeg is reported before anything is fetched.** Until now a stream
  or a live recording was downloaded whole, and only then could the MP4 not be
  made.
- **A live recording survives a disk that fills up.** Its record is replaced in one
  step, so the recording can still be carried on, and a write the disk took only
  part of no longer leaves a hole in the video.

## 4.23.1

- **A `--split` with a `--to` past the end of the video, begun or finished with an
  earlier version, is carried on.** 4.23.0 did not recognise it and fetched all of
  it again beside the parts already saved.
- **Ctrl+C works again while `--live --wait --from-start` looks for the start of a
  broadcast.** In 4.23.0 it could be ignored for up to two minutes.
- **An unfinished download that is kept no longer counts as room for the new
  one.** With a partial of an earlier version in another quality, 4.23.0 could
  start a download the disk had no space for.
- **Runs in separate containers that share a folder keep out of each other's
  way.** 4.23.0 let the second take over the first one's lock.
- **Pieces of two qualities can no longer end up in one file.** It took a disk that
  filled up just as a download started over in another quality, and then a return
  to the first.
- **Two runs can no longer write the same ` (2)` file**, when one was given that
  name with `--output`.
- **Ctrl+C at the question for a link or a channel exits with 130**, like every
  other prompt, instead of 13.
- **Tab in bash completes files and folders with spaces in their names.**

## 4.23.0

- **`--from`/`--to` no longer throws away an interrupted download of the whole
  video.** Both used the same `.part` file, so a short cut deleted what might have
  been hours of fetching. A different range now gets a working file of its own
  (`<name>.mp4.2.part`), and the interrupted download resumes when it is asked for
  again, also when the cut has been saved under the plain name since. The same goes
  the other way round, and for one cut beside another. Names of finished files do
  not change, and partials left by earlier versions still resume.
- **What is left unfinished is named.** A run that finds another unfinished
  download of the same video says which range it is, how large, and in which
  file, so that it can be finished or deleted. Nothing is removed on its own.
- **A download no longer deletes an unfinished `--live` recording** of the same
  name. It used to write over its `.part` file.
- **A stopped download carries on when the stream has grown since.** On a stream
  still running, an interrupted whole, `--from`/`--to` range or `--split` part
  started over on every run.
- **A clip that arrives short is no longer reported as saved.** Up to fifteen
  seconds could be missing, which is half of most clips. The same goes for a whole
  Facebook video that ffmpeg reads straight from its address. A clip the site
  itself serves shorter than it lists, which used to fail every time, is saved,
  with a line saying so.
- **`--all` and `--batch` no longer skip a VOD because a short `--live` recording
  has its name.** The recording counts only when it is as long as the VOD.
- **A finished file is not written over by a run that was waiting for an answer.**
  With the quality list open in one terminal, a download finished in another under
  the same name was replaced.
- **`--live --wait` survives a stream that cannot be opened just as the channel
  goes live.** One failed request ended the wait with nothing recorded. It now
  tries again every five seconds for the first minute, then every minute.
- **`--split` with a `--to` past the end of the video finishes.** It planned parts
  that do not exist and failed on every run. If the video gets that far later, the
  same command carries on.
- **Kick: a failed request no longer lets adverts into the file.** When the
  recording could not be looked up, the download went on through Kick's advert
  proxy without a word. It is now asked for again, and then it is an error.
- **`startTime` in `--json` is always UTC in the form the README shows** for Kick
  as well, which sometimes gave it with no time zone.
- **Two runs started at the same moment can no longer both get the lock**, and a
  lock left behind in a container, where every run has the same process number, no
  longer blocks all later ones.
- **A clip stopped with Ctrl+C in a batch is removed** instead of being kept under
  the finished name, where a later batch could count it as saved.
- **A `--split` download killed right after its last part is recognised as
  finished** by later batches.

## 4.22.0

- **`--list --json` prints `[]` and exits 0 for a channel with nothing to list.**
  It used to end with `No VODs found` and exit code 1, so a program polling a
  channel could not tell an empty one from a failure. The same goes for
  `--clips --list --json`. A script that relied on the error has to look for the
  empty list instead. A channel that does not exist is still an error, and so is
  an empty listing without `--json`.
- **An answer from Kick or Twitch that holds no list at all is now an error**
  rather than being taken for a channel without VODs or clips.

## 4.21.0

- **`--split` for Facebook's sizes with their sound in a second file**, such as
  `1080p-vp9`. Each part fetches only its own pieces of both files, and unlike a
  part of an ordinary Facebook video it resumes when interrupted.
- **An interrupted `--split` part is no longer refused for lack of space it does
  not need.** The check before each part asked for room for all of it, although
  what an earlier run had fetched was already on the disk. With `--split auto`,
  stopping some way into a part could be enough for the next run to say `Not
  enough space`. This affected every site.

## 4.20.1

- **A cut of a Facebook size with its sound in a second file, killed while the
  two were being joined, no longer fetches the picture again.** The next run took
  what was there for another video and started over.

## 4.20.0

- **A Facebook video whose H.264 file is tiny now says so when there is more.** A
  run that takes the best size without showing a list, and gets less than 480p,
  adds a line such as `This is 224p. There is 1080p-vp9 as well, …
  --quality 1080p-vp9`. What is downloaded does not change. It costs one more look
  at the page, made while the video downloads.
- **`--from`, `--to` and `--length` for Facebook's sizes with their sound in a
  second file**, such as `1080p-vp9`. Only the pieces around the cut are fetched
  (one megabyte for half a minute out of an 86-minute video), an interrupted cut
  resumes, and picture and sound start together exactly as in a cut of the H.264
  file. `--split` is still refused for these sizes.
- **Facebook's sizes with their sound in a second file download again with newer
  versions of ffmpeg.** With ffmpeg 9.1, a `1080p-vp9` or the like that took under
  half a second to join ended with `ffmpeg produced an empty file` or `Combining
  produced 00:00:00 of video`, although the MP4 was complete. ffmpeg 4.4 was not
  affected.

## 4.19.0

- **Each MP4 now names its quality**, in its keywords: `Quality: 720p60`. `--all`
  and `--batch` with `{quality}` in the `--output-template` go by it, so for files
  saved from this version on:
  - A renamed or moved file is found again, for its own quality only. Until now
    such a run went by the name alone and downloaded it once more. The same goes
    for `--split` parts without their `.parts.json`.
  - A file in one quality no longer passes for another because it has its name.

  Files that do not name their quality are recognised as before, and without
  `{quality}` in the name a video saved in any quality still counts as saved.
- **A bulk run without `--split` takes a single `--split` part that holds
  everything it asks for**, such as a video that fitted in one part, instead of
  downloading it again. It goes by the stretch in the file's description, so
  parts from before 4.17.0 are not taken.
- **A bulk run with `--split` finds a video saved as one file after a rename.**
  Until now it did so only under the file's original name.
- **A `--split` part renamed to the name of the whole video no longer passes for
  it** in a bulk run, when its description says which stretch it holds.
- **A short `--from` range up to the end of a VOD is no longer downloaded twice**
  when the site lists the video one or two seconds longer than it is. The second
  bulk run took the file for incomplete and saved it again as `… (2).mp4`.

## 4.18.0

- **`--from` and `--to` take times with units**, `90m` or `1h2m3s`, besides
  `01:02:03`. `--length` and `--split` already took the first; the second form,
  which is how Twitch's links give a position, is new to them too.
- **Facebook videos above 720p**, where Facebook has them. They are VP9 or AV1,
  which an MP4 can hold but many TVs and older players do not show, so they are
  marked in the list and taken only by their full name: `--quality 1080p-vp9`,
  `--quality 1440p-av1`. `best`, the default and a plain `--quality 1080` keep
  giving the H.264 file; the last one now says which larger size there is. Some
  old videos whose only H.264 file is 224p have a 720p or 1080p one this way.
  Many of these sizes come as picture and sound in two files: both are fetched,
  each resumes on its own, and they are joined without re-encoding. A sound that
  is missing or not as long as the picture is an error, never a silent video.
  `--from`, `--to` and `--split` do not work with those.
- **`--json` has a new field, `soundUrl`**: the address of the sound where
  `sourceUrl` is a picture without any, `null` everywhere else.

## 4.17.0

- **Each MP4 now says which stretch of the video it holds**, in its description:
  `Video from 00:10:00 to 00:20:00 (of 03:31:05)`. `--all` and `--batch` go by it,
  so for files saved from this version on:
  - `--split` parts are recognised without their `.parts.json` however they were
    cut, also those of a `--from` / `--to` range, of a plan re-cut with
    `--replan`, or carried on after the stream had grown. Until now only the whole
    video, cut the way the run would cut it, was.
  - A cut is told from the whole exactly rather than by its length. A Kick clip
    cut to its listed length, which can be a few seconds short of its real end,
    no longer passes for the whole clip.
  - A run with `--from` / `--to` no longer takes a file with another range of the
    same video for its own because of the name. It downloads its range as
    `… (2)`, and finds a file with that range even after a rename.
  - A VOD saved while its stream was still running is downloaded again once
    there is more of it, even if only the last minutes are missing.

  Files saved by earlier versions are recognised as before.
- **The end of a stream split while it ran is no longer left out.** When the
  stream ended within two seconds of the length listed at the time, the parts
  counted as complete although the last ten seconds or so were missing.
- **Ctrl+C is heard while a `--live --from-start` recording waits out a refusal
  from Kick**; it took up to a minute to stop.
- **One VOD Kick never serves no longer cuts the waiting short for all the ones
  after it** in a bulk run.

## 4.16.0

- **An interrupted download of a Facebook video resumes.** Run the same command
  again and it carries on from where it stopped, after Ctrl+C, a crash or a full
  disk, instead of starting from zero. The video is fetched in pieces first and
  the MP4 written from them, so it now needs about twice its size while it runs;
  where only the video itself fits, or the site will not serve the file in
  parts, it downloads the old way and says that it cannot be resumed. If the
  video was replaced on the site in the meantime, the download starts over
  rather than joining two different files. An address that expires during a long
  download is looked up again. A `--from`/`--to` range and a `--split` part still
  start again. With `--progress json` such a download now ends with `combining`
  lines, as a stream's does.
- **A crash or a full disk while the resume record is being written no longer
  loses the download.** The record was overwritten in place, so being stopped at
  that moment could leave it empty and the next run started from zero. This
  applies to every site.
- **Resuming no longer asks for room for what is already on the disk.** The
  check before a Kick or Twitch download counted the whole of it even when most
  had been fetched, and could refuse to finish one that fitted.
- **Tab completion no longer collects Facebook page names.** Facebook has no
  channel listings, so there was nothing to complete them for.

## 4.15.0

- **Kick VODs that begin with an advert download again.** Kick stopped naming
  the plain recording in its answers, so it is found through the playlist it
  gives the player instead, and there only the first piece was looked at. When
  that was an advert the download failed with `web.kick.com returned HTTP 403`
  (4 of 15 VODs tried). The adverts are still not in the file.
- **A `--split` plan nothing was saved from no longer keeps its name.** A run
  that stopped before its first part, on a full disk say, left a `.parts.json`
  behind, and the same video in another quality was then numbered from `… (2)`
  with nothing in the way. Such a plan is now replaced, and the run says so. One
  with a finished part, even one moved away since, or with pieces of a part on
  disk is left alone as before.
- **A Twitch VOD split while its stream is still running carries on when it has
  grown.** Running the same command later took the longer video for another
  download and fetched it from the start as `… (2)`. Now the finished parts stay
  as they are and new ones follow, from exactly where the last one ended. This
  is for a split by time without `--to`, begun with this version; one by chapter
  still starts over.
- **Short options can be written together with their value**, as in `-q720` or
  `-dvideos`, and those without one joined, as in `-ly`. Tab completion already
  offered the first form, which was then refused as an unknown option. A long
  option typed with one dash (`-dir`) is still refused, now with a hint.
- **A VOD Kick refuses to play for a moment is asked for again.** Kick has
  answered such requests with HTTP 403 for a while and then served the same VODs,
  and in a bulk run each of them failed at once. It is now asked twice more,
  after 5 and 20 seconds, or after as long as Kick says if that is under a minute
  in all. When that does not help, the message says what to do, and the items
  after it wait two seconds rather than going through all of it again.

## 4.14.1

- **Ctrl+C during `--split` of a Facebook video no longer leaves an extra
  part.** The part that was cut off looked finished, so the next run kept it as
  `… - part 01 (2).mp4` and downloaded the part again beside it.
- **`--live --from-start` stops waiting for a recording that never comes** when
  the computer's clock runs behind; it asked for ever and recorded nothing.
- **`--from-start` carries on in the right place** if the site moves the
  broadcast to another recording and the run is stopped just then, or if the
  new list has no dates in it. The rest was skipped without a word. On Kick it no
  longer mistakes a broadcast that has just ended for the one running now.
- **`--split` into a folder that cannot be listed says so** instead of failing
  with a stack trace.

## 4.14.0

- **Record a running broadcast from its beginning** with `--live --from-start`.
  What was already shown is fetched first, then recording carries on until the
  stream ends or Ctrl+C. It reads the recording Kick and Twitch themselves make
  while a broadcast runs, so it holds no adverts, and what passes during a lost
  connection is fetched afterwards rather than missing. A channel that keeps no
  VODs, or keeps them for subscribers, has nothing to read: recording then
  begins now, with a warning. Without the option `--live` works as before.
- **A Twitch recording no longer begins with half a minute of advert left out.**
  The stream is now asked for the way Twitch's own pop-out player does, which
  was given no advert where the channel page got one, so what was on during it
  is in the recording. Qualities are the same. An advert that does appear is
  still recognised and left out.
- **`--quality worst` no longer picks sound without a picture.** Some Kick
  channels list an `audio_only` quality, which is the smallest and so was taken
  for the worst. It is now chosen only by its name.

## 4.13.1

- **`--split` no longer writes over parts of another download.** All parts of
  one video share a name, so splitting another range of it, another quality or
  other chapters, or running again after the `.parts.json` was lost, started
  from "part 01" over the files already there and replaced their register. Such
  a download is now numbered from `… (2)`, says why, and is resumed there.
  Without a clash the names are what they were, and unfinished downloads carry
  on under theirs. A finished file that happens to have the name of a part still
  to come is moved aside as `… - part 02 (2).mp4`.
- **A finished `--split` of a range no longer passes for the whole VOD in a bulk
  run.** A complete `.parts.json` counts as saved only when its range covers what
  the run asks for. A `--from` / `--to` cut saved as one file under the default
  name does not pass for the whole in a `--split` run either.
- **"To download them again" now says to delete the parts as well**, not only
  the `.parts.json`: with the parts still there, a new download goes to `… (2)`.

## 4.13.0

- **`--split` parts are recognised in a bulk run without their `.parts.json`.**
  With the register gone, `--all --split` and `--batch --split` downloaded
  finished parts again. They are now skipped when the links in their metadata
  and their lengths show the whole video, cut the way this run would cut it.
  An incomplete set, a part cut short, another `--split` value or the parts of a
  `--from` / `--to` range are still downloaded.
- **A cut of a short clip no longer passes for the whole of it in a bulk run.**
  A file could be ten seconds shorter than the item and still count as saved,
  which for a clip of ten seconds is any file at all. Below 200 seconds the
  allowance is now 5% of the length, and at least one second.

## 4.12.0

- **Tab completion for PowerShell.** `any-dl --completion powershell` prints a
  script for Windows PowerShell 5.1 and PowerShell 7 that completes what the
  bash, zsh and fish ones do: options and their values, quality names, sites,
  and the channels used before. The README says which line to add to your
  profile.
- **On Windows, `--split` waits when its `.parts.json` is briefly held by
  another program**, an antivirus scanner most often. Windows refuses to
  replace a file someone has open, which ended the run; the save is now tried
  again for up to a second and a half.

## 4.11.1

- **A cut of a VOD no longer passes for the whole of it in a bulk run.** A
  `--from` / `--to` cut saved under the default name made `--all` and `--batch`
  skip the VOD as already saved. A file found by name now has to be about as
  long as the video, as one found by its link already had to; otherwise the
  whole is downloaded next to it as `… (2).mp4`. Files without a link in their
  metadata (from before 4.3.0) are recognised by name as before.

## 4.11.0

- **Kick channel listings no longer need Chrome.** `--list`, `--all`, `--clips`
  and picking a VOD from a channel started a Chrome to look the channel up. The
  same endpoint answers a plain request, so that is asked first — faster, and
  it works on a machine with no browser at all. Chrome is still used, when
  there is one, if Kick refuses the plain request.
- **Without Chrome, a refusal by Kick says so** and suggests waiting, instead of
  reporting that no browser is installed.

## 4.10.5

- **File names in Japanese, Hindi, Thai and other scripts keep their marks.**
  Accents are folded to plain letters in file names (`Żółć` becomes `Zolc`),
  and scripts with no plain-letter form were meant to be left alone, but every
  combining mark was dropped from them too: `ガンダム` was saved as `カンタム`,
  `हिन्दी` as `हनद` and `мой` as `мои`. Letters outside the Latin alphabet keep
  their marks now; names in Latin letters, with emoji or without, do not
  change. An unfinished download of a video whose name does change starts
  again under the corrected name; finished ones are still recognised by the
  link in their metadata in bulk runs.
- **A Twitch channel whose newest and oldest pages add up to all of its VODs
  is no longer warned about as having a gap in the middle.**
- **On Node 24, a server that answers with something other than HTTP is
  explained in plain words again**, as on older versions. The tests now run on
  Node 24 as well.

## 4.10.4

- **A server that keeps sending can no longer exhaust memory.** Playlists, API
  answers, pages and video segments were read whole into memory with no
  ceiling, so a broken or hostile server that never stopped — or announced a
  gigabyte — would grow the process until it was killed. Each kind now has a
  limit several times the largest real one: 16 MB for an API answer, 32 MB for
  a page, 64 MB for a playlist and 64 MB for a segment (ten seconds of 1080p60
  is about 10 MB). A declared size over it is refused before the body is read,
  and a body without one is cut off the moment it passes the limit, with an
  error that says which. An oversized segment is not retried — the server
  would only send the same again — and the download stays resumable as with
  any other failed piece.
- **A piece of a file whose server ignores Range no longer reads the whole
  file.** For fragmented MP4 addressed by byte ranges, a server that answered
  with the full file had all of it read into memory to cut one piece out; only
  the piece is kept now, and reading stops once it has arrived.
- **An interrupted download is no longer started over under a new name
  because of another video whose title ends in "- part 2".** Files named like
  `--split` parts of a name (`<name> - part 2.mp4`) were taken as parts of it
  by their name alone. A second stream of the same day titled
  `<title> - part 2`, saved whole, therefore looked like a part of the first
  one belonging to another video, and re-running the first one moved it to
  `… [<id>].mp4`: its unfinished download, or its `--split` register, was
  left behind and everything was fetched again. A file now counts as a part
  only when its name has the part number as `--split` writes it and its
  metadata title says which part it is.
- **Pieces that combine short twice in a row are fetched again.** Since
  4.10.1 the record of a finished fetch is kept until the MP4 is written, so a
  remux that came out short is retried from the same pieces. When the pieces
  were all there and it came out short anyway, every later run combined them
  again and failed the same way, with a hint promising the next run would
  finish. That second failure now removes the pieces, and says so, so the run
  after fetches them afresh.

- **Long titles in Japanese, Chinese or other multi-byte scripts can be
  saved.** File names were capped at 120 characters, but file systems allow
  255 *bytes*, and a CJK character takes three: such a name, with
  `.mp4.part.state` on the end, could come out too long to create. Names are
  now capped in UTF-8 bytes as well, leaving room for every suffix that may
  still be added — ` [<id>]`, ` (2)`, ` - part 03` and the resume file. The
  cut falls between whole characters and, where the runtime can tell, whole
  graphemes, so a flag or a family emoji is never halved. A chapter title in a
  `--split chapters` part name gets whatever bytes are left. Every name that
  fit with all those suffixes is byte-for-byte what it was, so partial
  downloads and registers on disk are still found; only names that could fail
  to save change.
- **A name cut at the character cap no longer ends in half an emoji.** An
  emoji straddling the 120th character (or the title's 90th) was split, and the
  name was saved with a replacement character; it is now dropped whole.

## 4.10.3

- **Two VODs with the same name no longer overwrite each other.** A channel
  that streams twice in a day under the same title gives both the same default
  name, `<channel> - <date> - <title>`. With `--split` the second one found the
  first one's `.parts.json`, saw it was for another video, and planned its own
  parts over it under the same part names — losing the first register, and
  replacing the first video's parts wherever they were collected in one folder.
  Without `--split` it took over the first one's unfinished download, and
  `--batch` and `--all` skipped it as "already saved". When the files under a
  name belong to another video — by the link in a finished MP4's metadata, the
  register, or the resume state — the new one is now saved as
  `<channel> - <date> - <title> [<id>].mp4` (and `… [<id>] - part 01.mp4`).
  Both keep their names on later runs, so each resumes its own download; with
  no clash names are exactly what they were. Registers and resume states now
  record which video they belong to; ones written before keep working.

## 4.10.2

- **A connection that goes silent no longer hangs the download.** A piece
  whose server stopped sending — before the headers or part way through the
  body — was waited on for ever, with `--connections` or `--live` as much as
  without. Thirty seconds without a byte now counts as a failed try, and the
  piece is retried like any other.
- **ffmpeg reading a file over HTTP (Facebook, clips) no longer waits for ever
  on a silent connection.** It reconnected only after an error, and silence
  is not one; it now has a 30-second read timeout, so it reconnects and
  carries on from where it was. A server that keeps accepting and then sending
  nothing ends the download with an error after two minutes. When ffmpeg fails
  this way, or any other, the half-written MP4 is removed instead of being left
  under the final name, where a later `--batch` would have taken it for a
  finished download.
- **An empty answer is no longer taken for a piece.** A `200` with no body was
  written as it was, a hole in the video too short for the length check after
  combining to notice, and the download reported as saved. It is now retried,
  and fails the download with the reason if it keeps happening.
- **`Retry-After` is listened to.** A piece answered with `429` or `503` waits
  as long as it says, up to a minute, before asking again; a longer wait fails
  the piece at once and says how long the server asked for. `--live` waits it
  out on its playlist too, also capped at a minute.
- **The media playlist gets three tries.** A single `503` or dropped
  connection on it ended the whole download, while every piece got four. A
  `404` or `403` still ends it at once.
- **Failures name their cause.** "Could not fetch part 3 of 900: fetch failed"
  now says what failed: the connection was refused, reset or dropped part way,
  the host could not be found, the server did not answer in HTTP, a redirect
  loop.
- **`--live` stops after fifteen minutes without a network**, saving what it
  recorded and exiting with code `75`, instead of polling an unreachable host
  until someone notices. It also no longer writes segments twice when a
  load-balanced CDN answers from an edge a few seconds behind the last one and
  the playlist carries neither broadcast numbering nor dates.

## 4.10.1

- **Ctrl+C while combining, or a remux that comes out short, no longer costs
  the whole fetch.** The record of which pieces are on disk was dropped as soon
  as the last one arrived, before the MP4 existed, so the next run fetched the
  range again although the pieces were all there. It is now kept until the MP4
  is written and checked, and the next run goes straight to combining. The
  record still only ever names data the pieces file holds, and a record left by
  a different download still does not match.
- **On Node 18.0-18.16 a request that can be interrupted has a timeout
  again.** Joining the timeout with the Ctrl+C signal needs `AbortSignal.any`,
  which arrived in 18.17; without it the timeout was dropped, so an unattended
  `--live` recording whose playlist request hung waited indefinitely. The two
  are now joined by hand there, covering the body as well as the headers, and
  the listener is taken off the long-lived Ctrl+C signal after each request.
- **The projected size is no longer nonsense for the first second of
  combining.** ffmpeg first reports the 48-byte container header while the
  position is already moving, and extrapolating from it gave totals like
  "~763 B". The bar now keeps the playlist's estimate until the written size
  has grown past that first report.
Security fixes, none of which needs anything changed on your side:

- **bash completion could run a file name as a command.** The channels offered
  after `any-dl kick ` are read from the names of files and folders in the
  output directory, and `compgen -W` expands every word it is given, so a file
  named `$(…) - 2026-01-01 - x.mp4` ran the command on Tab. Facebook page names
  are free text and end up in exactly that position. Matches are now filtered
  without expansion and offered quoted. zsh and fish were not affected.
- **ffmpeg is only ever handed a web address.** A clip's address comes from the
  site's answer and went to ffmpeg as it was, so `file:`, `concat:`, `tcp:` and
  the rest would have had it read a local file or another host on the site's
  say-so. Anything but `http(s)` is now refused before ffmpeg starts.
- **The Chrome profile in `/tmp` is checked before it is used.** Its name is
  fixed and `/tmp` is shared by every account on a Linux machine, so another
  user could create it first, or make it a link into your files. It must now be
  a real folder owned by you and closed to others (an older one is closed);
  otherwise a throwaway profile is used.
- **A parts register cannot name a file outside the output folder.** Part
  names are built from its fields, and a hand-edited or planted
  `.parts.json` with an index like `/../../x` pointed a part elsewhere.
  A register with malformed parts is now ignored, as a mismatched one is.
- **Hostile text no longer stalls a run.** Trimming a title, reading a
  playlist's attributes, finding a Facebook page's JSON and its og:title, and
  recognising a `--split` part by its MP4 title were quadratic in the length of
  their input: 40,000 dots in a title took four seconds, and a crafted MP4 in
  the folder could hold up a batch for minutes. All are linear now, with the
  same results. A Facebook page with a character reference past U+10FFFF no
  longer ends the run with a stack trace.

## 4.10.0

- **Every clip of a Twitch channel, and in date order.** Twitch answers only
  the first page of a listing, which held `--clips --all` to the 100 most
  viewed clips of a period. Its clip listing also takes a time window, so the
  tool now asks for narrower and narrower windows until each one fits a page,
  which reaches all of them — the 100 most-viewed of all time became 2,659
  clips with at least 20,000 views on xqc. `--sort date` is a real date order
  instead of the most viewed re-ordered (the newer windows are asked for
  first), and the note saying otherwise is gone. `--min-views` and `--limit`
  stop it asking for windows that cannot add anything; `--since` sets where the
  windows start, rather than only choosing a period. Two limits remain on very
  busy channels, both about clips almost nobody watched: when more than 100
  clips were made within ten minutes only the most viewed 100 of those can be
  had, which the run says along with the most views a missing one can have,
  and single-view clips come back as a slightly different selection each time.
- **Twitch `--all` reaches a channel's oldest 100 VODs as well as its newest
  100**, so a channel with up to 200 is taken whole. For a larger one the
  warning now says how many VODs are out of reach and between which dates,
  instead of that "any older ones" cannot be reached.

## 4.9.1

- A video downloaded as one file (Facebook, and clips) whose connection died part way is no longer reported as saved: ffmpeg exits successfully with what it had, so its length is now checked against what was asked for, and a `--split` part that comes out short is fetched again on the next run instead of being recorded as done.
- `--batch`/`--all` no longer take a `--split chapters` part for the whole video when the game's name has brackets in it, such as "Resident Evil 4 (2005)"; such a part could be recognised by its link and the video skipped.

## 4.9.0

- **Facebook, as a third site: public videos and reels by link.** Every form a
  link is copied in works: a page's `/videos/<id>` (with or without the title
  slug), `/reel/<id>`, `watch/?v=`, `watch/live/?v=`, `video.php?v=`, the
  embed player's `plugins/video.php?href=`, `m.`, `web.` and language
  subdomains, and the short and share links `fb.watch/…`, `/share/v/…` and
  `/share/r/…`, which are opened and read off where they land. Read from the
  video's own page, with no account, no browser and no dependency: the page
  carries the video's two finished MP4 files, picture and sound together, so
  ffmpeg copies one and nothing is joined. Qualities are those two files,
  typically 720p and 360p, named by the shorter side and by what the first
  64 KB of each file say (size and codec); Facebook's larger sizes are VP9 or
  AV1 only and are not offered. `--json` (`provider: "facebook"`,
  `kind: "vod"`), `--qualities`, `--from`/`--to`/`--length`, `--split` and
  `--batch` work. Refused in plain words: a video Facebook does not show
  without logging in (private, removed, gated, and most recorded live
  broadcasts, which its page cannot tell apart), a live broadcast still under
  way, a post link, a share link that leads to a post, and page listings
  (`--list`, `--all`, `--clips`), which Facebook does not show to a visitor who
  is not logged in. A bare channel name is no longer offered Facebook in the
  site picker, since it has no channels.
- **`--split` also cuts a whole video served as one file** (Facebook's), by
  ffmpeg seeks. Streams split exactly as before; clips are still never split.
- **Requests to a host with both IPv4 and IPv6 addresses no longer fail on a
  slow connection where IPv6 goes nowhere.** Node gave each address family
  250 ms before moving on, so over a VPN every request to such a host could end
  in `ETIMEDOUT` while curl got through. Each attempt now gets two seconds.

## 4.8.0

- **Tab completes channels you have only looked up, not just downloaded.**
  Every channel any-dl lists, downloads from, records live or takes from in a
  batch is added to a small history file, and completion offers the ones for
  the site on the line. The file holds `<site> <channel>` lines and nothing
  else, keeps the 500 most recent, is written atomically and never fails a
  download if it cannot be. It lives in `$XDG_STATE_HOME/any-dl/channels`
  (`~/.local/state/any-dl/channels`) on Linux, `~/Library/Application
  Support/any-dl/channels` on macOS and `%LOCALAPPDATA%\any-dl\channels` on
  Windows; delete it to clear it, or set `ANY_DL_NO_HISTORY=1` to turn it off.
- **Completion follows a `-d`/`--dir` typed on the same line**, in bash, zsh
  and fish: the channels of the files and folders there are offered, as those
  of `$ANY_DL_DIR` are without it.
- **`--batch`, `--all` and `--clips --all` recognise a saved file by the link in
  its metadata**, not only by its name. A file renamed or moved since, or saved
  under a title the site has edited since, was fetched again; now an item not
  found by name is looked up among the MP4s in the output directory and one
  folder below it (deeper when the `--output-template` has more folders). Only
  the header of each file is read — a few hundred bytes, whatever its size,
  with no ffmpeg or ffprobe — and only once per run. A file has to be about as
  long as the item, so a `--from`/`--to` cut does not stand in for a whole VOD,
  and `--split` parts never stand in for the item. Files from before 4.3.0 carry
  no link and are still matched by name. The lookup is not made for runs with
  `--from`/`--to`/`--length`, `--chapter`, `--split` or a `{quality}` template.
- The batch summary says how many items were found by name and how many by id,
  once any were found by id, and `item` lines in `--progress json` gain
  `skippedBy`: `"name"`, `"id"`, or `null` when the item was not skipped. A new
  field; nothing existing changes.

## 4.7.3

- **Combining a whole VOD or a live recording shows a percentage and an ETA.**
  Without `--from`/`--to`, or after `--live`, ffmpeg was given no length to
  measure against, so the bar stayed empty and `combining` lines in
  `--progress json` had `"ratio": null` although `totalSeconds` was known. The
  ratio is now measured against what was fetched or recorded; a field that was
  `null` is now a number, nothing else changes.
- **`q` in the VOD or clip picker exits with `130`**, like the site and quality
  pickers and as the README says, instead of `0`, so a script can tell a
  cancelled pick from a finished one. `--list` still exits `0`.
- A transfer rate under one byte a second, which the combining bar can briefly
  show, read `737.5 undefined/s`; it now stays in bytes.
- **The test suite cleans up after itself.** Some tests left a folder in the
  system temp directory on every run (`any-dl-ffmpeg-*`, `any-dl-test-*`).

## 4.7.2

- **Windows: Ctrl+C during a download now leaves a playable file.** ffmpeg was
  stopped with `kill('SIGINT')`, which on Windows ends a process outright: the
  MP4 lost its index (`moov atom not found`), so the partial file a stopped
  clip download keeps could not be opened. On Windows ffmpeg is now sent `q`
  on its stdin, which it treats like Ctrl+C, and is only ended if it has not
  stopped 15 seconds later. Linux and macOS are unchanged.
- **Windows: Chrome installed without admin rights is found.** Browser
  discovery looked only in `C:\Program Files` and `C:\Program Files (x86)`, so
  a per-user Chrome in `%LOCALAPPDATA%` — the installer's default when it is
  not elevated — was missed and Kick failed with "No Chrome/Chromium
  installation found." The folders now come from the environment, and Brave
  and Edge are looked for in each of them as well.
- **Windows: `-d ~\Videos` means your Videos folder.** Neither cmd nor
  PowerShell expands `~` for a program; `~/` was already handled, and now the
  backslash form is too, on Windows only.
- On Windows the "not found" hints for ffmpeg and Chrome show the PowerShell
  form of setting `FFMPEG_PATH` / `CHROME_PATH` instead of `export`.

## 4.7.1

- **A range too short to hold a keyframe is reported instead of saved.** For a
  stream, a `--from`/`--to` cut shorter than the gap to the next keyframe left
  a header-only MP4 and a success line, because the check compared the fetched
  length rather than what ffmpeg actually wrote. It now fails and removes the
  empty file, as it already did for direct downloads.

## 4.7.0

- **`--length <time>`: a cut by its length.** `--from 1:48:52 --length 90s`
  is `--from 1:48:52 --to 1:50:22` without the arithmetic. It takes a timecode
  as `--from` does, or a duration with a unit as `--split` does (`45s`, `15m`,
  `1.5h`), counts from the start when there is no `--from`, and is refused
  together with `--to`, which says the same thing.
- **`--chapter <name>`: one game by name.** On a Twitch VOD with chapters,
  `--chapter exodus` downloads the chapter whose title contains the name,
  ignoring case; a title equal to the name wins over titles that only contain
  it. The range is the one `--split chapters` gives that game's part: until the
  next chapter begins, the first from the start and the last to the end. A
  name that matches several chapters, or none, is refused with the
  chapters and their times instead of a guess; a video without chapters stops
  before anything is fetched. `--from`, `--to` and `--length` are refused beside
  it, since it is the whole range. It combines with `--split` by time, and with
  `--split chapters`, where it can be repeated to keep only the parts of the
  games named, numbered again from 1. The names are part of the `.parts.json`
  signature (`...:chapters=exodus|just chat`), so other names make a new plan;
  a `--split chapters` register without `--chapter` keeps its old signature.
  Refused with `--live`, `--all` and `--batch`.
- **Tab completion offers channels from file names too.** After a site word,
  besides the folders under `$ANY_DL_DIR`, it now offers the channel of every
  file saved under the default name (`<channel> - <date> - <title>.mp4`) in the
  output directory — `$ANY_DL_DIR`, otherwise the current directory — for bash,
  zsh and fish. Only the directory listing is read.
- `--qualities` sizes now follow `--length` and `--chapter` as they did
  `--from` / `--to`.

## 4.6.1

- **`--live` no longer ends on a connection dropped mid-playlist.** A playlist
  whose body was cut off after its headers arrived surfaced as a bare
  `TypeError: terminated` with a stack trace, which stopped the recording
  without saving an MP4. It is now an ordinary network failure, retried on the
  next poll, and elsewhere a plain message.
- **`--live` on a fragmented-MP4 stream survives a failed init segment.** One
  failed request for the `#EXT-X-MAP` segment (typically right after a new
  playlist session) ended the recording with a stack trace; it now costs that
  one segment, reported as missing, and the next segment asks again. Ctrl+C
  landing during that request stops and saves like Ctrl+C anywhere else.
- **`--split chapters` leaves nothing out.** A stretch before the first chapter
  marker, between two markers, or after a last chapter whose length falls short
  of the end was never fetched by any part. Each part now runs until the next
  chapter begins, the first from the start of the range and the last to its end.
- **The MP4 date tag matches the date in the file name.** It was the UTC date,
  while the name uses local time, so a stream that started late in the evening
  was tagged a day apart from its own name.

## 4.6.0

- **Record a stream while it is live: `--live`.** `any-dl <site> <channel>
  --live` records what the channel is broadcasting now, until the stream ends
  or Ctrl+C, and saves an MP4 either way. The live media playlist is polled at
  its target duration and each new segment is appended once, in order — by
  media sequence within a playlist session, and by the broadcast's own numbering
  (`EXT-X-TWITCH-LIVE-SEQUENCE`, `EXT-X-NET-LIVE-VIDEO-LIVE-SEQUENCE`) across a
  new one. Twitch adverts spliced into the playlist are left out, recognised by
  segment title, `twitch-stitched-ad` date ranges and stream-source date ranges.
  The end is noticed from `#EXT-X-ENDLIST`, from a playlist that stops answering
  on a channel no longer live, or after five minutes with nothing new. The
  `.part` is only ever appended whole segments, so it stays playable if the
  process dies, and running the same command while the broadcast is still live
  carries it on. Recording stops while there is still room for the MP4.
  Fragmented-MP4 live streams are handled as the VOD path handles them.
- **`--wait`** checks every minute until the channel goes live, then records,
  without asking anything.
- **Additive JSON.** `--live --json` describes the broadcast with
  `kind: "live"`. In `--progress json`, live `progress` lines have null
  `totalSeconds`, `estimatedBytes` and `ratio`, and add `live`,
  `advertSeconds` and `missedSeconds`; new `advert`, `missed` and `waiting`
  events. Nothing existing changed shape.
- Providers gain an optional `getLive(channel)`. Kick's is read from
  `kick.com/api/v2/channels/<slug>/livestream` with a plain request first and
  Chrome only when Cloudflare refuses it (it answers a non-Chrome user-agent for
  a few requests, then 429s).

## 4.5.0

- **`--clips --all` downloads a channel's clips**, narrowed and ordered:
  `--sort views` (the default, most viewed first) or `--sort date` (newest
  first), `--min-views n`, `--period day|week|month|all` (the sites' own
  buckets) and `--since YYYY-MM-DD` on top. `--limit n` keeps the first n in
  that order. Like `--all` for VODs it never asks, skips clips already on disk,
  carries on past a failed item and ends with the same summary and exit codes.
  In bulk a clip's file name carries its id, `<channel> - <date> - <title>
  [<id>].mp4`, because clip titles repeat and the second "LOL" of an evening
  would otherwise be skipped as already saved; a `--output-template` without
  `{id}` gets a warning. What each site allows is said rather than papered
  over: Kick sorts both ways and is paged through to the end, stopping early
  once nothing further can pass `--min-views` or `--since`, and waits out a
  rate limit before carrying on with what it has; Twitch sorts by views only
  and gives at most 100 clips of a period, so `--sort date` re-orders those and
  says so, and the run says when more would have qualified. `--since` alone
  asks for the shortest period that reaches back to it. The same options work
  with `--clips --list` and the clip picker, so a listing shows what `--all`
  would take.
- **Kick clip listings work again, without a browser.** The old listing
  returned empty pages for recent clips when sorted by date; listings now come
  from Kick's web API, which needs no Chrome (the channel's numeric id still
  does). A Kick clip listing is now sorted by views unless `--sort date` asks
  otherwise, the same as Twitch's.
- **Kick clips made since December 2026 download again**, by link or from a
  listing. The old clip endpoint answers them with nothing but a message; the
  web API is asked first now. They come as a master playlist, so the quality
  picker and `--quality` apply to them as they do to Twitch clips.
- **Ctrl+C stops cleanly wherever it lands.** Pressed while a `--split` part
  was still being looked up — between parts, or before the first one had
  started — it ended the process without the "Stopped during part N" line and
  left the lock file behind for the next run to clear. It now prints that line
  and releases the lock there too, and a single download interrupted before
  any of it arrived says "Stopped before anything was downloaded" instead of
  failing on the missing `.part` file. Ctrl+C while the pieces are being
  combined into the MP4 also stops with that message now, rather than with an
  error about the remux coming out short.

## 4.4.0

- **Bulk downloads: `--batch <file>` and `--all`.** `--batch` (or `-a`) takes
  a text file of links, one per line, with blank lines and `#` comments
  skipped and `-` for stdin. `any-dl <site> <channel> --all` takes every VOD
  the channel still has listed, oldest first, narrowed with `--since
  YYYY-MM-DD` or `--limit n` (the newest n). Each item goes through the same
  path as a single download — `--quality`, `--from`/`--to`, `--split`
  (including `--split chapters`), `--output-template`, resuming and the lock —
  but nothing is ever asked: without `--quality` each item is taken in its
  best quality, and one that will not fit fails instead of prompting. An item
  whose file is already on disk is skipped rather than saved again as
  `… (2).mp4`, so re-running the same command fetches only what is new. A
  failed item does not stop the rest; the summary lists each failure with its
  reason and the exit code is 1 if there was any. Ctrl+C stops the whole batch,
  leaving the current item to resume next time. With `--progress json`, lines
  in a batch gain `item` and `id` fields and each item ends with an `item`
  event; a single download's output is unchanged. Twitch lists at most a
  channel's newest 100 VODs, and `--all` says so when it reaches that.

- **`--split chapters` saves a file per game.** Each of a Twitch VOD's
  chapters becomes its own part, named `<name> - part 02 - Exodus.mp4` and
  titled `… (part 2/2: Exodus)` inside the file. It is a `--split` like any
  other — the parts register, resuming, the lock and the free-space check before
  each part all apply — and with `--from`/`--to` only the chapters the range
  touches are kept, cut at its edges. A chapter of a few seconds is folded into
  its neighbour. A VOD without chapters (any Kick VOD, a single-game Twitch VOD)
  stops before the quality prompt and suggests a time-based split. Time-based
  parts, their names and their registers are unchanged, so downloads already in
  progress resume as before.
- **`--replan` re-cuts the parts of a `--split` download still to come.** The
  parts are planned once, from the free space at the start, so a register made
  on a roomy disk could go on asking for parts that no longer fit, and the only
  way on was editing it by hand. `--split auto --replan` (or any size or
  duration with `--replan`) cuts again only the parts not saved yet; finished
  parts, their files and their names are untouched, the new parts are numbered
  on from the last finished one, and the register records each re-cut. It only
  happens when asked for. `--split chapters` plans cannot be re-cut.
- **A resumed `--split` run reports the plan it actually follows.** It used to
  print the part length from `--split` as given this time, which is not what a
  resumed register cuts by; with `--split auto` it differed whenever the free
  space had changed. It now prints the register's plan, and says in one line
  when `--split` asks for something else and how to re-cut or start over. A
  resumed `--split auto` run on a disk that has since filled up no longer stops
  before it can even check the next part.
- **The parts register is replaced whole**, through a temporary file, so a crash
  or a full disk while it is written cannot leave half a register behind.
  Registers, part names and downloads already in progress are otherwise
  unchanged.
- **An absolute `--output` path is used as given.** `-o /tmp/x.mp4` used to
  land in `<output directory>/tmp/x.mp4` — under `ANY_DL_DIR`, `--dir` or the
  current directory. It now writes `/tmp/x.mp4`. Relative names, the default
  name and `--output-template` land exactly where they did before.

## 4.3.0

- **Twitch VODs served as fragmented MP4 download again.** Since December 2026
  many Twitch VODs come as an initialisation segment plus `.mp4` pieces instead
  of MPEG-TS, and every one of them stopped with "not supported yet (fragmented
  MP4)" at every quality. The initialisation segment is now written once at the
  start of the working file and the pieces follow it; `--from`/`--to`,
  `--split`, `--connections`, retries and resuming work as before, and a resume
  checks that the file still begins with that segment before adding to it.
  Kick and MPEG-TS Twitch VODs are unchanged, and downloads already in progress
  resume as before.
- **Tab completion for bash, zsh and fish.** `any-dl --completion <shell>`
  prints a script that completes every option, quality names, `--progress`
  modes, the site word in `any-dl kick <channel>`, and channels already
  downloaded into their own folder under `$ANY_DL_DIR`. It is generated from the
  same option table the parser reads, so a new option is completed without
  anyone remembering to add it. The README shows where to put it for each shell.
- **`--output-template` names files from a pattern.** Fields `{channel}`,
  `{date}`, `{title}`, `{id}`, `{quality}`, `{provider}` and `{kind}` go
  wherever you like, and each `/` makes a folder under the output directory,
  created as needed: `--output-template "{channel}/{date} - {title}"`. Values
  are cleaned for every filesystem and can never add a folder or climb out of
  the output directory; an unknown field stops the run before anything is
  fetched. It works with `--split`, resuming and the never-overwrite rule.
  Without it, file names, part names and the parts register are unchanged, so
  downloads already in progress resume as before.
- **Twitch chapters are written into the MP4.** Twitch marks a VOD up with each
  game played and when; those markers now become real chapters in the file, so
  a player can jump from one game to the next. A `--from` / `--to` slice and
  each `--split` part get the chapters that fall inside them, moved to match.
  They are listed before the download starts, and `--json` gains a `chapters`
  array of `{ title, startSec, durationSec }` — empty for Kick, for clips, and
  for a VOD that stayed on one game. The field is an addition, so
  `schemaVersion` stays at 1.
- **The title, channel, stream date and source link are written into the MP4.**
  Players and file managers show them, and a file moved out of its folder still
  says what it is. Parts of a `--split` download carry "(part 3/21)" in the
  title.
- **Running a finished `--split` download again no longer starts it over.** The
  parts register used to be deleted once the last part was saved, so the same
  command afterwards fetched the whole stream a second time. It now stays,
  marked complete, the run says all parts were already saved, and a script can
  read it to tell a finished run from one that never started. Delete it to
  download again.

## 4.2.1

- **Kick VODs without a thumbnail download again.** Some playback answers carry
  no thumbnail, which is where 4.2.0 found the plain recording; it then fell
  back to the ad-insertion proxy, which refuses Node's requests with HTTP 403.
  The recording is now found through the proxy's playlist instead, whose
  segments point straight into it. This is what kept the weekly live check
  failing.

## 4.2.0

- **Kick VODs download again.** In December 2026 Kick gave its VODs new ids and
  stopped returning a stream URL from the endpoints this tool read: listings
  came back with an empty source ("No VODs found") and single VODs with a 404.
  The tool now lists a channel through `web.kick.com` and asks the player's own
  playback endpoint for the stream, then downloads the plain recording rather
  than the ad-inserting proxy the site's player uses. Neither step needs a
  browser; Chrome is still used once per channel to look up its numeric id, and
  for clips.
- **Downloads no longer fail with a bare "fetch failed" on a busy connection.**
  Node 20 gives each connection attempt 250 ms; with an upload running beside a
  download, round trips reach half a second and every request failed. The
  window is now 2.5 s, which costs nothing on an idle link.
- **A failed write no longer crashes with a stack trace.** The file stream's
  `error` event had no listener, so a full disk ended the process before the
  friendly "The disk is full" message could appear. Write failures now stop the
  download cleanly, keep what was fetched for resuming, and explain `ENOMEM`,
  which WSL returns for Windows drives (`/mnt/c`, …) when memory is short.
- **An interrupted download can be resumed.** Stop it with Ctrl+C, or lose the
  connection, and running the same command again carries on from the last piece
  it finished rather than starting the file over.
  - A stream is a playlist of ten-second pieces, and those are now fetched here
    instead of by ffmpeg, which is what makes the rest of this possible. ffmpeg
    still writes the MP4, by copying the finished local file — there is no
    re-encoding, and the result is byte-for-byte what it was before.
  - The pieces accumulate in a `.part` file next to the output, with a small
    file recording the position. Both are removed once the MP4 is written.
  - Changing the quality or the `--from` / `--to` range starts again, because
    that is a different set of pieces.
  - **Ctrl+C no longer leaves a shortened but playable MP4.** It leaves the
    `.part` file instead, and says how to continue. That is the trade for being
    able to resume at all.
- **`--split` saves a long stream as several files** instead of one, for when
  the whole thing cannot fit: `--split 2h`, `--split 10GB`, or `--split auto` to
  size the parts against the free disk. Parts are downloaded one after another
  and it stops with exit code `75` when the next one will not fit; move the
  finished parts away, run the same command again, and it continues.
  - Which parts are done is kept in a `.parts.json` register beside the output,
    deliberately not inferred from which files are on disk — moving finished
    parts off the machine is the whole point, and a tool reading the directory
    would fetch them all over again.
  - A 22-hour stream at 1080p60 is 87 GB, and 174 GB while it assembles, so on
    most machines this is the difference between possible and not.
- **A download now needs about twice the final size in free space while it
  runs**, because the pieces and the MP4 built from them are on disk together.
  The quality picker and the space check both work from that peak rather than
  from the size of the finished file, so an impossible choice is refused before
  it starts instead of filling the disk two thirds of the way in.
- **Running out of disk says so**, and what was fetched is kept, so freeing
  space and re-running continues from there rather than starting over.
- **Resuming survives a partial file shorter than its own record.** The record
  now holds the byte offset each piece ended at, so whatever state the file is
  left in, it is rewound to the last complete piece. Recording a single total
  assumed the file could never be shorter than the record — which is exactly
  what a failed write leaves behind, and it discarded the whole download.
- **The combining pass has its own progress bar.** It used to print
  "Combining N parts…" and then sit there — on a 26 GB stream that is minutes of
  apparent silence. It now shows position, size, rate and an ETA, the same
  display the fetch uses. In `--progress json` it reports as a separate
  `combining` event with the same fields, so a reader that only knows
  `progress` is unaffected.
- **Two runs can no longer write the same download.** The output is locked for
  the length of a run, and a second one stops with a message naming the process
  that holds it. Without that they share the `.part` file, the resume state and
  the parts register, and the last write wins: one run truncated the pieces the
  other was still assembling, ffmpeg read a short file and exited successfully,
  and a part missing half an hour of video was recorded as finished. A lock left
  behind by a crash is checked and cleared rather than inherited.
- **A finished file is measured against the pieces it was built from.** ffmpeg
  exits 0 on a short read, so a result materially shorter than its input is now
  a failure rather than a success; the pieces are kept so the next run can
  finish the job. There was already such a check for a file with no frames at
  all — this covers the case where most of it arrived.
- **One failed piece is retried on its own**, four times with a widening delay,
  instead of a single bad response costing the whole transfer.
- **`--connections <n>`** sets how many pieces are fetched at once, 1–16,
  default 8. Be sceptical of it: on a fast line one connection already saturates
  it, and eight measured about 11% quicker end to end here, with sixteen no
  better than eight. It helps where round trips rather than bandwidth are the
  limit. The reason to fetch pieces individually is resuming and retrying.
- `--from` no longer reads through everything before the position it was given;
  it selects the pieces that cover the range and trims the first one locally.
  Accuracy is unchanged — still keyframe-bound, as it was.

`--json` and `--list --json` are unchanged, and `schemaVersion` stays at 1.
Existing `--progress json` fields are unchanged too, with two additions: updates
now come as bytes arrive rather than once per piece, so the roughly-twice-a-second
cadence holds on a slow connection, and the combining pass emits its own
`combining` event alongside `progress`. Filter on `event` if you do not want it.

## 4.1.0

- A clip's quality can now be chosen, where the site serves more than one. Kick
  serves a single file per clip, but Twitch offers four or so, and the largest
  was taken without asking — `--quality 720` on a clip did nothing, and
  `availableQualities` came back empty for something with four of them.
  - Clips now go through the same picker and the same `--quality` as a VOD.
  - There is less to show for them: Twitch states a height and sometimes a
    frame rate, but no width and no bitrate. Columns nothing can fill are left
    out rather than printed as "unknown", and a clip carries no size estimate
    or disk-space warning, because neither would be measured.
  - A clip served as a single file still skips the question.

## 4.0.1

Tidying up after the second site landed. Everything here is a place that still
behaved, or still read, as though there were only one.

- `--yes` now refuses an ambiguous channel name instead of stopping to ask which
  site it means. It promises no prompts, and every other prompt already honoured
  it — the README and `--help` both said this was the behaviour, so the code was
  the odd one out. Only an interactive `--yes` changes; without a terminal there
  was never a picker.
- Setting `FFMPEG_PATH` to the bundled `ffmpeg-static` binary is now recognised
  as using the bundled build. It was recorded as a system one, which suppressed
  the message explaining that these builds crash on some systems (WSL2 among
  them) and that a distribution build fixes it — so the one person who needed
  that message got a bare `killed by SIGSEGV`.
- `--qualities` no longer tells you a clip has only one quality. Twitch serves
  clips in several sizes and the largest is taken; `availableQualities` is
  empty for a clip because the quality was not chosen here, not because the site
  offers one. The README now says so, and selecting one is on the roadmap.
- The last fallback to Kick is gone. Nothing reached it — a bare channel name
  has asked which site since 4.0.0 — but the code still named a default site,
  which is the assumption the design rejected sitting where the next reader
  would take it for intent.

No change to `--json`, `--list --json` or `--progress json`.

## 4.0.0

- **Twitch is supported**, VODs and clips, from a link or a channel name. It
  needs no browser: unlike Kick there is no Cloudflare in the way, so if Twitch
  is all you use, ffmpeg is the only requirement left.
- The queries sent to Twitch are written out in full rather than sent as
  persisted queries — an operation name plus a hash of a query Twitch already
  knows. Hashes are what most tools use and they are the usual reason those
  tools break, since Twitch rotates them whenever the schema moves. This costs
  one larger request and keeps working across those changes.
- **Breaking: a bare channel name is no longer assumed to be a Kick channel.**
  A name looks the same on every site, and with two sites there is a real
  question to answer, so `any-dl somechannel` now asks which one you meant.
  Announced in 3.1.0, and this is where it lands.
  - In a terminal, a picker appears. Name the site first to skip it:
    `any-dl kick somechannel`.
  - **In a script there is nobody to ask, so it now fails** rather than
    silently downloading from the wrong site. Set `ANY_DL_PROVIDER=kick` once,
    or pass `--provider kick`, to restore the previous behaviour exactly.
  - A link is unaffected: it says which site it belongs to and always has.
- A quality is now named after its resolution rather than the playlist's
  internal group id. The two agree on Kick, but Twitch calls the source
  rendition `chunked` — which would have appeared in the picker under that
  name, and made `--quality 1080p60` miss the variant that is 1080p60.
- Fetching a playlist has a timeout. A CDN that accepted the connection and then
  went quiet used to hang the tool until it was killed.
- Error messages name the site that actually failed instead of always saying
  Kick, and `npm run smoke` covers both sites — it had been pointing at a module
  path that moved in 3.0.0, so it had not run since.

The `--json`, `--list --json` and `--progress json` shapes are unchanged, and
`schemaVersion` stays at 1. Twitch items simply arrive with `provider: "twitch"`.

## 3.2.0

- Press `c` in the channel picker to swap between a channel's VODs and its
  clips, instead of quitting and rerunning the command with `--clips`. The
  other list is fetched at that point, so nothing is downloaded up front.
- Switching to a list that turns out to be empty says so and switches back,
  rather than ending the run — the list you came from is known to have had
  something in it.
- The picker now takes optional single-key actions in general. It knows nothing
  about what they mean; the caller supplies the key, the hint shown in the
  header and the value it resolves with.

## 3.1.0

- Choosing a site is now possible without a link. Name it before the target —
  `any-dl kick somechannel` — or pass `--provider kick`, or set
  `ANY_DL_PROVIDER`. Naming it first is also how you reach a channel whose name
  happens to match a site.
- A link still decides by itself, and always wins; a link that contradicts an
  explicitly named site is refused rather than quietly overruled.
- Running the command with no arguments now asks for "a link, or a channel
  name" in one prompt, rather than asking which site first. A pasted link
  answers that question already, so most people never see it.
- When a bare name really is ambiguous, a picker appears — but only once more
  than one site is supported. With a single site the answer is known, so
  nothing is asked. Without a terminal, an ambiguous name fails with a message
  naming `--provider` instead of guessing.

## 3.0.0

- Sites are now handled by providers: one module per site under
  `src/providers/`, picked by the link's hostname. Adding a site means writing
  that module and listing it in the registry — `cli.js` no longer knows about
  any particular site. A bare channel name still goes to Kick, because nothing
  in a name says which site it belongs to; a `--provider` flag can decide that
  once there is a second one.
- The machine-readable output is normalised, and is now assembled field by
  field instead of being whatever the Kick module happened to return. That old
  approach meant each new site would have quietly renamed or widened the
  contract:
  - `uuid` is now `id`, since other sites do not use UUIDs.
  - `masterUrl` and `directUrl` no longer appear. They are how a provider
    fetches a thing, not something a caller should read. `sourceUrl` is
    unchanged and is still what you hand to a player or to ffmpeg.
  - `provider`, `webUrl` and `schemaVersion` were added. `schemaVersion` is
    bumped only when a field is removed or changes meaning, never when one is
    added.
- A link to a site that is not supported now fails saying which site it was and
  which ones are supported, instead of "Not a kick.com link".

## 2.0.0

- Renamed to any-dl. The old name described one site, and support for more is
  planned — a name that would have to be abandoned later is worse than one
  changed now, while the package is days old. Install it with
  `npm install -g any-dl`; the kick-vod package is deprecated and points here.
- The command is now `any-dl`. There is deliberately no `kick-vod` alias, so
  both packages can sit on a machine without fighting over the same name on
  PATH.
- `KICK_VOD_DIR` became `ANY_DL_DIR`. The old variable is no longer read, so a
  shell profile that sets it needs updating.
- The cached Chrome profile moved to `any-dl-chrome-profile` in the temp
  directory. The Cloudflare clearance cookie is therefore fetched once more on
  the first run after upgrading.

Nothing about what the tool does changed: the same targets, options and output
formats, including `--json`, `--list --json` and `--progress json`.

## 1.9.0

- Add --progress json, emitting NDJSON on stdout for programs driving the tool
  rather than people watching it. Nothing else is written to stdout in that
  mode, so the stream can be read line by line.
- Add --list --json, so a channel listing can be polled for new streams without
  parsing text meant for humans.
- --no-progress is now an alias for --progress none, and keeps working.

## 1.8.2

- Publish to npm automatically when a release tag is pushed, using npm trusted
  publishing over OIDC — no long-lived token is stored anywhere, and the package
  gets a provenance attestation tying it to the commit that built it. The
  workflow refuses to publish if the tag and package.json version disagree.

## 1.8.1

- Published to npm: install with npm install -g kick-vod, or run it once with
  npx kick-vod. The README leads with that rather than with cloning the repo.
- Fix the package description, which still claimed no npm dependencies — untrue
  since ffmpeg-static was added as an optional one, and visible on the npm page.
- Normalise the bin path, which npm was silently correcting on every publish.

## 1.8.0

- Add issue templates, a contributing guide and a prominent invitation in the
  README to ask for anything the tool is missing, however small.
- Document why other Kick downloaders stopped working (the UUIDv7 id change),
  since that is what people search for when theirs breaks.
- Prepare for npm: broader keywords, CHANGELOG shipped in the package, and a
  repository description that no longer claims zero dependencies.

## 1.7.1

- Drop the realtime multiple from the interactive progress display. It is
  meaningless without knowing what it measures, and the transfer rate already
  answers how fast the download is going. It still drives the ETA, and is still
  reported when output is not a terminal, where the reader is a log.

## 1.7.0

- Rework the progress display. It now shows position against the requested
  range, downloaded bytes against a projected total, and the actual transfer
  rate in MB/s — previously it reported only a position, a running total and a
  multiple of realtime, which said little about how big the file would get.
  Laid out over two lines when the terminal has room, one when it does not.
- Project the final size from bytes actually received rather than the playlist
  bitrate, so the figure sharpens as the download proceeds.
- Document the channel-name flow in the README, with the VOD picker.

## 1.6.1

- Bring the README up to date with the current flow. The sample output at the
  top still showed the pre-1.5.0 sequence, with no quality picker; it and the
  feature list, the --yes and --qualities descriptions and the exit codes now
  match what the tool does. Sample output was regenerated by running the tool.

## 1.6.0

- Check free disk space before downloading. The quality picker shows how much
  room is left and marks any variant that will not fit; if the chosen one is too
  large, the download asks for confirmation first, defaulting to no.
- Refuse outright rather than filling the disk when there is no one to ask —
  with --yes or without a terminal, insufficient space is an error, not a prompt.
  Space that cannot be determined is treated as unknown, never as empty.

## 1.5.0

- Choose the quality from a list instead of silently taking the best one. It
  shows resolution, bitrate and an estimated file size for the range being
  fetched, with the best quality preselected; picking one starts the download,
  so it replaces the separate confirmation rather than adding a step.
  Passing --quality still skips it, as do --yes and non-interactive runs.
- --qualities now includes the same size estimates.
- Fix column alignment in the pickers: the renderer collapsed runs of spaces,
  so any aligned output came out ragged.

## 1.4.0

- Answer the download prompt with a single keypress. `y` or `n` acts
  immediately; Enter still takes the default. Non-interactive runs are unchanged.

## 1.3.0

- Add a live smoke test (`npm run smoke`) that exercises the real path: reads
  the Kick API through Chrome, resolves a VOD from whichever of a few channels
  answers first, and copies ~12 seconds of the lowest quality before deleting
  it. Runs weekly in CI and on demand, deliberately not on pull requests, since
  the offline suite never touches Kick and so cannot catch an API change.
- Ship a working ffmpeg. `ffmpeg-static` is now an optional dependency, so
  `npm install` produces a tool that runs with nothing else to set up.
  A system ffmpeg still takes priority — detection order is `FFMPEG_PATH`, then
  `PATH`, then the bundled build — because the prebuilt static binaries crash on
  some systems, WSL2 among them. `npm install --omit=optional` skips the
  download entirely.
- Report a segfaulting ffmpeg as such instead of "exit code null", and point at
  installing a system build. Signals are now named in the error message.

## 1.2.0

- Drop the quality suffix from generated filenames. `[1080p60]` said nothing the
  file itself does not, and downloading one VOD at two qualities is rare enough
  that the existing " (2)" collision suffix covers it.
  Names are now `<channel> - <date> - <title>.mp4`.
- Fold accented Latin letters in filenames to plain ASCII (`STREAMERÓW` →
  `STREAMEROW`, `Łódź` → `Lodz`, `Straße` → `Strasse`), so names survive moving
  between filesystems and machines. Cyrillic, Greek and CJK are left untouched,
  having no ASCII equivalent worth substituting.
- Fail instead of reporting success when ffmpeg writes an empty file. A
  `--from`/`--to` range shorter than the gap to the next keyframe produces a
  valid but frameless MP4, and ffmpeg exits 0 for it, so `✓ Saved` was printed
  for a file containing nothing. The empty file is now removed and the error
  explains how to widen the range.
- Only pass ffmpeg's `-reconnect` options for HTTP sources. They belong to the
  HTTP protocol handler, and ffmpeg refuses to start with them for any other
  input ("Option reconnect not found").

## 1.1.0

- Clean up generated filenames. Stream titles often end in a run of chat commands
  (`!sklep !skins !holy`) that describe nothing; those are now stripped, along with
  exclamation marks, which trigger history expansion in interactive shells. Titles
  are truncated on a word boundary. Accented characters are preserved.
- Add `KICK_VOD_DIR`, a default output directory, so the command can be run from
  anywhere without landing files in the current directory. `--dir` still wins.
- Add `--channel-dir` to save into a per-channel subdirectory.

## 1.0.1

- Fix a crash at the "Start download?" prompt. The prompts built their interface
  with `createInterface` from `node:readline`, whose `question()` takes a callback
  and returns `undefined` — so awaiting it threw
  `TypeError: Cannot read properties of undefined (reading 'trim')`.
  They now use `node:readline/promises`.

## 1.0.0

First public release.

- Download Kick VODs and clips to MP4 with `-c copy` (no re-encoding)
- Best available quality by default; `--quality` accepts `best`, `worst`, an exact
  variant (`1080p60`) or a height (`720`)
- Supports both Kick id schemes, including the newer UUIDv7 links — a new-style id
  is resolved by decoding its embedded start-time timestamp and matching it against
  the channel's VOD listing
- Channel targets open an arrow-key picker; `--list` prints them instead
- Partial downloads via `--from` / `--to`
- Real progress bar with percentage and ETA, derived from the known VOD duration
- Zero npm dependencies — uses an already-installed Chrome and your own ffmpeg
- Never overwrites existing files; Ctrl+C leaves a playable MP4
