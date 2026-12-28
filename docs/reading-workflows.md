# Reading workflows

## X and YouTube

X posts, threads and articles are read through FixTweet. YouTube imports use
yt-dlp to read the video's own captions or YouTube's generated captions in
the original spoken language, even when the video is dubbed. When yt-dlp
cannot provide captions, an Invidious instance can supply English captions.
Invidious does not identify the original language. A video without captions
stays unimported. Both X and YouTube imports stage in your inbox for you to
promote. Equivalent URLs, such as `youtu.be` links or links with tracking
parameters, return an existing item when it was previously saved.

Code gathers and stages text directly. When captions are burned into X
video frames, a tool-free vision model can read strips of those frames.
The staged item marks that transcription as model-read. It covers at most
four videos per post and 15 minutes of video total. A paid trial or a model
without qualified image support leaves the post staged with a caption
notice. A temporary download or caption-reading failure leaves the post
unstaged so you can retry. Tuber does not use speech-to-text.

Items above reading-lite's 128,000-byte inbox limit are shortened, with a
notice in the staged text and in the reply.

FixTweet (`api.fxtwitter.com`) receives imported X links. An Invidious
instance receives the video ID when used as a fallback. Set
`TUBER_INVIDIOUS_URLS` to a comma-separated list to choose instances.

The update timer checks yt-dlp and Deno for new releases about once a day
and verifies each download against its published checksum. Tuber runs those
tools from `/opt/tuber/tools` and runs them and ffmpeg without tokens or keys.

## Newsletters

With a [Google sign-in](operations.md#the-google-sign-in), Tuber checks the last
14 days of mail in your Gmail inbox at 1 AM, 7 AM, 1 PM and 7 PM New York
time, and when you send `sweep`.

- Each newsletter is turned into Markdown by code and staged in your reading-lite
  **inbox**, under the post's web address. Its email is then archived and marked
  read. Nothing is promoted to your library.
- An email stays in your inbox, and you are told once, when it stops at a
  paywall, is too long for the inbox (what fits is staged) or has no text.
- A sweep that changes nothing sends nothing.
- Simple rules decide what is a newsletter. For a sender they cannot settle, the
  model is asked and sees only the sender and subject. With no model, that email
  stays.
- `skip` lists the senders whose mail is left alone and `keep` those whose mail
  is always imported, whatever the rules make of it. `skip add <sender>`,
  `keep add <sender>` and their `remove` forms edit them. Both lists start empty,
  so add your own before the first sweep. Only these commands change them, never
  the model.
- A message you move back to the inbox is left there.

When a link you send is refused or turns out to be paywalled, and the post is in
your mail, the full text comes from that email instead. Tuber never gets round a
paywall with cookies, archive sites or mirrors: if the email stops short too,
you are told and keep the preview. reading-lite cannot replace a reading it has
already made from the preview, so the full text is staged as a second item whose
address ends in `#from-email`.

`sweep newsletters --list` shows what a sweep would do and changes nothing.

## Saved videos

With a Google sign-in, Tuber looks at a YouTube playlist of yours at noon New
York time. YouTube's API no longer shows Watch Later, so you save videos to the
playlist named `Tuber` instead, which Tuber makes, private, the first time it
looks and finds none. `TUBER_YOUTUBE_PLAYLIST` names another one.

- A video with a transcript is staged in your reading-lite **inbox**, in the same
  way as a link you send, and removed from the playlist. A video already in your
  library or inbox is only removed.
- A video with no captions, or one that could not be read for now, stays in the
  playlist, and you are told once. The next noon tries it again.
- A removal that fails leaves the video in place and is retried without staging
  it twice.
- A sweep that changes nothing sends nothing, and one that fails tells the chat
  once a day.

`sweep videos` runs it now, from the machine.

## Repairing failed readings in bulk

At 6:00 AM New York time each day, and when you send `sweep failed`, Tuber pages
through up to 400 pages of your reading-lite library for readings whose status is `failed`
(a reading stuck pending for over five minutes counts, as reading-lite shows it
failed) and repairs them, newest first, through the same repair as the typed
`repair`. Ready readings are never touched. Nothing is promoted: a fix is staged
in your inbox on the reading's own address, and promoting it on the website fills
that reading; a reading reading-lite can simply process again is resubmitted under
its own id, which uses one of your reading slots.

- A run does at most 10 things, and stages nothing while your inbox holds 180 or
  more of its 200 items; it says so once, and goes on when there is room.
- It acts at most once per distinct failure, using reading-lite's last attempt
  ID or a fallback based on the error and record time. It acts on up to three
  distinct failures per reading. A staged item you discard is not staged again; the
  reading is fixed by hand with `repair <reading link>`. A passing error (the
  browser timing out, the network) is tried on later runs, up to three attempts per failure.
- A reading stuck pending, or one whose page a model refused to read, gets the
  fix its reason names. A page blocked as unsafe, behind a login or payment, or
  gone, a Reddit thread, and a failure of reading-lite's own model account or
  key, are left with the reason. A reason no rule names is left too, with a
  `repair <link>` for you to send, which may ask a model; the sweep asks none.
- One chat message per run lists what was staged, resubmitted or newly left, with
  links. A run with nothing new sends nothing, the same trouble is told once, and
  a run that fails tells the chat once a day. Only one run goes at a time.

`sweep failed --list` shows each failed reading, its reason and the fix it would
get, and changes nothing. It reads the failed entries without fetching their sources.
Use the [installed CLI](operations.md#commands-on-the-machine) for a preview
or manual run. Its status record is the `repairs` job.

## Repairing a failed reading

The reason reading-lite recorded picks the fix:

| Reading | Fix |
| --- | --- |
| Hacker News item | the Algolia API, then the Firebase API |
| Blocked or unreadable Discourse topic | the forum's raw posts |
| Other blocked, unreachable or unreadable page | opened in Chromium on your machine |
| A passing fault of reading-lite's own | submitted again |
| X post or YouTube video | read and staged as an import of its link would be |
| Anything else | the model names one of the fixes above, or none |

A page that asks for a login or payment, is marked by its publisher as paid, or
is gone is left alone: nothing bypasses a paywall. A file such as a PDF cannot
be repaired. Only a failed reading can be: reading-lite takes no new text for a
ready one. The text goes from its source to your inbox through code, cut at the
inbox's size limit with a note saying so.

An inbox item has no reading yet, so `repair` on its link skips the table: it
reads an X post or YouTube video as an import of its link would, and stages it
on the item's own address, which replaces the item. Any other item is left as
it is, since its text did not come from a source this agent reads.

The browser runs in a service of its own, under an account that cannot read your
tokens, started for one page at a time. It reaches the internet but not this
machine's own loopback or private network addresses.
