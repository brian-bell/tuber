# Routines

A routine is a scheduled prompt stored in the ledger. Each has a name, title,
enabled state, a prompt up to 4,000 characters with line breaks preserved,
and up to 25 saved sources.
There can be up to 20 routines. Times are in America/New_York. A routine can
repeat on chosen weekdays or run on one date, after which it turns off.

A fresh install starts with an empty routine list. To create one, try
“Add a Sunday Python routine at 9am that tells me what to practice” and type
`yes` to confirm. Existing installations keep the routines already in their
ledger. The six legacy briefings were Java and Spring, Go, Rust, Claude Code,
Grok Build and Grok Bot, and OpenAI Codex, scheduled Monday through Saturday
respectively at about 7 AM New York time.

## Telegram commands

Use `/routine` or its alias `/brief`.

| Command | What it does |
| --- | --- |
| `/routine list` | Shows each routine, its schedule, next run and last delivery. |
| `/routine show <name>` or `/routine log <name>` | Shows its prompt and sources, or its delivery history. |
| `/routine run <name>` | Runs it now. Web research and delivery run beside the command queue. |
| `/routine time rust wed 8:00 am` | Changes the weekday and time. Omit the weekday to keep it. |
| `/routine time rust on tomorrow 9am` | Schedules a single day. Dates such as `dec 25` and `2027-12-25` also work. Past dates are refused. |
| `/routine on <name>` or `/routine off <name>` | Enables or disables it. `resume` and `pause` also work. |
| `/routine prompt <name> <text>` | Replaces the prompt. |
| `/routine source add <name> <url> [label]` or `/routine source remove <name> <source>` | Edits the source list. Put one address and optional label per line to add several at once. |
| `/routine remove <name>` | Asks for typed confirmation before removing it. |

Typed edit commands apply immediately except for removal. Natural-language
requests like “move Rust to 8am” or “run the Go routine” use
`propose_routine_change` or `run_routine` to put a question to you. A change
shows the before and after, including the prompt. Your next message must be
your own typed `yes` within ten minutes. Forwarded and inline-bot messages
cannot propose, change, confirm or run a routine. Reply to a delivered routine
to refer to it by “it”. The tool route gets its name from code and sees none of
its delivered text.

## Finding sources

Describe what to read when creating a routine, or ask to add sources to an
existing one. A tool-free source finder has 15 seconds and at most 1,000
output tokens. It sees the time and your typed request, or the saved prompt
if you ask it to find the sources described there. Code resolves and checks
the candidates. The proposal names what was found, what failed and any
search cost. Your typed `yes` saves the change. Replacing a prompt changes
only its text. Asking to find sources from that prompt adds missing ones.

For a briefing, ask for GitHub releases, package advisories, HTTPS feeds,
arXiv terms or saved Brave searches. Releases, advisories, feeds and arXiv
queries need dated items. Feeds are checked at setup and at each run over
connections restricted to public addresses, including redirects. Code writes
the arXiv query from up to five terms of six plain words each.

To add a saved search by address, use a URL such as
`https://search.brave.com/search?q=LLM+evaluation+methodology`. The routine
stores the query words. Saved searches accept up to 12 words screened for links, private terms, email
addresses, IDs, keys and long numbers. A description can add up to three
new searches. Setup uses no search quota. Each run spends one Brave search
per saved query under the normal web lookup gates. It opens at most four
results in the public browser, skips links delivered in the last 30 days,
and keeps pages whose own New York publication day falls within the window.
If a search cannot run, the briefing reports it and uses its other sources.

## Morning digests

Try “Every morning at 6:30, send me my calendar, the weather for Cranberry
Township PA and how the Steelers and Chelsea did.” Tuber can save calendar,
forecast and team sources in the same digest. A routine that mixes these
with briefing sources is refused before any sources are checked.

| Source | How Tuber finds it |
| --- | --- |
| Google Calendar | “My calendar” selects the primary calendar. Exact IDs and titles are matched without case sensitivity. An embed address can include a title to use if its ID stops resolving. |
| Local forecast | Open-Meteo geocodes an exact place in the named U.S. state during setup. The National Weather Service must have a forecast for that point. A new place replaces the stored forecast. Place data comes from [GeoNames](https://www.geonames.org/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). |
| Sports team | ESPN's team lists cover the NFL, NBA, NHL, MLB, Premier League, La Liga, Bundesliga, Serie A, Ligue 1 and MLS. An ESPN team address also works. |

A digest is one message of up to 4,000 characters with Calendar, Weather
and Sports, in that order, with no links or source list. It reports unavailable
sections and keeps the other sections. Code removes excess rows and reports
the count.

- **Calendar** lists today's timed and all-day events in New York time,
  marks overlaps and pending responses, and skips cancelled and declined
  events and working-location entries. With a checked model outside a paid
  trial, event and calendar titles, times and your response status reach
  the gateway and model for optional remarks grounded in the event data.
  The log, status and reply index keep counts. Calendar access is
  [read-only](operations.md#the-google-sign-in).
- **Weather** reports the NWS point forecast, precipitation at 30% or more
  and hours at 50% or more, wind at 20 mph or gusts at 30 mph. Tuber computes
  sunset and moon phase.
- **Sports** looks up yesterday's finals and today's games, using two Brave
  searches per team for up to five teams, with up to two public pages per
  search. It requires public search to be enabled and a ready model, and is
  skipped in a paid trial. Code makes the queries from team names and dates.
  The section shares a 200-second deadline across the lookups and uses the
  routines' Brave allowance. A final's score or a game's Eastern
  start must stand in a cited passage that supports the requested day. A
  page title can supply the date. Code adds a TV channel only with evidence
  for that fixture. Missing games are omitted, so “Nobody plays” can reflect
  missing results. Search, page or verification failures can be reported
  as unconfirmed. A delivery retry can reuse the same morning's Sports
  result for up to six hours. An edit or another run cannot reset that
  routine's daily search spend.

Use `/routine show <name>` to see the sources by name and kind and
`/routine run <name>` to send a digest on demand.

## How runs answer

- **With saved sources.** Code reads the listed sources, official sources
  first, with a 30-second source timeout. Legacy rows can also use the specialized
  readers in [readers.ts](../src/briefings/readers.ts). Web pages open in the
  browser service. The collection window goes back to the last delivery, up
  to eight days, with three older days marked as background. The dated log
  filters out items already reported. The excerpt budget is 240,000 characters.
  One tool-free writer gets the prompt, numbered items and titles from the
  last 30 days so it can identify substantive updates. Code verifies
  citations, versions, dates and advisory IDs against the items. It builds links
  and version lines from source records and lists sources it could not read.
  A quiet run can skip the writer. An unavailable writer, a paid trial or a
  response with nothing verified yields a dated list when there are items.
  Release-note lookups use the same writer and checks.
- **Without saved sources.** An ordinary writing prompt gets one tool-free
  call with the prompt, time and first lines of the routine's last five
  messages. Code removes web addresses and records the result as not checked
  against sources. The fixed writer instructions outrank the prompt. A run
  cannot take actions.
- **Without saved sources, asking for research.** The routine uses the
  [public lookup or 30-day engine](chat-and-research.md#web-questions) under the
  same gates as a typed question. The chooser sees only the prompt and time.
  A prompt link can be opened only if its own clause asks about the page
  or asks to read it. Reminders, asides and instructions against opening it
  are excluded. A run that identifies a lookup but cannot do it says why
  in one line. Routines share a rolling allowance of 350 of the 900 Brave
  searches per 30 days. The 30-day engine spends none of that allowance.
  Only code-written query, title, date and link metadata from the lookup is
  kept for later questions.

## Scheduling and delivery

`tuber-brief.timer` polls every five minutes using `brief due --notify`.
A day's slot opens ten minutes early, or at the scheduled time for a
morning digest, and stays open through 11:59 PM New York time. A slot is
sent once. Missed slots are recorded as failed and failed
sends get up to three attempts in total, then Tuber tries to notify you.
An empty poll leaves no record.

The bot and scheduled service run as `tuber` with the same environment file
and group-owned public browser and engine sockets. The ledger reserves the
browser and engine independently and gives chat questions priority on the
service they need. When a routine holds that service, the question waits
outside the command queue. Its deadline starts once the service is free and
the hold has been written for the rest of the run, including the answer.
The initial hold lapses after four minutes. Cancellation while waiting
starts no lookup. Only the holder releases its own reservation.

If chat or another routine holds the required service, a scheduled run
defers to the next poll without using an attempt. A manual run reports the
blocker and stops. The lookup fits a single Telegram message by dropping
whole statements or entries from the end and removing any source no longer
cited. It says when it omitted entries, or shows a short notice when no entry
fits. The heading and answer are sent together.

The ledger keeps definitions in the `briefings` table. `Ledger.migrateRoutines`
adds prompts from legacy scope values in one transaction and adds the Grok Build
naming rule to the Grok prompt. Saves retain `days`, `time` and `scope` for
older releases. Each save has a new revision. A run writes its slot, history,
reply index and one-off completion only while its starting revision still
matches, including after a delete and re-create or an edit and revert.

See [machine commands](operations.md#commands-on-the-machine) for listing,
previewing and triggering routines. The [status reader](operations.md#watching-the-sweeps)
reports the next slot and marks a previously delivered routine late when an
unsent slot is more than 30 minutes past due. A `partial` run missed a slot or
could not read a required source. Optional community sources that refuse a
request are still listed.
