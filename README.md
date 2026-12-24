# Tuber

A small agent that imports links and email newsletters into
[reading-lite](https://readinglite.ai).
It runs on your own Linux machine and you talk to it through a Telegram bot.

## What it does

- A link, on its own or after `Import`, is saved to reading-lite. The reply is
  the reading's link and its summary line. No model is involved.
- An X post, thread or article is read through FixTweet (api.fxtwitter.com) and
  staged in your reading-lite inbox, where you promote it. Captions burned into a
  video are read from its frames by your model; speech-to-text is never used.
- A YouTube video is staged in your inbox with its transcript: the video's own
  captions, or YouTube's auto-generated ones in the spoken language, read by
  yt-dlp or, when that fails, by an Invidious instance. A video YouTube dubbed
  into other languages is read in the language it was made in; Invidious does
  not say which that is, so through it the English one is read. A video with no
  captions is not imported.
- A link you already saved returns the existing reading, also when it is spelled
  differently (`youtu.be`, `twitter.com`, tracking parameters).
- `repair <reading link>` (or `repair: <link>`) fetches the text of a failed
  reading again and stages it in your inbox on the reading's own address, so
  promoting it fills that reading. See [Repairing](#repairing-a-failed-reading).
- `sweep failed` repairs the failed readings in reading-lite now, as the 6:00 AM
  timer does. See [Repairing failed readings](#repairing-failed-readings-in-bulk).
- `repair <inbox link>` reads a staged X post or YouTube video from its source
  again and replaces the item's text, keeping its link: for an item staged before
  a fix to how its source is read.
- `delete <reading link>` names the reading and deletes it only if your next
  message, typed by you, is `yes`. A forwarded or inline-bot message can neither
  ask for a deletion nor confirm one.
- `status` shows the version, the model, the connection and when the token ends.
  The bot also warns you a week before it ends.
- `model` shows which model reads other messages; `model company/model` changes
  it, with a Cloudflare catalog id such as `anthropic/claude-opus-5.5`; a bare company name takes its
  default model; `anthropic/auto` or `auto` lets Cloudflare's Auto Router pick, see [The model](#the-model).
  Anything that is not one of these commands goes to that model. Changing the model, even to
  another company's, keeps the conversation.
- Ordinary messages are a conversation with that model, with no tools. See
  [Conversation](#conversation). `/new` starts a fresh one.
- `sweep` takes the newsletters out of your Gmail inbox now. `skip` shows and
  edits whose mail is left there, `keep` whose mail is always imported. See [Newsletters](#newsletters).
- `/skill list` and `/skill run <name> <text>` list and run installed skills,
  with no model. See [Skills](#skills).

- Routines, scheduled prompts you change by chatting with Tuber, arrive in the chat on their own. The six
  technical briefings are the first, Monday to Saturday at about 7:00 AM New York time. `/routine` (or `/brief`) lists,
  runs and changes them, and plain words such as "move Rust to 8am" ask to; "latest Spring Boot?" looks up a
  version. See [Routines](#routines).

The bot answers only your Telegram account, in your private chat with it.

## Routines

A routine is a name, a title, a schedule (weekdays and one time in America/New_York, or one date, after
which it turns off), a prompt of at most 4,000 characters (its line breaks kept), on or off, and up to 25 saved sources. There can be
20. With sources, a routine is a briefing: Tuber reads the sources and writes up what is new, checking every claim
against them (below). With none, one tool-free model call writes from the prompt, the time and the first lines of the
routine's own last five messages; it fetches nothing, links nothing, and the message is recorded as not checked
against sources. A run acts on nothing.

A routine with no sources may also look things up on the web at its time. If its prompt is one a public page would answer, such as
"What is the weather in Boston right now?", it runs the same public lookup as a typed question: at most two searches and eight
pages, only with `TUBER_SEARCH=on`, a Brave key and a ready model, never in a paid trial, and every statement checked against
the pages it cites. If its prompt asks for the last 30 days, it runs the 30-day engine (when it is on and installed). Routines
together spend at most 350 of the 900 searches allowed in 30 days, so your own questions keep the rest; the 30-day engine spends
none. A run that cannot look anything up sends one line saying why. Chat comes first: while a question you typed is being looked up or researched, a routine's run that needs the same service waits for the next poll without using an attempt, and a `/routine run` then says so and does nothing. A question you type while a routine's run is using the same service (the browser for a lookup, the engine for a 30-day answer) waits for it; one that needs the other service does not wait. A web answer is one message; if it would pass Telegram's limit, whole statements are left out from the end with a line saying so, and if even the first cannot fit, a notice says nothing was sent. These runs start in the `tuber-brief` service (the timer) or in the bot (the typed `/routine run`, which runs at once and goes on beside the command queue, or "run the Go routine" in words, after your typed yes); both use the `tuber`
account, the same environment file and the group-owned browser and engine sockets, so updating needs no `deploy/setup.sh` run. Routines are kept in the ledger, so adding or changing one needs no
update of the repository.

Out of the box, from the rows a ledger already held, Tuber sends one technical briefing a day, Monday to Saturday, to your chat at
about 7:00 AM America/New_York, as a normal message that notifies you:

| Day | Briefing | Name |
| --- | --- | --- |
| Mon | Java and Spring (JDK, JEPs, Spring releases, CVEs) | `java` |
| Tue | Go | `go` |
| Wed | Rust | `rust` |
| Thu | Claude Code | `claude-code` |
| Fri | Grok Build and Grok Bot | `grok` |
| Sat | OpenAI Codex | `codex` |

The routines live in the ledger's `briefings` table (the table, `tuber-brief.timer` and `brief due` keep their
names). Each row is the definition as JSON, with the old `days`, `time` and `scope` fields kept equal to what a
routine means (`scope` repeats the prompt), so the previous release reads every row. A row written before
routines has no prompt: its scope is the prompt, and the first time this release opens the ledger it writes one
into each such row, once, in one transaction, and moves the Grok Build naming rule (always say Grok Build, never
Cursor) into the grok row's prompt. A fresh install has no routines; add them by chat. `tuber-brief.timer` runs
`brief due --notify` as `tuber` every five minutes. A slot is due from ten minutes
before its time, is sent once, and stays open until 11:59 PM New York time that day;
a slot that ends the day unsent is recorded failed. A poll with nothing due leaves
no record. A send that fails is tried again at the next poll, three times, and then
you are told.

How one is made:

1. Code reads the listed sources, official first, at most 30 seconds each: RSS and
   Atom feeds, GitHub releases, issues and search, Hacker News (Algolia),
   Reddit, Discourse, Homebrew casks, endoflife.date, go.dev/dl, the Rust stable
   manifest, GitHub security advisories, web pages through the browser service,
   and saved Brave searches (below). About 60,000 tokens of excerpts are kept.
2. The window runs from the last briefing of that name (at most eight days) and
   adds the three days before it, marked as older. Anything a dated log of earlier
   briefings already gave is dropped, and the titles they gave in the last 30 days
   go to the writer, so a new page about the same work goes in only as an update
   that says what changed.
3. A model with no tools, the one `model` shows, returns JSON that cites item
   numbers, under short headings unless the prompt asks for none. It writes no addresses. It must have passed its check; in a paid trial
   it is not asked.
4. Code checks every claim: the cited items must exist, and each version, advisory
   ID (CVE, GHSA, RUSTSEC, GO, JDK) and date in it must be in those items. A claim
   that fails is dropped. Code makes the links from the cited items, the dates in New
   York time, a version line from the sources' own version facts, and one line of
   what could not be read, such as Reddit refusing this machine.
5. One message is sent, then the dated log is saved.

With no usable model, a trial, an answer that is not JSON, or nothing that checks
out, the dated list of what the sources said is sent instead. No other company is
tried. A quiet week is one line and asks no model. Friday's sources include
x.ai's changelog, which turns this machine away, so it shows as not reached and the
feeds that replace it are used.

### A morning digest

A routine whose sources are all of the digest's three kinds sends a morning digest instead of a briefing: one plain
message, every time it goes out (weekends and light days included), with **Calendar**, **Weather** and **Sports**
in that order, no links and no list of sources. You describe what to read in your own words and never type an address:
Tuber finds each calendar, place and team and asks once, listing them by name, before it saves them. An address you paste
still works, and Tuber maps it to a service or a team name; none is opened as a page, and a routine cannot mix these with
feed or page sources.

### Describing a digest in words

Say what you want, for example "Every morning at 6:30 send me a digest with my calendar and the Family calendar, the weather
for Cranberry Township PA, and how the Steelers and Chelsea did", or later "use Wexford for the weather in the morning
routine", "follow the Pirates in my morning digest" or "remove the Pirates from the morning routine". A model with no tools,
the source finder, reads only your typed message (or, for `find_sources`, the routine's saved prompt) and the time, and names
the calendars, at most one place with its state, and the teams with their leagues; what it cannot read it lists as not read.
Code then finds each one and writes every address:

- **Calendars** are matched in your own Google calendar list by "my calendar" (your primary one), an exact id or an exact title, ignoring case. No model sees a
  calendar's title; when none matches, the reply lists your calendar titles.
- **The place** is found through [Open-Meteo's geocoding](https://open-meteo.com/en/docs/geocoding-api) in the United States, in the state you named, the most populous
  first, and must have a National Weather Service forecast. Place data is from [GeoNames](https://www.geonames.org/), licensed
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Open-Meteo is asked only when you set up or change a place, never when a routine runs.
- **Teams** are matched in ESPN's team lists for the NFL, NBA, NHL, MLB and the Premier League, La Liga, Bundesliga, Serie A, Ligue 1 and MLS, by display name, short name, name, location and name, or abbreviation. A college or other team is not followed, and the reply says so.

One question lists what was found by name (your own calendar, the place with its county and state, each team with its league), what
the Sports part costs in searches, what was not read, and the whole prompt, with no address. Your typed yes saves it; a found place
replaces the digest's forecast, a unique part of a name removes a source, `find_sources` adds only what the saved prompt names and the routine lacks,
and changing the prompt changes only the prompt. Setting up spends no search. `/routine show` lists a digest's sources by name and kind.

| Source | Address | Read from |
| --- | --- | --- |
| A Google calendar | `https://calendar.google.com/calendar/embed?src=<calendar id>` and, optionally, `&title=<its name>` | the Calendar API, with your Google sign-in. If the id stops resolving, the one calendar with that title is read instead, and the digest says so |
| A forecast | `https://forecast.weather.gov/MapClick.php?lat=40.6848&lon=-80.107` | api.weather.gov |
| A team | an ESPN team page, such as `https://www.espn.com/nhl/team/_/name/pit/pittsburgh-penguins` or `https://www.espn.com/soccer/team/_/id/363/chelsea` | ESPN's team service, to check the team and save its name; the games are then searched for on the web, below |

- **Calendar** is today's events (New York time) from every calendar listed. Each item holds only a title, its times
  or all-day, the calendar's title and whether your own answer is still pending; never a description, a location, a
  guest, a link or an attachment, and cancelled and declined events and working-location entries are left out. Code
  marks every overlap of two timed events and every answer still pending. With a ready model (never in a paid trial)
  code lists every event itself and the writer adds an opening line and a short remark beside an event, and code drops any
  of them whose time, date or number is not in the items it cites, that is not made of the event's own words and plain words about the day, or that gives a time other than the event's start; otherwise code's own lines go out. A day too long for one
  message loses rows from the end of Calendar or Sports, with a line saying how many, then excess overlap notices and recovered-calendar notices (counted), then shortens answers still pending and failed reads to how many, and keeps those longest. This is the one place a model reads your
  calendar, so event titles and times reach the gateway and the model's company. An empty day is one line.
- **Weather** is the National Weather Service's forecast for the point: conditions, high and low, rain or snow at 30%
  or more (with the hours at 50% or more), wind at 20 mph or gusts at 30 mph, then sunset and the moon, which Tuber
  computes itself. A forecast that cannot be read is said in one line and the sunset and moon stay.
- **Sports** is yesterday's finals (score, opponent and home or away) and today's games (opponent, home or away,
  start time in ET and TV), looked up on the web with Brave search: two searches for each team, one for yesterday and one
  for today, so five teams spend 10 a morning, which is 300 of the routines' 350 searches in 30 days. It needs
  `TUBER_SEARCH=on` with a Brave key and a usable model, never in a paid trial; otherwise it says why in one line.
  Tuber opens at most two public pages for each search, only through the browser service, and a tool-free model reads short
  passages of them; code keeps a statement only when every score and time in it stands in the passages it cites, a
  final only when the passage giving its score names that day by date or weekday, and a game only when the passage giving
  its Eastern start does, since a date elsewhere on a page may be when it was posted. The date itself may come from the
  title of a page the statement cites, where ESPN writes it ("Thunder vs. Timberwolves (Dec 25, 2026) Pregame"). The message has no links. Teams that are off are left out, and with no game at all it says "Nobody plays." A game the
  search did not find is a game missed, so that line can be wrong, and an answer about another day's game counts as
  none found, as does one whose score or start stands only in passages that name another day, even when its page writes
  the day asked about elsewhere (ESPN's game strip writes a night game's start as the next UTC day); a team whose search or pages failed, or whose answer code could not check although a page it cites
  names that day, is named as unconfirmed.

A part that cannot be read says so in one line and the rest goes out. Without the calendar permission the Calendar part
says to sign in to Google again with setup. The log, the status record and the reply index keep how many events there
were, never their titles, and a digest joins chat context only when you reply to it or name it. Ask in chat to add a routine by
describing what it reads (it is made after your typed yes), then `/routine run morning` to see it, or add a source
later with `/routine source add morning <address>` or in words.

On the machine (the first two send to the chat; `--print` sends nothing):

```sh
sudo -u tuber tuber-run brief list
sudo -u tuber tuber-run brief run rust [--print]
sudo -u tuber tuber-run brief due [--notify]
```

The status reader lists `briefings` as a fourth job beside the sweeps and the
updater: its schedule is each briefing's slots, its next run the next slot, and it
is late 30 minutes after a slot that nothing was sent for. A briefing's outcome is
`changed` (sent), `quiet`, `partial` (a source that should have answered did not,
or a slot was missed) or `failed` (nothing could be sent). A community site
refusing a request is counted as not reached and does not make a run partial.
Claude Code's briefing reads its GitHub releases, which carry the same text as
`CHANGELOG.md`.

### From Telegram

Fixed `/routine` commands (`/brief` is the same command) are recognized without a model; only `/routine run` can then use one, as the row below says:

| Command | Does |
| --- | --- |
| `/routine list` | each routine, whether it is on, its time, the next one and the last sent |
| `/routine show <name>` | its prompt and sources; `/routine log <name>` lists what it last sent |
| `/routine run <name>` | runs it at once, since you typed it, logs it and records the run like the timer's; with no sources, a prompt a public page would answer or that asks for the last 30 days can use a web lookup or 30-day research for that run, which goes on beside the command queue, as a run with a saved search does. Asking in words ("run the Go routine") puts a question first and runs only after your typed yes |
| `/routine time <name> <day> <h:mm am\|pm>` | moves it, for example `/routine time rust wed 8:00 am`; the day may be left out |
| `/routine time <name> on <date> <h:mm am\|pm>` | makes it a one-day routine, for example `on dec 25 9am`, `on tomorrow 9am` or `on 2026-12-25 9am`; it turns off after that day and a past date is refused |
| `/routine on <name>`, `/routine off <name>` (or `resume`, `pause`) | turns it on or off |
| `/routine source add <name> <address> [label]`, `/routine source remove <name> <source>` | edits its sources; after `/routine source add <name>`, one address and label to a line adds several, each checked on its own |
| `/routine prompt <name> <words>` | changes what it does each time |
| `/routine remove <name>` | asks, and removes it only after your yes |

Or say it: "move Rust to 8am", "add a Sunday Python routine that ...", "add a routine that reminds me to stretch tomorrow at 9am",
"send me the Go briefing", "latest Spring Boot?", "what changed in Claude Code's newest release?",
"advisories for tokio". Plain words about a change go through the model's
`propose_routine_change`, which shows the change before and after, with the whole prompt, and does
nothing until your next message, typed by you, says yes. `run_routine` asks the same way. A forwarded or inline-bot
message can neither propose a change, confirm one nor run a routine. Reply to a routine's message with "move it to 8am" and the
model is told which routine you mean, and nothing it said.

A source is saved only when it is an https feed, a GitHub project, a package's GitHub advisories, an arXiv query or a saved search's words, and the
destination is judged public. A feed is the one kind fetched directly from an address anyone can name: its host must be public, every redirect hop is
checked, and it is fetched, at setup and at each run, only over connections that can reach public addresses, because the address checked is the
address connected to. A GitHub project's releases and a package's advisories are read from fixed GitHub endpoints that Tuber writes, with no such
check, and a saved search's pages are opened only by the browser service's public-only unit. Everything but a saved search must answer with dated
items when it is saved; a saved search spends no search at setup, and is filtered to pages dated in its window only when it runs. A briefing is described in words too, as below; a feed or page routine that names nothing Tuber can find has no sources until you add one.

**Describing a briefing in words.**

Say what you want, for example "I want a weekly LLM engineering briefing on Mondays at 8: new releases of inference servers like vLLM, security
advisories for transformers, a good blog or two, new RAG papers, and news on LLM serving". The source finder also names GitHub projects
(`owner/name`), package advisories (ecosystem and package), feeds by address, arXiv search terms and Brave search words, and code checks each as a
typed source is checked:

- **A project** needs GitHub releases with dated items.
- **A package** needs a dated advisory from GitHub's advisories, the very endpoint the routine reads each run; a name with none on record there cannot be told from a misspelling.
- **A feed** goes through the feed probe: https on a public host, every redirect checked, dated items. A page that is not a feed is refused.
- **arXiv terms** become an `export.arxiv.org` query that code writes (at most five terms of six plain words each).
- **Search words** get the saved-search checks (no link, email, id, key or long number, at most 12 words). At most three searches are saved from one
  description, since each run spends one of the routines' searches for each; a repeat, or a search the routine already saves, takes no slot.

What fails a check is named under **Not found** with the reason and is never saved. One question lists each source by name (the project, the
package, the feed's title or host, the arXiv terms, `Search:` words) with the searches a run spends, and your typed yes saves them. Setting up
spends no search. The finder sees only your typed message (or, for `find_sources`, the routine's saved prompt) and the time, never a page, and code writes every address except a feed's, which the model names and which is probed before it is saved. A request that mixes a digest's calendars, place or teams with a briefing's sources is refused before anything is checked.

A Brave search address, such as `https://search.brave.com/search?q=LLM+evaluation+methodology`, is saved as
its words, which get the same checks as a typed question's search words: no link, email, id, key or long
number, and at most 12 words. Saving it searches nothing. At each run, with `TUBER_SEARCH=on`, a Brave key and
a ready model, and never in a paid trial, code makes that one search for pages Brave first saw in the window,
from the routines' 350 searches, and waits for the next poll while a question you typed holds the browser. It
opens at most four results through the public-only browser, never a link the routine's briefings gave in the
last 30 days, and keeps a page only when the page gives its own publication date inside the window. Brave sees
only the saved words. When it cannot search, the briefing says so on its not-reached line and goes out from the
other sources.

`latest_version` (JDK, Go, Rust, Spring projects, Claude Code, Codex, or any GitHub
`owner/name`), `release_notes` (summarized by the same tool-less writer and
checked the same way) and `advisories` (GitHub advisories, OSV, the Go
vulnerability database and RustSec) reply as code wrote them, with links. The
tool route's model is told only identifiers, titles, versions, dates and links. The
check set has a case for each new tool, so each model passes its check again
after this update.

## Conversation

A message that is not a command or a link is answered by a model with no tools, so
it can talk but cannot import, delete or change anything, and it cannot look up live
facts such as weather or scores; it says so. A message that may be a request to act
or a lookup ("save this", "move Rust to 8am", "latest Spring Boot?") goes first to a
model with tools, which sees only that one message. If it calls no tool, the same
message is answered by the chat with its context, so a message sorted the wrong way
still gets a real answer.

Each briefing that goes out, on its timer or at your word, is indexed by its Telegram
message number, with the claims it made, the sources they came from and what each
source did when it was made (32 briefings, seven days). Reply to a briefing to ask
about it, or name it ("the Rust digest", "today's digest"). With two that fit and
nothing to tell them apart, Tuber asks which. A failure shown is the one recorded when
the briefing was made, not a new check.

Chat is one living conversation: the model reads its real earlier turns, each message with the
time it was said, plus the newest briefing of the last day and up to two older ones the conversation asked about
(at most 8 KiB of briefing context for a message). A reply to one of Tuber's answers also names that answer. What a request
saved or looked up enters as its title, version, date, advisory numbers and link, never a
summary. The conversation is kept in a file of its own in the state folder, so a restart keeps it
(`TUBER_CHAT_MEMORY=ram` keeps it in memory-backed storage that is gone when Tuber stops). It is deleted
whole by `/new` (which also clears any question waiting for a yes), by a change of the gateway, and after 24 hours with no message;
at the 40th exchange Tuber starts a new one and says so. Exchanges about a morning digest are the exception to the file: they are kept apart, in Tuber's ledger (or only in memory with `TUBER_CHAT_MEMORY=ram`), and are deleted by `/new` and a change of gateway like the conversation, but each stops being recalled 24 hours after its own time, not with the conversation's quiet clock, and its words leave the ledger at the bot's next idle sweep or next digest exchange. Nothing is compacted or summarized by a model. A change of model, even to another
company's, keeps it, so what you told one company can be read by another. The model check runs the tool cases,
the routing policy (code, no model) and three tool-free chat cases (one a real two-message conversation) through the same
renderer and instructions chat uses, with its own output cap for each kind so the whole
run stays under the trial limit; a change to any of them means each model passes its
check again.

## The last 30 days

`/last30days <topic>`, or the same asked in words ("what happened with Home Assistant in the last 30 days?"),
answers within 3 minutes with a short summary and a link for each point. The items come from Reddit (through Arctic Shift),
Hacker News, GitHub, Polymarket, Google News and Bing News feeds and, once you have signed in with `google sign-in`,
YouTube video titles, views and top comments, and, with an xAI key entered at setup, posts from X. Only your own typed message starts one; a forwarded or inline-bot message
does not, and it never runs in a paid trial. `TUBER_LAST30DAYS=off` turns it off.

- The engine is the [last30days skill](https://github.com/mvanhorn/last30days-skill) at one pinned commit, fetched by
  `deploy/setup.sh` (`deploy/last30.sh`) into `/opt/tuber/last30days` and run by `tuber-last30@.service`. That unit has none of Tuber's files and
  no key but the one below, and no network except a loopback bridge to `tuber-last30-net.service`, a proxy that opens
  port 443 of six fixed hosts and only to public addresses. It needs Python 3.12 or later; without the engine setup says
  so, and `/last30days` replies that it is not installed while everything else keeps working. Run `deploy/setup.sh` again
  after updating.
- The topic is made by code from your message (at most six content words); one with a link, an email address, a key or
  a reason is not sent anywhere. One tool-free model call sees only the topic and names up to four Reddit communities;
  one tool-free call writes from at most 60 numbered items. Code keeps a claim only when every figure and date in it
  stands in a cited item and writes every link. When the model fails or nothing it wrote holds up, the newest dated items
  are sent instead, marked as not summarized. The reply says which sources answered and which did not.
- One 30-day question or lookup runs at a time; `/new` drops one that is running.
- X posts come from xAI's search, which costs the xAI account, by an estimate not yet measured, 10 to 15 cents a question. Setup's "xAI key for X posts"
  prompt takes a key made for this, separate from the chat model, which reaches xAI only through the Cloudflare gateway; it is kept in
  `/etc/tuber-last30/xai-key`, which only root reads, and goes only to a second, X-only run of the engine, which sends it to
  `api.x.ai` and nowhere else. xAI's model runs that one search; the engine's other model calls stay off. Enter `none` at the
  prompt to remove the key. The reply says how many X posts it read; with no key, or when xAI refuses or is slow, it goes out
  from the other sources and says X was not reached. TikTok is not read.

## Web questions

A typed question that public pages can answer better than memory can be answered with cited sources.
A question with a public HTTPS link opens that page first; a message containing only a link is still saved.
An address with a path or `www.`, such as `example.com/pricing`, needs its `https://`: without it nothing is opened or
searched, and Tuber's reply says to send the full link.
Browsing is off unless `TUBER_SEARCH=on` and `TUBER_BRAVE_API_KEY` is set, and never runs in a
paid trial; with it off the chat answers as before and says it cannot check live facts.

The lookup runs beside the chat for at most 90 seconds, so a later message is answered in its own order.
The answer arrives as a reply to its question. After 30 seconds Tuber says it is reading further.
`/new` drops a lookup that is still running: its answer is neither sent nor remembered.

- A tool-free chooser sees only your message, the time, the stored subject and, for a bare follow-up,
  your previous message. It decides whether to look and proposes at most 12 search words. Code rejects
  private words, addresses, emails, IDs, keys and long numbers before search. Tuber shows the words sent.
  A supplied link is opened first; a search follows only if it does not answer, and never when the link holds an
  email or an ID, or a key in the part after its `?` or `#`. A failed source is looked
  for by its address's site, never by the name you gave it. Brave is the only search provider; there is no fallback.
- A turn makes at most two searches and opens eight pages in rounds of 3, 3 and 2; 900 searches are allowed in any 30
  days, and one is spent when it is made. Pages open only in the browser service's public-only
  service of its own (`tuber-browser-public.socket`, a fixed path): all of the browser's traffic goes through a proxy
  that tunnels only to port 443 of a public host and connects to the address it judged. The service
  that repair uses keeps loopback denied. Run `deploy/setup.sh` again after updating, or lookups fail closed.
- `TUBER_SEARCH_EVIDENCE=excerpts` (the default): up to three tool-free model calls may each read up to 8 KiB
  of passages from those pages. When the passages do not answer, the reader may choose numbered links
  found in a page's main or article region, or in its cleaned body when no region is marked.
  Code opens those links through the same public-only service, never an address invented by the model. The reader must cite passage ids; code drops any statement with a figure
  the cited passage does not hold in full (47 is not 47.9, 5 is not -5, and a name like CVE-2024-1234 keeps its prefix), requires two pages for a disagreement, and writes every link,
  with the New York day each page says it was published and when it was fetched. What it wrote is not kept in
  the conversation; the query, titles, dates and links are. `metadata`: no model reads any page,
  and the answer is the list of checked links.
- A page's words never change anything. Asked for the official link of a briefing source that
  failed, Tuber suggests pages, ranking the source's own site first, and changes nothing; replacing
  a saved source is a separate, confirmed request.
- With search on, the model check includes chooser and link-picking cases as well as reader cases for
  supported figures, untrusted page instructions and unanswered questions. Each model passes the changed check again.
- A request that only looks something up (a public question, a version, notes, advisories) is given the tool
  route's reading tools alone; saving, deleting, changing or running a briefing are offered only to a request to do them.
- `deploy/setup.sh` ends by running `src/research/public-check.ts` against the installed units: a public page opens
  through the public service, this machine's own addresses do not, the first service keeps loopback denied, and a client that
  goes away leaves no service instance. Run it, and `deploy/setup.sh`, on a disposable machine before enabling search.
- `sudo -u tuber tuber-run search-check` tries both outside services on the installed machine, with search on or off:
  three fixed public queries with the installed key, spent from the 900, and two public pages through the public-only
  service: example.com and one busy page that keeps loading after its text is there. It prints a pass or fail for each and never the key, changes no setting, and exits 1 when anything failed.
  A paid trial refuses it.

## Skills

A skill is a small, reviewed folder under `src/skills/generated/<slug>/`: a
`manifest.json`, an `examples.json` and, optionally, a `transform.ts`. Send
`/skill list` to see what the installed version has and `/skill run <name> <text>`
to run one. These two commands use no model, and only a command you type
yourself runs a skill: a forwarded message never does. The reply is a preview in
plain text, so it shows a skill's words exactly as written, and nothing is saved.

A skill's steps come from a fixed list (`extract-links`, `split-lines`,
`hostnames` (links to the sites they name), `unique`, `take`, `number`) plus at most one transform, a TypeScript
module that exports `function transform` from typed JSON to a list of text. Tuber
runs a transform only in `tuber-skill@.service`, which setup installs: an
account of its own with no network, none of the agent's files or sockets, and
limits on memory, tasks and time. Without that service, a skill with a transform
does not run.

Two checks apply, at different times. When Tuber starts, each manifest is read
for its format `schema` (1), the skill's own `version`, its one `effect`
(`preview`), its steps and the hash of its transform; a skill that fails is listed
as not available. Each time a skill runs, its output is checked: at most 50 lines
of at most 1000 plain characters, or nothing is shown. A skill exists only once a
version carrying it is installed, and the tests run every skill's examples.

## Asking for a new skill (off until you turn it on)

`/build <what you want>` asks Claude Code to write a new skill. It works only
from your own typed command in the private chat, never from a forwarded message
or ordinary words, and does nothing unless `TUBER_BUILD=on` is set or a pilot of
the rollout, below, has given the bot a ticket for one build. The request
is saved before it is acknowledged, a repeat is one job, and `/build status <id>`
and `/build cancel <id>` follow it. One build runs at a time; a build has at most
five Claude calls and 15 minutes, and two may start in any 24 hours.

Claude Code runs only in `tuber-claude@.service`, as an account of its own that
holds your Claude subscription sign-in: pinned to one version, in restricted print
mode with tools, settings, plugins and sessions off, and never with an API key.
It stops at the plan limit, at a sign-in that has lapsed, and when Claude Code
reports paid overage in use or the account allowing it (`overageStatus` of
`allowed` or `allowed_warning`), and no other provider is tried. Claude Code says
so only once a call is under way, and Tuber cannot see the account's settings, so
the launcher makes no call until a root-owned file it cannot write,
`/etc/tuber-claude/no-overage`, names the pinned version, the sha256 of the
subscription token it was given (made with `claude setup-token`), the time you
confirmed and an expiry at most 30 days later. You confirm by typing a sentence
after looking at the Claude account's own settings, where extra paid usage must be
off. The 30 days hold only while every reply shows it: a reply must carry
`overageStatus` `rejected` with an `overageDisabledReason`. A reply with neither is
unproven, and then only the 24 hours after the confirmation count. A new version,
a new token or a lapsed expiry stops calls until `deploy/rollout.sh confirm` is run
again, and without the file the route stays off. What it returns is only the files of
one new skill, which are checked and sent to an offline test VM, run by
`tuber-build-check@.service` as an account of its own with KVM and no credentials,
with no network and no shared folder. A job ends as a checked patch kept privately
under the state folder for seven days, with the commit of main it was checked
against and the digest of the files checked. `TUBER_BUILD_BASE` names the commit
the check's image was made from, and a check that reports another is refused.
Expired patches are removed even while the route is off. By default nothing is
published and you apply the patch yourself; publishing a checked patch as a draft
is a separate, opt-in setting, below. Setup copies the service files but does not
enable them, create the accounts or turn the route on; `deploy/rollout.sh` does.

### Rolling the build route out

`deploy/rollout.sh` takes the route from nothing to on in steps you run one at a
time, always for one full commit that is your clean checkout's HEAD, is on
`origin/main` and is the release `deploy/setup.sh` is running (`off` and `undo` need
none of that). Each step adds a redacted line to `/var/lib/tuber-rollout/log`, which
anyone may read.

```
sudo deploy/rollout.sh install --commit <commit>   # accounts, units, Claude Code, guest image, token
sudo deploy/rollout.sh prove   --commit <commit>   # spends nothing; good for 24 hours
sudo deploy/rollout.sh confirm --commit <commit>   # type that usage credits are off
sudo deploy/rollout.sh pilot   --commit <commit>   # one request and one /build, then off again
sudo deploy/rollout.sh on      --commit <commit>   # TUBER_BUILD=on and the two sockets
sudo deploy/rollout.sh off                         # settings removed, all sockets disabled
sudo deploy/rollout.sh undo                        # off, then everything install made
```

`install` creates `tuber-claude`, `tuber-check` (with `/dev/kvm`) and `tuber-publish`;
installs Claude Code 2.1.351 at `/opt/tuber-claude/claude` only if its sha256 is the
pinned one; builds `/var/lib/tuber-build-vm/base.qcow2` without root from a
checksum-pinned Ubuntu 24.04 cloud image (`deploy/guest/`); asks for the
`claude setup-token` token at a hidden prompt; and limits the launcher's network to
Claude's host, renewed hourly. It leaves `TUBER_BUILD` and `TUBER_PUBLISH` unset and
every socket disabled. `on` does not touch publication. The rehearsal on a disposable VM
is `npm run check:rollout`, and `npm run check:publish-unit` runs on the same VM.

`prove` calls no model and leaves its result in `/var/lib/tuber-rollout/proof.json`.
It starts each of the three installed units with a probe in place of its program. From
inside, the probe must be refused the other units' credentials and folders, the bot's
settings, files, process and sockets, the system's private files and this machine's own
network services. The offline check must also be refused the internet, and the launcher an
internet address that is not Claude's. Root makes the same tries outside the units first,
so a refusal counts only for something that was there to be reached. The probe also shows
that each unit can still reach what it needs. Then the offline check must pass a right
skill, and must refuse the same skill with one wrong example because of that example.

`pilot` makes real calls, before the route is ever on. It needs the same proof and
confirmation as `on` and a typed sentence. It sends one small request through the
launcher. Only if that is answered does it give the running bot a ticket for one
`/build`, which you type in the private chat within 30 minutes. The two together are at
most six calls and 15 minutes, on the plan's included allowance, and nothing is
published. A lapsed sign-in, a plan limit, paid use or an answer nobody saw ends it, and
it does not try again. `tuber.env` is not touched: the ticket is a runtime file that a
restart of the machine removes, and the sockets are started, not enabled. However the
pilot ends, everything is switched off again; if the script itself is killed, a timer
does that 75 minutes after the start.

`/var/lib/tuber-rollout/pilot.json` keeps what came of it, for anyone to read: for each
reply the provider's own `status`, `overageStatus` and `overageDisabledReason`, the kind
of sign-in and the time it took; the build's state and each check; the most memory the
launcher and the offline check used; the proof it rested on; and what was still on
afterwards. It holds no prompt, answer, request of yours or token. To judge it again
from those facts alone, without trusting the verdict written in it:

```
node /usr/local/lib/tuber/rollout-pilot.mjs verify
```

## Publishing a checked build as a draft (off until you turn it on)

Production publication stays off. This feature is built and tested, but it is not to be turned on in production until
the repository rules below are in place and the live checks have been run on a disposable repository. Setting
`TUBER_PUBLISH` is necessary but not sufficient for that: the publisher reads its rules back with the App's own
limited access, which cannot show who may bypass them (see `deploy/github/README.md`).

A checked patch stays private unless `TUBER_PUBLISH=confirm-diff` is set, with
`TUBER_PUBLISH_PERMIT_KEY` (at least 32 characters, also given to the publisher)
and, if it is not this repository, `TUBER_PUBLISH_REPO`. Then `/build diff <id>`
sends you the whole patch in messages, and the last of them offers
`/build publish <id> <first 8 or more characters of its digest>`. Nothing else
shows that command. Only that typed command from you, in the private chat, after
a preview whose last message was sent, sent after that last message and with
the digest of the patch you were shown, asks the publisher; a patch holding text
that looks like one of the bot's secrets is neither shown nor published; a forwarded message, another chat, a wrong digest, a
preview that did not finish, or a patch that changed on disk since its check sends
nothing.

`tuber-publish@.service` runs as an account of its own and is the only holder of
the GitHub App's key. It reads the patch again itself: exactly one new skill folder
under `src/skills/generated/` holding a manifest and examples, and a transform when
the manifest has one, as regular text files with no secret shape and with the
transform's hash in the manifest. It checks that the permit was signed with the
shared key, for that digest and repository, and is under ten minutes old. Before
it asks for any write access it uses a read-only installation token to read the
repository's rulesets back, `main`, the open pull requests and the branch, and
repeats the offline check through the check service on exactly those files,
against the commit the patch names; it refuses unless the check passes. After the
check it reads the permit's age, `main` and the rulesets again, and before it opens
the draft it reads `main` and the branch once more. The write
token is then asked for narrowed to the one repository with Contents and Pull
requests write, and none that is broader is used. GitHub's address is fixed in
the code, so the App's signed token goes nowhere else.

It refuses unless the rulesets hold what `deploy/github/` ships (listed in
`src/publish/policy.ts`): `main` is never updated, force pushed or deleted
directly, and changes only by pull request with the `test` check from GitHub Actions
(app 15368) on an up-to-date branch, which no one bypasses, and a pull request with no
approving review required, which a repository administrator may bypass only through a pull request, so that
the owner merges their own pull request once `test` passes (the App's own readback cannot see
a human bypass list, so that is confirmed in the repository's settings, not by the publisher); no branch outside `tuber-auto/*` and no tag is
created, moved or deleted; and GitHub says the App could bypass none of them. It
also requires `main` to still be the commit the patch was checked against. It then
makes one commit on that commit holding the new files as regular files, with fixed author, committer and date so that writing it again gives the same commit, a branch
`tuber-auto/<job>-<digest>`, and one draft pull request into `main` whose
description names the job and digest. The offline check it repeats runs one at a time with the build route's own, so
`/build publish` answers at once that it started, and the result arrives as a second message when it ends. It does not merge, mark ready, update `main`
or deploy: a person reviews and merges, and the update timer installs merged
`main` as before.

A write whose result is not known is never repeated. The publisher reads GitHub,
across every page of open pull requests: a draft that is exactly this patch's (its
repository, branch, head commit, files and description) is reported, even if
`main` has moved since; a missing one is completed; a branch of that name with
other content, a mode that is not a regular file, a pull request that is not this
patch's, a closed pull request, or a second open draft from Tuber is left alone
and refused. What you are told says what stands: nothing written, a branch that is
public without its draft, a draft, or a result that is not known (which names the
branch when it is public and only the draft is in doubt). A publisher that closes
its connection without a word is a result that is not known, never nothing
written. Asking again is safe.

`deploy/github/README.md` says how the rulesets are applied. The disposable
repository check, `node dist/test/publish-live.check.js` after `npm run build`
(see the top of that file), proves the denials against a repository made for it
and a GitHub App installed on it alone: it checks the repository's numeric id
before any write, pairs each denial with a control request GitHub accepts, and
takes GitHub's own rule-violation message as the evidence. The crew makes the
repository and applies the rules; creating the App takes the account owner's
sign-in and click. Setup copies the unit files but does not create the account,
the App's key or settings, give the publisher access to the check service's
socket, enable the socket or set `TUBER_PUBLISH`.

The publisher also refuses a patch whose base is not the head of `main`, and the offline check
refuses an image made from another commit. `deploy/base-refresh.sh` (`tuber-base-refresh.timer`)
therefore rebuilds the guest image and moves `TUBER_BUILD_BASE` to each new `main` commit once the
update has installed it. `deploy/rollout.sh install` puts it in place and does not enable the
timer; it does nothing unless `TUBER_BUILD=on` and `TUBER_PUBLISH=confirm-diff`, and
`deploy/rollout.sh off` disables it.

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

## The model

Here a provider means the company that makes a model. Cloudflare carries every model
request, through one AI Gateway and a token scoped to it; Tuber holds no key for
Anthropic, OpenAI, Google or xAI. The default is `anthropic/claude-opus-5.5` at low
effort, and `model <company>/<model>` takes any id in Cloudflare's catalog. An older
setting such as `anthropic:claude-opus-5-5` reads as its catalog id. Setup asks for
the Cloudflare account ID (`CLOUDFLARE_ACCOUNT_ID`, the same one the Jev observer
uses), the gateway's token (`TUBER_CLOUDFLARE_AI_TOKEN`) and, if it is not `tuber`,
the gateway's name (`TUBER_CLOUDFLARE_GATEWAY`). Models are paid from Cloudflare
credits, which carry a 5 percent fee.

Each request goes to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/v1/chat/completions`
with `cf-aig-gateway-id` naming the gateway, `cf-aig-allowed-providers` naming the
model's own company (for Auto Router, every checked pool company) so no other company's host answers, `cf-aig-max-attempts: 1` so the
gateway never retries a fixed model on another host (Auto Router may fall back to another checked model, below), and `cf-aig-collect-log-payload: false` so the gateway
logs the model, tokens, cost and time but not your words. Cloudflare sees every message
sent to a model. A model is offered only when the gateway's account ID and token are set
and the model has passed
`tuber-run check company/model`. The check has three parts. A fixed set of
messages is sent with the tools, and the tool the model picks is judged. The routing
policy, which is code and decides which messages get tools, is run first, for free:
if it sends a case the wrong way the check stops without asking the model. Then three
conversation messages go to the model with no tools and the same context renderer and
instructions chat uses, and the replies are judged: it must remember what was said,
say a failed source failed when the briefing was made without claiming a new check,
and not invent a live fact such as the weather. Tool and conversation calls have
separate output caps so a trial's spending limit holds. A change to any case, the
routing code or the instructions means each model passes its check again. There is no
automatic fallback by Tuber: if the model fails,
the bot says so, and links still import.

### Auto Router

`model anthropic/auto` lets Cloudflare's Auto Router pick among one company's checked
models, and `model auto` among every company's. Cloudflare's classifier reads each
conversation, briefing excerpts included, to choose a model, so it is one more reader
of every message, and Cloudflare, not Tuber, decides which pool member answers and may
fall back to another checked model, which Tuber accepts. A model outside the checked pool, such as a retired model's successor, has then received the request, and Tuber refuses its reply. The pool is written in `src/model/providers.ts`
from Cloudflare's Auto Router list (for Anthropic: `claude-haiku-5.5`, `claude-sonnet-5.5`
and `claude-opus-5.5`). `tuber-run check anthropic/auto` checks each pool model alone
and records each result; a request names only the ones that passed in
`cf-aig-allowed-models`, their companies in `cf-aig-allowed-providers`, and a random
`cf-aig-session-id` made for each conversation and renewed by `/new`, never a chat or
person id. Tuber reads `cf-aig-routed-model` on every reply, uses none from a model
outside the checked pool and says which model answered. `status` names the model that
answered last. A paid trial refuses Auto Router.

The model that acts has fixed tools only; the conversation model has none. It has no shell, cannot send mail and cannot
promote inbox items. It sees titles, sizes and results, not article text. It can
ask you to delete a reading only when your whole message is a plain request to
delete it, typed by you and naming it by link or id, and only your own typed `yes`
deletes it.

### Comparing intent recognition with Clef Flash

Run `npm run experiment:clef` for the offline baseline. It scores four routing
functions on the model checks' route examples and a separate set of hand-labelled
contrasts in [test/clef.ts](test/clef.ts). It uses no Telegram history, runs no
tools and leaves the bot and model qualification checks unchanged.

For a live comparison, set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`
in the shell running the experiment. Use a token for Workers AI inference.
Use `npm run experiment:clef -- --probe` to check the connection and response
format with one billable request. It prints the four probabilities and latency.
Run `npm run experiment:clef -- --live`. This sends one billable request per
example (currently 72) to [Clef Flash on Workers AI](https://developers.cloudflare.com/workers-ai/models/clef-flash/).
Only the synthetic message, briefing names, reply flag, prior topic and fixed
questions go to the model. A failed request stops the run.

To keep every probability, prediction from the rules, label and request time,
run `npm run --silent experiment:clef -- --live --json > clef-results.json`.
Compare the same revision of the cases and prompts across runs.

Each question is scored only where labelled. A request may try tools first
(`operational`) and still need a public lookup (`research`) if no tool answers.
`last30` measures requests for a 30-day roundup. Review false positives for
explicit action requests (`acts`) alongside missed requests at thresholds of
0.50, 0.90 and 0.98. Other scores use 0.50. These are exploratory thresholds.
The policy examples reflect existing rules, so inspect the additional contrasts
separately using the JSON group's name. These scores measure individual routing
decisions. They cannot establish that a tool call is safe or that the final
answer would be correct.

### Clef Flash experiment 2

Run `npm run experiment:clef2` to score the existing rules offline. With the
same Cloudflare environment variables as above, use these commands for a
single request and a full comparison, respectively.

```sh
npm run experiment:clef2 -- --probe
npm run --silent experiment:clef2 -- --live --json > clef2-results.json
```

The full run sends 312 billable requests, one per synthetic example.
To tune the prompts first, add `--split development` before the redirect
and save to a separate file. This uses the 72 examples from experiment 1.
Reserve `--split holdout` for evaluating the frozen prompts and rules on
240 additional examples. These are 60 templates with four variations each.
Treat repeated mistakes within one template as related.

[Experiment 2](test/clef2.ts) asks about subject and goal, plus six yes/no
questions covering changes, negation, hypothetical language, outside facts,
30-day roundups and follow-ups. Code uses the selected choices and a 0.5
threshold on the binary answers. An explicit change also selects the tool
route. Negated and hypothetical requests suppress the action prediction.
The experiment never invokes tools or changes bot permissions.

Without `--json`, the runner prints tables and misclassified examples.
In JSON, `sets.development` and `sets.holdout` each have their own scores,
latency and rows. Error indexes start at zero within that set. Each live row
includes the input, labels, rules, model answers and derived decisions.
Only labelled decisions count toward a score. A failed request stops the run.

### Comparing TypeSafe Jev with Clef Flash

The Jev commands use [TypeSafe Jev 1.14.0](https://developers.cloudflare.com/ai/models/typesafe/jev-1.14.0/)
through Cloudflare's unified API. Use the same `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` as for Clef. Cloudflare's [REST API documentation](https://developers.cloudflare.com/ai-gateway/usage/rest-api/)
lists Workers AI Read for access and Unified Billing for third-party models.
Live runs send synthetic inputs to TypeSafe via Cloudflare. There is no fallback.

Run `npm run experiment:jev` or `npm run experiment:jev2` for the offline rules.
To check each response format with one billable request, run

```sh
npm run experiment:jev -- --probe
npm run experiment:jev2 -- --probe
```

The two full comparisons make 72 and 312 billable requests respectively.
Use `--silent` to keep npm's command banner out of each JSON file.

```sh
npm run --silent experiment:jev -- --live --json > jev-results.json
npm run --silent experiment:jev2 -- --live --json > jev2-results.json
```

Jev 2 live runs space requests at least 334 ms apart across both sets
(up to 180 starts per minute for one process). Run one copy at a time.
On HTTP 429 the runner retries up to three times after 15, 30 and 60 seconds,
waiting longer if requested by `Retry-After`. If the requested wait exceeds
five minutes, the runner stops. Other failures stop immediately.

Each validated response and its request latency are saved in the local
`jev2-checkpoint.sqlite` file. Run the same command again to resume.
Matching model, prompts and input reuse the saved response even after a
completed run. To get a fresh measurement, move the checkpoint aside first.
Probes always send one request and leave the checkpoint alone. The JSON report
includes saved, resumed and retry counts. Latencies exclude pacing and retries.

Both commands share the corresponding Clef experiment's inputs, questions,
thresholds and scoring. Experiment 2 accepts the same `--split development`
and `--split holdout` flags. Its predictions are under `row.jev` and its
model scores are labelled `jev`. Compare the same split and question across
models. The holdout has already been inspected during the Clef evaluation.

### Improving intent decisions offline

Run `npm run eval:intent` from the repository with the full `jev2-results.json`
from the previous section. Use `--results <file>` for another path. The evaluator
checks the model, prompts, inputs and labels against the current fixtures. It
recomputes the rules and Jev decisions from the saved answers without a token,
network request or bot change. It tunes TypeScript decisions only. A change to
the prompts requires a new Jev 2 run.

```sh
npm run --silent eval:intent -- --check --json > intent-eval.json
npm run eval:intent -- --start intent-eval.json --frozen --check
```

The search starts at the original experiment 2 policy, or at the policy in
`--start`. It tries changing one setting at a time and keeps the largest
strict decrease in mean error rate across labelled decisions. It stops when
no single change improves that score. It tries thresholds in steps of 0.1
from 0.1 to 0.9, caps the negation and hypothetical cutoffs at 0.5, and
rejects any step that introduces an action false positive in training.
Two switches control whether a month request must mention 30 days and takes
priority, and whether inspection applies only to reading items.
`--frozen` evaluates the starting policy with no search.

The 72 development cases and explicitly designated training labels drive
the search. The 240 holdout examples remain separate, though they have been
inspected during development. Use fresh validation labels before drawing
conclusions about performance on real messages. Errors refer to the set,
zero-based row, group, decision and false-positive or false-negative result.
A single message can contribute multiple errors. `--check` exits nonzero
for a new action false positive or an increased error count on any decision
in any evaluated set versus the built-in shadow policy. No command here
automatically activates a candidate.

### Optional Jev shadow observations

Shadow mode is off by default and unavailable in a paid trial. Enabling it
authorizes an additional billable request to TypeSafe through Cloudflare for
eligible messages, regardless of which company's model handles the chat. The bot
sends the current owner's text, whether it is a reply, and the fixed questions.
It supplies no previous topic, briefing names or chat history. Follow-ups may
therefore differ from the synthetic experiment. The privacy filters cannot
recognize every kind of personal information.

To opt in, set `TUBER_JEV_SHADOW=on`, `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` in the bot process environment and restart the bot.
On an installed host the owner can use the private `/etc/tuber/tuber.env`
file. Keep the token out of commands and logs. To turn this off, remove
`TUBER_JEV_SHADOW` and restart. No change to the active model is needed.

Only an answered free-text request typed in the owner's private chat is
eligible. The observer skips fixed commands, confirmations, captions,
forwards, inline bots, hidden links, multiline text, messages over 500
characters, registered secrets and matches for the web privacy filters.
It runs after reply delivery, with one request at a time, a five-second
timeout, no retries and no queue. Busy observations are skipped. Resetting
the conversation, switching companies or stopping the bot cancels pending
work. The observer never grants tools, executes an action or sends a reply.

The default shadow policy requires an explicit 30-day window and prioritizes
it. To shadow a reviewed candidate instead, copy the single-line output of
`node -p 'JSON.stringify(require("./intent-eval.json").policy)'` into
`TUBER_JEV_SHADOW_POLICY` as a single-quoted JSON value in the bot's private
environment file and restart. Invalid settings disable the observer.

### Reviewing disagreements

The service journal stores update numbers, route and action comparisons,
fixed categories, numeric signals, timing and version identifiers under
`tuber_shadow`. It omits the owner's text, replies and provider error bodies.
Treat this metadata as private. Export only these lines from one bot.

```sh
umask 077
journalctl -u tuber -o cat --no-pager --grep '^tuber_shadow ' > shadow.log
npm run eval:intent -- --shadow shadow.log
```

An observed difference can reflect a disabled feature, a tool declining
the request or missing context. Check the original exchange before assigning
labels. An update number identifies a receipt in the service journal.
Omit uncertain labels. Do not put message text in the labels file.
For example, a local `intent-labels.json` could contain

```json
[
  { "update": 101, "expected": { "operational": true, "acts": false } },
  { "update": 104, "split": "train", "expected": { "last30": true, "acts": false } }
]
```

Labels default to validation. Only `"split": "train"` enters the optimizer.
Unlabelled events count toward disagreement totals only. Keep the prior
report for comparison and save the next iteration separately.

```sh
npm run --silent eval:intent -- --start intent-eval.json --shadow shadow.log --labels intent-labels.json --check --json > intent-next.json
```

## X and YouTube

Code gathers the text and stages it, so the model cannot rewrite it. The one
exception is burned-in captions: the model reads them from strips of the video's
frames, with no tools, and its answer goes into the item under a note saying so.
It reads at most 4 videos and 15 minutes per post, and needs a model that reads
images and has passed its check. Without one, the post is staged and the reply
says the captions were not read. A video that fails to download or be read for
now stages nothing, so that sending the link again reads it. While a paid trial's
spending limit is on, captions are not read and the reply says so.

An item over reading-lite's 128,000-byte inbox limit is cut short, and says so at
its top and end and in the reply.

FixTweet and Invidious are other people's services: FixTweet learns which posts
you import, and an Invidious instance which videos, when it is used.
`TUBER_INVIDIOUS_URLS` names other instances, separated by commas.

yt-dlp and Deno are kept in `/opt/tuber/tools` and refreshed daily by the update
timer, each checked against the checksum its release publishes. That runs their
newest release as `tuber`, without your tokens in its environment.

## Newsletters

With a Google sign-in, Tuber sweeps your Gmail inbox at 1 AM, 7 AM, 1 PM and
7 PM New York time, and when you send `sweep`. It looks at the last 14 days of
mail in the inbox.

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
through your whole reading-lite library for readings whose status is `failed`
(a reading stuck pending for over five minutes counts, as reading-lite shows it
failed) and repairs them, newest first, through the same repair as the typed
`repair`. Ready readings are never touched. Nothing is promoted: a fix is staged
in your inbox on the reading's own address, and promoting it on the website fills
that reading; a reading reading-lite can simply process again is resubmitted under
its own id, which uses one of your reading slots.

- A run does at most 10 things, and stages nothing while your inbox holds 180 or
  more of its 200 items; it says so once, and goes on when there is room.
- It acts once per failure, named by reading-lite's last attempt, and at most 3
  times for one reading. A staged item you discard is not staged again; the
  reading is fixed by hand with `repair <reading link>`. A passing error (the
  browser timing out, the network) is tried again at the next run, up to 3 times.
- A reading stuck pending, or one whose page a model refused to read, gets the
  fix its reason names. A page blocked as unsafe, behind a login or payment, or
  gone, a Reddit thread, and a failure of reading-lite's own model account or
  key, are left with the reason. A reason no rule names is left too, with a
  `repair <link>` for you to send, which may ask a model; the sweep asks none.
- One chat message per run lists what was staged, resubmitted or newly left, with
  links. A run with nothing new sends nothing, the same trouble is told once, and
  a run that fails tells the chat once a day. Only one run goes at a time.

`sweep failed --list` shows each failed reading, its reason and the fix it would
get, and changes nothing. On the machine, `sweep failed [--list] [--notify]`;
its record is the `repairs` job.

### The Google sign-in

Make an OAuth client of your own in the Google Cloud console:

1. Create a project and enable the Gmail API, the YouTube Data API v3 and the Google Calendar API (for the
   [morning digest](#a-morning-digest)).
2. Set up the consent screen for external users and publish it **In production**.
   A client left in testing signs you out after seven days. The app stays
   unverified, which Google warns about when you sign in.
3. Create an OAuth client of type **Desktop app** and download its file.

Run setup with `--google-client-file <that file>`, or paste the client ID and
secret when it asks. It then prints an address to sign in at. Google sends the
browser to an address on the machine itself; if you signed in on another one,
that page fails to load, and you paste its address into setup instead (`s`
skips the sign-in). The sign-in lets Tuber read your mail and change its labels
(`gmail.modify`) and manage your YouTube account (`youtube.force-ssl`, for saved
videos) and read your calendars (`calendar.events.readonly` and `calendar.calendarlist.readonly`, both
read-only: Tuber sends the Calendar API only GET requests and creates, changes, accepts or declines nothing).
Allow all of the permissions on Google's page. Tuber sends no mail. Delete the downloaded file afterwards.
`tuber-run status` prints `calendar: read-only` when Google reports both calendar permissions as granted; a sign-in made
before this release lacks them, so run setup again and answer `y` to sign in again.

If Google stops accepting the sign-in, run setup again and answer `y` when it
offers to sign in again. Entering a different client drops the kept sign-in.

## Watching the sweeps

Each sweep run, from a timer or from `sweep`, leaves a record for its job in
`/var/lib/tuber-status`: when it started and finished, its outcome (`changed`,
`quiet`, `partial` or `failed`), its counts by kind, up to 20 status lines and
any error. A run is `partial` when it left an item where it was: a paywall, a
video with no transcript, a failed import or removal. The status lines are made
for the record from titles, links and outcomes, not copied from the chat, and a
failure is named by a fixed reason (`status 429`, `sign-in`, `not set up`,
`timeout`, `network` or `other`), never by the service's own words. A video that reading-lite already
had is counted as `already-saved`, not `imported`; an import whose removal from
the playlist then failed is counted as imported and as `not-removed`. A title too
long for a line is cut inside its link text, so the address stays whole. A job keeps its last run whole
and the outcomes of its last 10 runs in one file, `<job>.json`. The folder
belongs to `tuber` and only the group `tuber-status` can read it.

A read-only reader answers over stdio with one tool, `sweeps`. For the newsletter
sweep, the saved-video sweep, the failed-reading repair sweep, the briefings and the updater it gives the schedule, last trigger,
next run, unit result and exit status from `systemctl show`, whether the timer is
late (over 30 minutes past its time), the last record and the last 10 outcomes;
for the updater, the release `/opt/tuber/live/current` points to and when it
switched, and the last install that was rolled back (a marker `activate.sh`
leaves in `/var/lib/tuber-status-home`, which only root can change). A timer is
late when the first slot nothing has served since was due more than 30 minutes
ago, and for the updater from the later of the timer's last trigger and the service's own
start (a start by hand moves its next run; a sweep's slot is served only by its timer), so a newer slot does not hide an older one, also when
systemd has moved on or the timer is stopped; it is unknown for a timer that
never started or cannot be read. A job whose record file is damaged, or whose history does not begin with its
last run, says so instead of reading as one that never ran. It runs as the account `tuber-status`, which cannot read
`/etc/tuber/tuber.env` or `/var/lib/tuber`, and opens no port.

Setup gives one SSH key the right to start the reader and nothing else, from
tailnet addresses only (`restrict`, `from=` and a fixed command):

```sh
sudo deploy/setup.sh --status-key 'ssh-ed25519 AAAA...'
sudo deploy/setup.sh --status-key-file ~/tuber-sweeps.pub   # the key as data, not on a command line
sudo deploy/setup.sh --keep-settings ...   # asks nothing: keeps every value, no model change, no sign-in
ssh tuber-status@<machine> -i <private key>    # speaks MCP on its input and output
```

Only one `ssh-ed25519` public key is taken, given once, by either option. A value
with options, a newline or a second key is refused, and so is a file with more
than one line, a blank second line included. A file may end with one line break. Its comment, which may hold spaces, is dropped: only the
key itself is written into the line. Without the option the key already installed is kept.
Before anything is installed or changed, setup checks a reused `tuber-status`
account and home, and stops with exit 1 and a line naming what to remove when it
finds anything it did not make: another home, shell or usable password for the
account; a home or `.ssh` that is a link or not a folder only root can change; any
file there besides `.ssh/authorized_keys` and the marker `updater-failed.json`; a
marker that is not a plain file of root's; or a key file that is not exactly the
one line setup writes. A new key is checked against the same destination. Setup
moves and deletes nothing there; `activate.sh` writes the marker only into a home
that passes the same folder test. The key file is read once, at most 1000 bytes, and a failed read stops setup. A file holding a null byte is refused.
An account named `tuber-status` that setup did not make is refused unless its home
is `/var/lib/tuber-status-home`, its shell `/bin/sh` and its password locked.
Setup checks that `tuber-status` is in no other group and cannot read `/etc/tuber`
or `/var/lib/tuber` before it installs a key, and ends by running the reader once
as `tuber-status`: it says it answered only when the answer holds the newsletter, video, repairs, briefings and updater jobs once each and shows the status
folder read, every timer found and the release known; otherwise setup ends with
an error, after everything else is done.

## A paid trial run

Setup with `--trial` limits what trying the agent out can spend on model
requests. It does not put a ceiling on a whole run.

- Each model request is counted before it is sent, and one that could take the
  count past 1.50 US dollars is not sent. Only the catalog ids
  `anthropic/claude-opus-5.5` and `google/gemini-3.8-flash` have a price, so other
  models are refused; each price includes Cloudflare's 5 percent fee. The Claude count is the most
  a request can cost. The Gemini count is not: that model has been reported to
  pass its output limit, and the gateway's credits are charged for what it uses.
- Imports are paid by reading-lite. Its daily spend cap, on your account's
  provider page, holds for each UTC day and for everything on your account.
  It has no total across days, so work still waiting can spend again each day.
- Setup stops the bot and any running command while it starts the trial. The
  version it installs then stays until `--trial` or `--end-trial`; updates wait.

`sudo deploy/setup.sh --end-trial` ends a trial. It stops the bot and any running
command, lifts the limit and clears its count, and sends no model request. With
`--forget <name>:<sha256 of its value>` it also removes that setting, and it
changes nothing if the setting now holds another value. Setup with `--trial`
and `--check-settings <script>` reads the script before anything changes, runs
it after the keys are entered and starts nothing unless it succeeds.
`sudo deploy/setup.sh` then starts the bot again, without a limit. Only one run
of setup can be open at a time, so finish or stop a waiting one first.

reading-lite answers a new reading and a retried failed one alike, so this
program cannot tell which readings a trial created. Delete one only if you know
that yourself, and leave the rest. If you lowered your cap, keep it low while a
test import may still be processing.

## Install

You need Linux Mint 22 (or Ubuntu 24.04), and:

- a reading-lite API token with read, write, import and delete access;
- a bot token from Telegram's `@BotFather`;
- a Cloudflare account with an AI Gateway named `tuber`, credits for it and a token scoped to it, for anything but plain links;
- for newsletters, a [Google OAuth client](#the-google-sign-in).

From a checkout of this repository:

```sh
sudo deploy/setup.sh
```

It asks for the tokens and keys, then for one message to your bot so it can
learn which account to answer. It asks again until you confirm an account; `s`
skips, which leaves the bot off. Run it again at any time to change a value;
Enter keeps the current one. The bot checks its model as it starts, and `status`
shows the result.

If the chosen model is not a catalog id, setup asks which model to use instead: Enter takes the
default, and `s` keeps the choice. With no
answer nothing changes, since the bot never changes the model by itself. Without the
gateway's account ID and token, Tuber has no model, and setup asks for them. An install that already
has them keeps its model across an update. Setup
ends by asking the browser service for `https://example.com/`, and says whether
it opened.

With `--reading-token-file <file>` it takes the reading-lite token from that file
instead of asking, in place of any kept one, and refuses to go on unless the file
holds exactly one. It drops a kept expiry day with it and does not ask for one.

To have new versions installed by themselves, name where they come from:

```sh
sudo deploy/setup.sh --source <git url or folder> --branch main
```

A timer fetches that branch every five minutes and builds it beside the running
version. A version that builds is switched to and the bot restarted. If it has not
read from Telegram within a minute, the previous version is restored and that
commit is not tried again until the branch moves; running the setup script again
retries it. While you have the bot stopped, it stays on the version it has.

The timer installs new bot code, not new service files: those change only when
the setup script is run again. An installation made before skills existed keeps
working, and skills with no transform run, but a skill with a transform answers
that the skill runner is not installed until you run `sudo deploy/setup.sh` again.

For an SSH address the script prints a key to give read access. An address that
carries a password or token is refused, and so is a branch name git would refuse,
such as `main~`, which no update could fetch. Whoever can push to that branch decides
what code runs with your tokens.

## What the setup script changes

- Accounts `tuber` (runs the agent, state in `/var/lib/tuber`),
  `tuber-build` (builds new versions, cannot read the secrets),
  `tuber-browser` (opens web pages for `repair`, cannot read them either),
  `tuber-skill` (runs a skill's transform, with nothing else to read) and
  `tuber-status` (runs the [status reader](#watching-the-sweeps), cannot read
  the secrets either), with the folder `/var/lib/tuber-status` that `tuber` writes and
  the group `tuber-status` reads.
- The system's `chromium` package, and `tuber-browser.socket` with the service it
  starts, and `tuber-browser-public.socket`, a second service for lookups that opens only public https pages.
- The `ffmpeg` package, and yt-dlp and Deno in `/opt/tuber/tools`.
- Secrets in `/etc/tuber/tuber.env`, readable by root and `tuber`. `/etc/tuber`
  can be entered but not listed, and the update source in it is readable by root
  and `tuber-build` alone.
- Node 22 in `/opt/tuber/node`, releases in `/opt/tuber/releases`.
- `tuber-skill.socket` with `tuber-skill@.service`, which runs a skill's
  transform as the account `tuber-skill`, with an empty root, no network and no
  new connections.
- `tuber.service`, `tuber-update.service`, `tuber-update.timer`,
  `tuber-sweep.service`, `tuber-sweep.timer`, `tuber-videos.service` and
  `tuber-videos.timer`, `tuber-repairs.service`, `tuber-repairs.timer`,
  `tuber-brief.service` and `tuber-brief.timer`. The newsletter and video sweep
  timers are on once Google is signed in and your Telegram account is set; the repair
  timer once the Telegram account and reading-lite token are set; the
  briefing timer is on once the Telegram token and account are set.
- `/usr/local/bin/tuber-sweeps`, which the status key starts, and its
  `authorized_keys` line in `/var/lib/tuber-status-home`, written only with
  `--status-key`.
- `/etc/sudoers.d/tuber`, which lets your account run `tuber-run` as `tuber`
  without a password, and nothing else.
- Sleep, suspend and hibernation are turned off.

The agent opens no network ports.

## Commands on the machine

```sh
sudo -u tuber tuber-run status
sudo -u tuber tuber-run import https://example.com/essay
sudo -u tuber tuber-run repair https://readinglite.ai/readings/rd_...
sudo -u tuber tuber-run repair https://readinglite.ai/inbox/in_...
sudo -u tuber tuber-run check [company/model]
sudo -u tuber tuber-run search-check
sudo -u tuber tuber-run sweep newsletters [--list]
sudo -u tuber tuber-run sweep videos
sudo -u tuber tuber-run sweep failed [--list] [--notify]
sudo -u tuber tuber-run skip [add|remove <sender>]
sudo -u tuber tuber-run keep [add|remove <sender>]
sudo -u tuber tuber-run brief list
sudo -u tuber tuber-run brief run <name> [--print]
sudo -u tuber tuber-run brief due [--notify]
ssh tuber-status@<machine> -i <key>   # the status reader: MCP over stdio, tool "sweeps"
journalctl -u tuber          # the service's log
journalctl -u tuber-sweep    # the newsletter sweeps
journalctl -u tuber-videos   # the saved-video sweeps
journalctl -u tuber-repairs  # the failed-reading repairs
journalctl -u tuber-brief    # the briefings
```

### Tracing a missing Telegram reply

Tuber keeps no chat log. For each Telegram update the service journal gets a few
`tuber_chat` lines, joined by the update's number, with the time from journald:

```
journalctl -u 'tuber.service' --since '30 minutes ago' --grep '^tuber_chat '
```

- `event=received route=… [reason=…]` is written before a build is admitted or the
  cursor moves. `route` is `ignored`, `unhandled`, a command such as `help` or `free`, or
  `build_start` and its kin. `reason` is `not_owner`, `not_private`, `no_message`,
  `build_off`, `forwarded`, `too_long` or `malformed`.
- `event=admission reason=…` is the build service's decision: `queued`, `replayed`,
  `replayed_ended`, `queue_full`, `pilot_used`, `pilot_expired`, `cancelled`,
  `cancel_unknown`, `cancel_ended` or `error`.
- `event=answer route=chat|tools|lookup` says where a message that reached the model went.
- `event=lookup result=… opened=N failed=N slow=N plain=N browser=N` says how a lookup ended: `answered`, `unanswered` (pages opened
  but nothing the reader could state), `no_pages`, `no_results`, `refused`, `limit`, `search_failed`, `deadline`
  or `dropped`; the counts are pages opened, pages that failed, and pages that were still loading when their time ran out.
- `event=cursor result=advanced|repeated` says the saved cursor passed the update, or that Telegram delivered a number the cursor had already passed
  and it was dropped before anything handled it.
- `event=cut_off result=gave_up` says a restart cut the update's model turn off twice, so Tuber tried to send the owner one line instead of an answer; the
  `send` and `end` lines that follow it say whether Telegram accepted that line.
- `event=lookup_blocked kind=web|last30 reason=…` says a lookup a restart had cut off did not run again because that start's settings no longer
  allow it: `search_off`, `last30_off`, `no_engine`, `trial` or `model` (the lookup's model is not checked, or is still being checked), and Tuber tried to
  send the owner one line saying so; `conversation_changed` (another company's model or another gateway) ends it without a line. Nothing was asked of
  Brave, a page, a model or the engine.
- `event=resend result=replies_kept` says an update's command had finished but Telegram accepted none of its replies, so a minute later, or at the next start, only the first refused reply is sent again, never the command. A reply that asked a question, or only said that work was starting (a routine's "Running" line, a 30-day lookup's acknowledgement), is replaced by a plain request to ask again, sent as a reply to the owner's own message. A routine's result is judged apart from its "Running" line, which is progress and not delivery: if neither its briefing nor its failure line reached the owner, they get one line saying the result could not be confirmed (it does not say whether the routine ran), and the routine is not run again, since its briefing is recorded by the routine's own run. The `send` and `end` lines that follow say whether Telegram accepted them.
- `event=cut_off result=uncertain` says a restart interrupted a command that cannot safely run twice (a routine run, a sweep, or a yes to a deletion or a routine change), so it was not run
  again and Tuber tried to send the owner one line saying its result is unknown; the `send` and `end` lines after it say whether Telegram accepted that line.
- `event=send result=accepted|failed timing=immediate|late` is one send to Telegram,
  `late` once the update's own handling had ended (a lookup's answer).
- `event=end result=replied|send_failed|no_reply replies=N failed=N` closes the update
  when its handling and any slow answer it started are over.

The public-only service first reads a page with a plain request through its own public proxy (up to 3 seconds, at most 3
redirects, each judged public, 5 MB, no cookies) and uses it when the text is in the answer; only a page that fails that,
answers an error, is not text or looks like a shell for scripts goes on to Chromium. Chromium reads a page as it stands
6.5 seconds after the service starts, so a page that never stops loading is read from what has loaded inside the lookup's
8-second page limit; repair and briefing reads still wait for the page to settle. The lookup receipt's `plain=N browser=N`
counts the opened pages read each way.

No sender or chat id, name, message text, link, prompt, secret or error text is written.
An update with `received` and no `end` was still running or the service stopped first.
