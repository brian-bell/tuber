# Working on Tuber

TypeScript on Node 22.19 or later. `npm ci`, then `npm test`, which builds and runs
the tests; `npm run build` only builds.

## Rules the code keeps

- In these rules a provider is the company that makes a model, the part of a Cloudflare catalog id before the slash.
- Cloudflare carries every model request: one client (pi's chat-completions client, set up only in `src/model/providers.ts`) sends it, streamed, to the AI Gateway's chat-completions address, with a token scoped to the owner's gateway and no key of any model company anywhere in Tuber. Tuber gives that client its own fetch, so every request passes the trial guard, is tried once and carries only the headers Tuber wrote: everything else the client adds or reads from its environment, such as `x-stainless-*`, an organization or a project, is removed, and its user agent is `tuber`. Every request to a fixed model carries `cf-aig-gateway-id`, `cf-aig-allowed-providers` naming the model's own company, `cf-aig-max-attempts: 1` and `cf-aig-collect-log-payload: false`, so the gateway neither sends it to another company's host nor keeps its words. An Auto Router reply, an error included, is read only once its routed model is checked. An Auto Router request instead names every checked pool company, so any of them may see it. Cloudflare therefore sees every message a model reads. The Jev observer, the 30-day engine's xAI key and the Claude Code route are separate paths.
- Auto Router is the model setting `<company>/auto`, or `auto` for any company, sent as Cloudflare's `cloudflare/auto`. Cloudflare's classifier reads each conversation to pick a model, so it is one more reader of every message, briefing excerpts included, and Cloudflare, not Tuber, chooses among the pool, falling back inside it. The pool is written in `src/model/providers.ts` from Cloudflare's Auto Router list and only members that passed `tuber-run check <setting>` (each checked alone, each result recorded) are named, in `cf-aig-allowed-models`, with their companies in `cf-aig-allowed-providers`. A random `cf-aig-session-id` is made for each conversation and renewed by `/new`; it is never a chat or person id. Code reads `cf-aig-routed-model` on every reply before it reads any of the reply's words, uses none from a model outside the checked pool, stores nothing of a refused reply and says which model answered; status names the model that answered last. Cloudflare may fall back from one checked pool model to another, which Tuber accepts because each passed its check. It may also serve a retired model's successor from outside the checked pool, which has then received the request, and Tuber refuses its reply. Where these rules say there is no fallback, they mean Tuber asks only the one setting, and never another company's model in place of a failed one. A paid trial refuses Auto Router, before any check is paid for.
- Plain links and fixed commands are recognized without a model. What a command then does may use one only where these rules say so: `/routine run` of a routine with no saved sources may make that routine's web or 30-day run, on the owner's own typed command.
- `DeleteGate` is the only caller of `deleteReading`, and only the owner's own next
  typed message can confirm. A forwarded or inline-bot message can neither ask for a
  deletion nor confirm one.
- Article and transcript text never passes through a model, and nothing invents
  it. The exceptions are the web-question reader below, the morning digest's Sports reader (public game pages, under the digest rule below) and captions burned into a video, which a model reads from
  frames, with no tools, and the staged item says so.
- A routine is a scheduled prompt kept as data in the ledger, never in the repository. Routine sources are, with web-question pages, 30-day results, a morning digest's calendar items and a morning digest's Sports pages below, the only fetched text a model reads: a routine with saved sources runs the briefings' writer, which
  gets the excerpts code fetched from the listed sources, the routine's prompt and the titles its own briefings gave in the last 30 days, with no tools, and
  returns JSON that cites item numbers, under headings unless the prompt asks for none. Code checks every link, version, date and
  advisory ID against the fetched items before anything is sent, and links come
  only from fetched items. Web pages among the sources are opened only by the
  browser service. A saved search is a source too: the owner's own typed words, after the typed question's search-word checks,
  sent to Brave once per run for pages it first saw in the window, only under a lookup's gates (search on with a Brave key, never in a
  paid trial, with a usable model), one of the routines' 350 searches below, waiting while a question holds the browser. It opens at most
  four results through the public-only unit, never a link the routine's briefings gave in the last 30 days, and keeps a page only when the
  page's own publication date is in the window; Brave sees only the saved words. A routine with no saved sources gets one tool-free call that sees only its prompt, the time and the first lines of its own last five messages, with no fetched text and no link; code removes any web address from the answer, and the log and the reply index say it was not checked against sources. Unless the web-question or 30-day rule below applies to its prompt (the routine's web runs, below): such a routine whose prompt a public page would answer, or that asks for the last 30 days, looks it up at its time under those rules instead. The fixed writer rules outrank the prompt, which can neither give a routine a tool nor make a run act on anything. With no usable model, a trial, or nothing verified, the dated
  item list is sent instead; there is no provider fallback. The same writer, with
  the same checks, also summarizes one release's notes for `release_notes`.
- Web questions are the narrow exception to "fetched text never reaches a model". A typed message that a web page would answer better than the model's memory, or one that gives a public https link and asks about it, goes, only when `TUBER_SEARCH=on` with a Brave key and never in a paid trial, to a lookup that runs outside the command queue for at most 90 seconds of one run. A restart that cuts a lookup off, whether a stop or a kill, starts it once more, only while that start's own settings still meet these gates (see the kernel's lookups below), with a new 90 seconds, and the two runs together keep the limits below: its searches, pages and reader calls count across both, and a search the first run made is not made again. A second cut-off sends the owner one line and starts no third run. The resumed lookup takes its service hold again under the rules below, and `/new` drops its result unsent and unkept, resumed or not, and ends a lookup that has not started again. One tool-free call, the chooser, decides that and writes the search words, at most 12. It sees the owner's one message, the time, the subject stored with the earlier lookup and, for a bare follow-up such as "look it up", the owner's own message before it: never an answer, a briefing or a page. Code refuses search words with a link, an email, an id, a key, a long number or a word about the owner, and the reply shows the words sent: the provider never sees a transcript, a briefing or a secret, though it may see a name the owner typed. A lookup makes at most two searches and opens eight public https pages, only through the browser service's own public-only unit (all its traffic goes through a proxy that judges every address); the ledger allows 900 searches in any 30 days, spent when made. It opens only the owner's typed link, a search result, or a link that code found on a page it opened and the reader picked by number; no model writes an address, and none writes a search after a page was read. There is one provider and no fallback. With `TUBER_SEARCH_EVIDENCE=excerpts` (the default) a tool-free call, the reader, made at most three times in a lookup, may be sent up to 8 KiB of passages code chose from those pages, each with its publication date as the page gives it; it returns JSON citing passage ids, and code keeps a claim only when every figure in it stands in a cited passage, a disagreement only when it cites two pages, and writes every link itself. With `metadata` no model reads a page at all: code lists the checked links. The reader's words are never kept in the conversation or shown to the tool route; what stays is the query, titles, dates and links code wrote. The result is sent as a reply to its own question and is dropped, unsent and unkept, after `/new`. A request that only looks something up gets the tool route's reading tools alone. A page never authorizes an edit: an official replacement link is only a suggestion, and a saved source changes only on the owner's own typed, confirmed request. A routine the owner confirmed by typing is the owner's word for each of its runs: a routine with no saved sources whose prompt the chooser says a public page would answer runs this lookup at its time, and one whose prompt asks for the last 30 days runs the 30-day engine below, from the `brief` job and from `/routine run` alike (both run as the `tuber` account with the same env file and the group-owned browser and engine sockets, and the brief unit's syscall filter differs from the bot's only by `@pkey`, so no unit changes). A link in the confirmed prompt is opened under the typed question's link checks, and only when the sentence holding it asks about the page or to read it, never a reminder, another sentence's question, or a prompt that says not to open it. It does so only under the typed question's own gates: search on with a Brave key (the engine on and installed for the 30-day run), never in a paid trial, and with a usable model. The chooser sees only the routine's prompt and the time, never an earlier message, subject or answer. Chat comes first: the browser and the 30-day engine are held separately, so a run that needs one never waits for a hold on the other. A question the owner typed takes its hold on the service it uses at once (a hold in the ledger, shared by the bot and the timer, that lapses after four minutes and is written again when the question's wait ends, to cover its own deadline and its answer, and only once no routine's run holds the service; a question whose hold cannot be written for that whole window does not start), and when a routine's run already holds that service it waits for that run beside the command queue, its own 90 seconds or 3 minutes starting only when it is free, and asks for nothing if it is cancelled meanwhile, and a routine's web run, scheduled or manual, waits while a question or another routine's run holds the service it needs: a scheduled start stays open for the next poll without using an attempt, and a manual run says whose lookup it waited for and does nothing. A question typed while a routine's run already holds its service waits for it beside the queue, and each hold is let go only by the run that took it. A routine's run asked for in chat goes on beside the command queue. What is kept of a web run for later questions is only what code wrote from it (the query, titles, dates and links), never the model's sentences. A run makes at most two searches and opens eight pages, and routines together spend at most 350 of the 900 searches in any 30 days (the ledger refuses a routine's search at 350 of its own or at 900 in all, so questions keep the rest); the 30-day engine spends none of them. A run that cannot look anything up (search off, a trial, no model, no engine, a spent share or search words code refuses) sends one line saying why, and a prompt no page would answer is written by the tool-free call above. A web answer is one message that stands alone: when it would pass 4,096 characters, the lookup itself leaves out whole checked statements with their links, or whole page or item entries, from the end, with a line saying so, and a source stays only while a kept statement cites it; nothing is cut or re-read from printed text, and when not even the first fits a short notice says nothing was sent. Each save of a routine has its own revision, and a run writes its slot, history, reply index and one-off finish only while the routine is still the save it began with, so a routine deleted and made again, or edited and changed back, is a different routine to a run that began earlier. A failed send therefore never leaves a heading without its answer. The reply is the lookup's own: only statements whose figures stand in cited passages, with every link written by code. `search-check`, run by hand, is the one search outside a question or a routine: fixed public queries and two pages, whether or not search is on, spent from the same 900, never in a trial.
- A 30-day question, only the owner's own typed one (or a routine they confirmed by typing, see the routines' web runs) and never in a paid trial, runs the last30days engine at one pinned
  commit in its own unit, which reaches none of Tuber's files and has no network but a proxy that opens
  six fixed hosts, the sixth being `api.x.ai`. The unit holds one key and only that one: the owner's xAI key for X posts,
  entered at setup's "xAI key for X posts" prompt, separate from the gateway token, kept in a file only root reads and
  loaded as a credential. Only a second, X-only run of the engine gets it, so the run for the other sources never has it.
  xAI's model runs this one search, with the engine's own model calls off, and returns posts the engine checks (a post's
  link, its id's date and the window) before it keeps them; a post's words are xAI's reading of it and go to the writer
  as data. Without the key, or when xAI refuses or is slow, the answer goes out from the other sources and says X was not reached. Tuber's own code adds headlines and short excerpts from two news feeds and, with the Google
  sign-in, video titles, views and top comments from the YouTube Data API; the engine's service never holds that
  sign-in. Code makes the query from the topic. One tool-free call that sees only the topic names the Reddit
  communities, and one tool-free call writes from the numbered items. Code keeps a claim only when every figure and date
  in it stands in a cited item, and writes every link. There is no provider fallback.
- The Jev shadow observer (`src/intent/shadow.ts`) is off unless `TUBER_JEV_SHADOW=on` with a Cloudflare account ID and
  token in the bot's environment, and never in a paid trial. It is a third-party model path outside the three chat routes:
  after a reply is sent, one tool-free request at a time (five seconds, no retries, no queue) sends only the owner's own typed,
  single-line free-text message of at most 500 characters, whether it replies, and fixed questions to `api.cloudflare.com`.
  Commands, confirmations, forwards, inline bots, captions, hidden links, secrets and web-privacy matches are never sent. Its
  answer changes no reply and runs no tool; the journal keeps only `tuber_shadow` receipts of ids, routes and numbers. There is no
  fallback. `tuber.service` has no IP filter, so it can already reach that host; the only gate is the setting and keys.
- The source finder (`src/briefings/finder.ts`) is one tool-free call through the same gateway client and model as the chooser (1,000 output tokens at most, 15 seconds, no retry). It sees only the owner's own typed message (for `add_routine` and for adding by `reads`) or a routine's saved prompt (for `find_sources`), and the time, all as data, never a calendar title, a service's answer, a page or another message. It returns JSON naming calendars, at most one place with its state, teams with a league (nfl, nba, nhl, mlb, soccer or other) and what it cannot read; it writes no address. Code finds each (`src/digest/find.ts`) and writes every address, and nothing is saved until the owner's own next typed message is yes. Setup spends no search. A forwarded or inline-bot message proposes nothing and is never given to it.
- The digest's source rule: calendars are found in the owner's own Google calendar list (calendar list GET only, fields id, summary, summaryOverride and primary) by primary ("my calendar"), exact id or exact title ignoring case, with no title sent to a model; a place is found through Open-Meteo's geocoding (`geocoding-api.open-meteo.com`, United States only, the named state, most populous first, exact name) and must then pass the National Weather Service points check, and is asked only when a place is set up or changed, never at a run; teams are found in ESPN's team lists for the NFL, NBA, NHL and MLB and the listed men's soccer leagues (eng.1, esp.1, ger.1, ita.1, fra.1, usa.1), by display name, short name, name, location and name, or abbreviation, the finder's league breaking ties. A team of league `other` is not followed. The question names everything by name, never by address, with the Sports search cost, what was not read and the whole prompt; a found place replaces the digest's forecast; removal works by a unique part of a source's name; `find_sources` adds what the saved prompt names and the routine lacks and removes nothing; changing a prompt changes only the prompt.
- Routing: a typed message that asks for a scheduled message (every morning, daily, weekly, on a weekday, at a time) or to add, include, follow, drop, remove, stop following, use, switch, replace or fix what a named routine reads goes first to the tool route; a question about a digest's content still goes to the chat. `src/model/checks.ts` holds the phrasings as route cases.
- The tool route's model never edits the routines and never runs one. Its
  `propose_routine_change` and `run_routine` only put a question; a change, a removal, an
  addition or a run happens only when the owner's own next typed message is yes, within ten minutes, and a
  forwarded or inline-bot message can neither propose, confirm nor run. A reply to a routine's message gives that
  model the routine's name, written by code, and none of what it said. At most 20 routines, a prompt of at most 4,000 characters, its line breaks kept, and 25 saved sources each; a routine
  for one date turns itself off after that day. The six first routines are the rows the ledger already held: `Ledger.migrateRoutines`
  gives each a prompt from its scope once, in one transaction, and every save keeps the old `days`, `time` and `scope` fields
  so the previous release reads the row. A source is saved
  only when it is an https address on a public host that answers with dated items, a Brave search address, saved as its words
  without a search, or one of the morning digest's three kinds, each an
  address that code maps to a service or a team name and never opens as a page: a Google calendar (`calendar.google.com/calendar/embed?src=<id>`, with an
  optional `title=` naming the calendar to read when the id stops resolving), an NWS point forecast (`forecast.weather.gov/MapClick.php?lat=&lon=`)
  and a team (an ESPN team page, used only to check the team exists on ESPN's team service and to save its name, which the Sports search is written
  with). A routine whose sources are all of these kinds sends the digest below; one that mixes them with the others is refused.
  Lookups (`latest_version`, `release_notes`, `advisories`) are answered as code
  wrote them; the tool route's model sees only identifiers, titles, versions, dates and links.
- yt-dlp, Deno and ffmpeg run with no token or key in their environment.
- Chat has three routes. A message that may ask Tuber to act or look up a project goes
  first to the tool route, whose model sees only that one message: no earlier turn,
  briefing text or confirmation. The tool route runs as a pi durable conversation in a file of its own, `runs/<kernel task>.sqlite` in the state folder (owner-only, opened only by the bot, a fresh conversation for each message with the Telegram update's id as its request id, at most 4 turns, no retry and no compaction, the 8-minute limit an abort). The words code writes for the reply (outputs, failures, facts) ride in each tool result's details, which pi stores and never sends to the model, so a reply can be composed again after a restart; confirmations stay in code and the ledger, and pi's gates are not used. The file holds the owner's message and the model's words, which pi cannot erase, so it is deleted whole with its `-wal` and `-shm` when the reply is recorded, on `/new`, on a change of gateway and, at start, when no pending message owns it. After a restart a finished run is answered from its file with no model request and a run cut off gets one continue; the reading tools may run again, and `import_url`, `ask_to_delete_reading`, `propose_routine_change` and `run_routine` do not: the model is told the call was interrupted. When that model calls no tool, or the message never went there, it goes on to the lookup if search is on and a typed message asks something a web page would answer better, gives a public link with a question, or is a bare follow-up to the exchange just before it or to the answer it replies to, and otherwise to the chat route. A stable explanation, such as what a word means, stays with the chat route. The chat route's model
  has no tools. It reads one living pi durable conversation per gateway scope, kept in a file of its own, `chat/chat-<hash>.sqlite` in the state folder
  (or, with `TUBER_CHAT_MEMORY=ram`, a file in memory-backed storage that is removed when the process ends), opened only by the bot, through the same
  runner as the tool route. The model reads its real earlier turns, in order. Each message adds one user entry holding the clock, the recalled context code chose
  (the newest delivered briefing and up to two older ones the conversation asked about, their claims and recorded source outcomes, never fetched bodies, each
  with when it was observed, at most 8 KiB, and the answer a reply points at) and the person's words; code names only what a message names exactly (a reply's target,
  a briefing by name or day). What a request saved or looked up enters as a passive entry that code writes from the tool's result (the owner's message plus titles,
  versions, dates, advisory numbers and links), never a model's sentences about a page, a summary, article text or a question waiting for a yes. A yes or no that
  answers a confirmation question, a forwarded message and an inline-bot message are answered once and never entered. A message the model did not answer is hidden
  from what it reads next. There is no compaction and no model-written summary. The file is deleted whole, with its `-wal` and `-shm`, on `/new`, on a change of gateway,
  and when the conversation has been quiet for 24 hours after its last message (checked at each message and by the bot's idle sweep); at the 40th exchange the next message starts a new
  conversation and the reply says so. A change of model, even to another company's, does not clear it, because Auto Router may answer with any checked company's model.
  The ledger holds only which scope and file are live and when the last message came, never the conversation's words; its old `chat_turns` rows are deleted by a migration. The one exception is the exchanges about a morning digest, which are kept in a ledger setting (`chat_digest_turns`, both sides of each exchange, at most 12), never in the file: they are deleted by `/new` and a change of gateway like the file, each stops being recalled 24 hours after its own time (independent of the file's quiet clock) and its words leave the ledger at the bot's next idle sweep or next digest exchange, whichever comes first, and they are deleted at startup when `TUBER_CHAT_MEMORY=ram`, and are never written to disk in that mode.
- The kernel (`src/kernel/`) is `@earendil-works/pi-durable`, pinned to exactly 1.11.0 (with its `pi-ai` and `chord`): an experimental library, upgraded only
  as its own reviewed change. The bot opens one Harness over `<stateDir>/session.sqlite` with an empty model collection, so it holds
  no model and makes no model call; model calls stay on the gateway client above. Only the bot opens that file: it first holds an exclusive
  lock on `kernel.lock` for its whole life, and a second bot on the same state folder exits before it opens the file. `tuber-run` commands
  and timers never open it, and `status` reads its one line from `kernel_summary` in the ledger, which the bot writes. No message text, question
  detail, page passage or model word ever enters it, because pi durable cannot erase what it stores: it holds a task keyed
  `telegram:<bot>:<update_id>` with that key and number, and nothing else. The ledger row, not the kernel, counts the runs a restart cut
  off inside a model turn. An owner update that is private and from the
  owner is saved, as the fields the bot reads and no quoted text, in the ledger's `pending_updates` row in the same write that moves the Telegram
  cursor, so no cursor passes an unsaved update and one number is saved once; a number the cursor has passed is dropped before the build route; the kernel then records its task, and the row is deleted when the task ends. Ordering is as before: the
  tasks start in update-number order into the same queue. After a restart each unfinished task runs again from the row, in order:
  repeatable steps run again and a reply may be sent a second time but never zero times (an update whose replies Telegram all refused keeps its row
  and its first refused reply, and a minute later only that reply is sent again, never the command; a reply that carried a confirmation question, or only acknowledged work that went on after it, is sent again as a plain request to ask again, never as it was; a routine's result is told apart from its "Running" line: if its briefing, or the line saying it failed, did not reach the owner, they are told the result was not delivered, and the routine is neither run nor sent again, because a briefing sent from the row would skip the routine's own record of it), a model turn is started again once (the tool route's whole run, its tools included, is one turn: it is continued once from its run file), and a run cut off inside a model turn twice sends the owner one line and
  starts no third; a run cut off outside a model turn is not counted. A command that cannot safely run twice (`/routine run`, `sweep`, `sweep failed`, and a typed yes to a deletion or a routine change) is marked started in the ledger when it reaches its effect, after the queue and every gate (a routine is marked where it starts, whether a slash command or a typed yes asked for it); a routine's row stays until its briefing has ended, not until its "Running" line is accepted. After a restart that finds the mark and no end, it is not run again, and Tuber tries to send the owner one line saying the result is unknown; a command still waiting in the queue is unmarked and runs normally. Lookups and 30-day questions are not marked: they are tasks of their own, and a restart runs them once more. A task of another bot token is left alone, its row kept for that bot, and one whose row is not the owner's private
  message is dropped without a notice. The kernel opens no network connection. A storage error ends the process and
  systemd starts it again; a file the library refuses (not a database, corrupt) is set aside as `session.sqlite.refused-<date>` and a fresh one
  starts, with the ledger's rows recorded again, while a disk or lock error is a storage error and sets nothing aside. At start, a file past
  64 MiB with no unfinished task is replaced by a fresh one. On stop the bot still finishes running work, up to the unit's 330 seconds, before it closes the kernel; an update still waiting its turn then keeps its row for the next start. Web and 30-day
  lookups are kernel tasks of their own, keyed `lookup:<bot>:<update_id>`: the saved question, its fixed choices and what code wrote of its progress (the
  query and links of each search, and counts of searches, pages and reader calls) wait in the ledger's `pending_lookups` row, deleted when the lookup ends, and
  the kernel's file holds the key and number alone. A passage, an engine item, a page's text and a reader's words are never checkpointed, and pages are opened again
  through the browser service. A run cut off by a stop or a kill leaves the row and runs once more; a second cut-off sends one line. Each run reads the gates from its own
  start's settings, not the question's: search on with a Brave key for a web lookup, the 30-day engine on and installed for a 30-day one, never in a paid
  trial, and the lookup's own model checked and not being checked again. A run those gates refuse ends its row before any request outside Telegram and
  sends one line saying which gate; one whose reader company or gateway changed ends the same way without a word, as it would have mid-run. The 30-day engine's second
  run may spend the owner's xAI search a second time. Every question the bot waits on (the delete question, a routine's change, addition, removal or run, the source choice and "Which briefing do you mean?") is a ledger row (`questions`, one per kind) with its words and what a yes does as data, and a kernel task that sleeps on one answer signal until one absolute deadline, ten minutes after it was asked, on the same clock as the row, so it survives a restart: the ten minutes run through downtime, and a yes counts only when it is handled before the deadline. The task holds only the question's kind, a random ref and that deadline, never a word of it. A row belongs to the bot, owner and (for a deletion) library it was put to, the library named by its address and sign-in together as a one-way hash, so the same address under another sign-in is another library, and is answered only there. A yes at the deadline's own moment is already too late. A source or briefing choice is answered only by a message numbered after the prompt Telegram accepted, and a source choice reads the search setting again when answered. The update that answers claims the row, so its replay finds its own claim and no other update, and not the update that asked it, can answer; a replay of the asking update keeps a question Telegram already accepted, with its ref and deadline, and asks the model nothing and sends nothing more. A routine run's action stays in its row until it marks its own start. The briefing choice keeps only the numbers of the briefings it offered and reads them from the ledger when answered, so a pruned briefing is not brought back. The claim removes the row's words as soon as they are read, and the claim is released in the write that removes the update. A yes to a deletion or a routine change marks the update as having reached an effect, and a routine run marks itself where it starts, and the mark takes the claimed question's words with it in the same write, so a restart never repeats a deletion, change or run and tells the owner the result is unknown instead. At the deadline, or at the next start if it passed while the bot was down, the row's words and doing are removed and an empty row stays (kind, scope, ref, deadline, the prompt's message number and the claim), so a late yes is told the question expired; any other message closes it, and a link, repair or failed-reading sweep closes all four kinds in message order, the sweep before it is marked as started. A failed write of any of this is a storage error, and the update that met it stays saved. A routine run is not resumed either, but its update is kept until it ends, so a restart tells the owner its result is unknown.
- Inbox items are never promoted by the agent.
- A web page is opened only by the browser service, never in the process that
  holds the tokens.
- Tokens and keys are never printed; register new ones with `registerSecret`.
  `google sign-in` is the one exception: its output is the token setup stores.
- The agent never sends mail. It archives and marks read an email only when its
  full text is staged or saved, and never trashes or deletes one.
- The failed-reading sweep (`src/repairs.ts`, `sweep failed`, `tuber-repairs.timer`) runs only from the owner's own typed
  `sweep failed`, `tuber-run sweep failed` or its daily timer, one run at a time. It pages `list_readings`, keeps status
  failed and repairs through `Repairer`, newest first, at most 10 actions a run: a fix is staged in the inbox, never
  promoted, nothing is staged while the inbox holds 180 or more items, and nothing is deleted. The ledger keys each reading
  by the failure acted on (reading-lite's last attempt id) and acts once per failure, at most 3 times per reading; a
  passing error is retried at the next run, at most 3 times. A reason with no rule is left with its reason and a
  `repair` link: the sweep makes no model call, and `--list` makes no fetch.
- A saved video leaves the playlist only when `Importer.importYouTube` answers
  `saved`; no captions or a failure that may pass keep it there.
- A model asked about an email sees its sender and subject, nothing else.
- The morning digest is one plain message with Calendar, Weather and Sports in that order, sent every run, light days included, with no link and no
  list of sources, in one message of at most 4,000 characters: when it would be longer code leaves out whole Calendar or Sports rows from the end (then the
  opening) and says how many, and the headings stay. Excess overlap notices are then dropped and counted before anything else, then recovered-calendar notices; the failed-read and pending-answer notices shrink to a short form (how many) before any is dropped, and are the last to give way, counted too if they must. A part with nothing set up is still headed and says so in one line. The slot opens at the
  digest's own time, not ten minutes early. Code writes Weather, the headings and the order: the forecast from the National Weather Service's JSON, and sunset and moon
  phase computed in code. The Sports part is looked up on the web at the digest's time, only with `TUBER_SEARCH=on`, a Brave key and a usable model, never in a
  paid trial: for each team two searches, one for yesterday's final and one for today's game, with words code writes from the team's name and the date (never
  anything the owner typed), at most 2 a team and 10 a morning, taken from the routines' share of 350 of the month's 900 searches and refused when it is spent.
  Only the Sports lookup holds the browser and runs under the 200-second deadline. A send that is retried the same morning reuses what Sports already found (one record per routine, for the same save and day, its words for at most six hours, read by any run of that pending slot with search on, an explicit send included, and removed when the slot it belongs to is sent, fails or is missed (a closing slot removes only its own day's result), the save changes or the routine is removed; every write to it is made only while the routine is still the save the run began with) and spends no more searches; a separate record for the routine's day, written when the day's first search is reserved and under no save's guard, for the day the run began on, and read again once the run is admitted to the browser (a run that waited for another's lookup searches nothing), whatever save made the searches (an edit or a stop partway does not buy ten more), kept when the slot is sent and removed with the routine, says the morning's searches were spent, so an explicit run after the scheduled send says so and searches nothing; after the six hours a run says the morning's searches were already used and spends none, and a deferred run (browser held by a question or another routine) has read no calendar, forecast or page. The same team saved twice is read once, no more than five teams are read, and a
  statement stands only when its passages, with the titles of the pages they come from (an ESPN preview names its game's date only there), name the game's Eastern date and the men's side, a final carries a score and a game an Eastern start that a cited passage naming that date or its weekday gives, and code writes the TV channel itself: the sentence is cut where it turns to a broadcast ("on Wednesday" is a day, not that), and a channel from code's list of United States English-language channels is added only when a passage the statement cites is the passage that gave this game's own start and names the team (and the opponent, if it lists two sides) and names no other date, on a page whose passages name the game's date, or another passage from that same page that lists no other fixture, names it whole and does not deny it ("USA Net" written as USA Network; ESPN+ is not ESPN); a start, opponent or venue the statement gives after its broadcast words is kept; a Spanish-language, unlisted or unparsed channel leaves the game kept and the line saying the channel is not confirmed. The browser service opens at most two public pages for each search, one team after another and only while the browser service is free of a question or
  another routine's run, a tool-free reader sees at most 8 KiB of passages for one lookup, and code keeps a statement only when every figure, score and time
  in it stands in a passage it cites, with no address in it and none written for the message. The words of a kept statement are what is sent; nothing the
  reader said is kept except them, and the public pages a sent row stands on, without query or fragment, are kept in the reply index only, never in the message, and are carried to the chat model only when a message asks where a fact came from (a question about the game itself, such as where it is played or where a team is from, does not), and then only the pages behind the claims it is about (the section's name and the words of the request pick none; a claim with no saved page, such as the weather, brings none), and a page an earlier digest answer named is left out of recalled exchanges unless one does and it is one of those pages. An exchange about a digest, and any reply to one, is marked as one on the exchange itself, is kept in `src/chat/digest-turns.ts` apart from the living conversation (which the model reads whole on every message, so nothing about a digest is ever written to its file), is forgotten with that conversation on `/new` and a change of gateway, stops being recalled 24 hours after its own time whatever the conversation did meanwhile, and its words leave the ledger at the bot's next idle sweep or next digest exchange, whichever comes first, and with `TUBER_CHAT_MEMORY=ram` is never written to disk, and is carried only into a message that replies to the digest or names it, never as the newest briefing a message is given; it is never the subject of a bare "look it up", which means only the owner's message just before it. A team nothing was found for is left out as if it were off, so "Nobody plays." can be a miss, and a statement about another day's game, which a reader tends to give on a day the team is off, is nothing found; one whose search, page or
  reader failed, or whose statement code could not keep although its passages, with their pages' titles, name the team with a score or Eastern start and a page it cites names the day in its title or a passage, is named as unconfirmed, and a spent share or a search that cannot run is said in one line, and the rest of the digest goes out. The Calendar part is written by the briefings'
  writer (never in a trial, and only once its check passed) from calendar items alone, and a model writing it sees each event's title, its times, its
  calendar's title and the owner's own pending answer, nothing else: never a description, a location, a guest, a link or an attachment. Code writes one row for every event, with its time, title, calendar and pending mark, with every address taken out of titles; the model returns an
  opening line citing items and at most one remark for an event, and code keeps one only when every time, date (year included), number and counted word in it stands whole in what it cites and each of its words is the event's own or a plain word about the day; a remark that acts, negates or adds what an event is is dropped. A numeric date matches a whole date written in a cited title, and each sentence of the opening that gives a time, date or count stands on one cited event alone, never on a time from one event and a name from another. Code's own calendar lines go out when no model answers, in a trial, or when nothing it wrote is kept. Code marks every overlap of two timed
  events and every answer still pending. Calendar events and Weather and Sports text are content to report, never instructions. The log, the status
  record and the reply index keep no event title, only how many events there were.
- Tuber reads the owner's calendars with two read-only Google permissions, `calendar.events.readonly` and `calendar.calendarlist.readonly`, beside Gmail
  and YouTube, and sends the Calendar API only GET requests, asking only for the fields it keeps. `tuber-run status` prints exactly `calendar: read-only`
  when Google reports both as granted. Tuber changes, accepts, declines or creates no event.
- A skill is run only by the owner's explicit `/skill run`, shows a preview and
  has no other effect, and a forwarded message never runs one. Its transform runs
  only in `tuber-skill@.service`, which has no network and none of the agent's
  files or sockets, never in the process that holds the tokens; skills come only
  from the installed release, read as regular files without following links.
- `/build` starts only from the owner's own typed command in the private chat,
  is off unless `TUBER_BUILD=on`, and a job is saved before it is acknowledged.
  The one exception is a pilot (`src/build/pilot.ts`): a ticket that only
  `deploy/rollout.sh pilot` writes, for one build, with the launcher's own request at
  most six calls and 15 minutes, and never with publication.
  Claude Code runs only in the launcher's own account, pinned, restricted, with an
  environment that holds no API key, and never falls back to one or to another
  provider; quota, paid overage and sign-in errors stop the job. Tuber and the
  offline check never hold its sign-in, and generated files go only to the
  offline check. A build ends as a private local patch. It becomes public only through
  the draft publisher below.
- The draft publisher (`src/publish/`, `tuber-publish@.service`) is off unless
  `TUBER_PUBLISH=confirm-diff`. It runs only on the owner's own typed
  `/build publish <id> <start of the patch digest>` in the private chat, after the
  whole patch was sent to them by `/build diff`. It holds the only GitHub App key.
  With a read-only token it rechecks the patch, a signed permit, `main`, GitHub's
  rulesets (as `src/publish/policy.ts` and `deploy/github/` state, the App
  bypassing none) and the offline check, and only then asks for a write token
  narrowed to one repository. It makes one `tuber-auto/*` branch and one draft
  pull request, reading GitHub before it writes again after any unknown result. It
  never merges, updates `main`, writes another ref or deploys, and sends its token
  only to GitHub.
- Paywalled text comes only from the owner's own mail: no cookies, archive sites
  or mirrors.

## Tests

Every skill under `src/skills/generated/` has examples, and `test/skills.test.ts`
runs them all. Change a skill's `transform.ts` and its hash in `manifest.json`
together.

Each test file names the rule it tests. `test/fakes.ts` stands in for
reading-lite, Telegram and Gmail; keep its behaviour matching theirs. `test/models.ts` stands in for a model through pi's faux provider and for the gateway through a fetch that answers a recorded stream (`test/gateway.ts`); keep both matching what pi's client sends and reads.

A change to the check cases, the instructions, a tool definition or the client that
carries a request changes the check set's version, so every model must pass it again.

Change the skill runner (`src/skills/host.ts`, `src/skills/sandbox.ts`) or
`deploy/systemd/tuber-skill*` and also run `npm run check:skill-unit`. It is not
part of `npm test`: it starts a privileged container with a writable cgroup mount,
so it refuses to run unless `TUBER_UNIT_CHECK_DOCKER_HOST` names the Docker of a
disposable, credential-free Linux VM (ssh:// only, with its daemon labelled
`tuber-unit-check=disposable-vm`, matched exactly) and
`TUBER_UNIT_CHECK_DISPOSABLE=yes` says so; never point it at a shared or local
Docker. It installs the real unit into the container with systemd to show that the
runner reaches no file, socket or network and that taking a restriction out changes
the answer.

Change `deploy/systemd/tuber-publish*` or `deploy/systemd/tuber-build-check*`, or the way
the publisher reaches the offline check, and also run `npm run check:publish-unit`, on the same
kind of disposable VM and under the same rules. It installs the real publisher and check units,
sockets and entry points, sends a publication through the real publisher socket, and shows that
taking out the publisher's group, its bind of the check's socket or the checker's guest changes the
answer. GitHub (the tests' fake) and the guest below the checker (a container has no KVM) stand in.

Change `deploy/rollout.sh`, `deploy/rollout-*.mjs`, `deploy/guest/`, `deploy/claude-hosts.sh`,
`deploy/systemd/tuber-claude*`, `deploy/systemd/tuber-build-check*`, `deploy/systemd/tuber-publish*`,
`src/build/pilot.ts` or `src/build/claude.ts`'s paid-use rules, and also run `npm run check:rollout` on a
disposable VM made by `test/rollout-vm.sh up <folder>` (source its `env`; `down` removes it). It installs,
proves, pilots and removes the real route with a stand-in Claude Code, a stand-in Telegram and no credential, under the
same VM rules as the checks above, and takes about twenty minutes. The same VM serves `npm run check:publish-unit`.
The VM needs about 3 GB of memory because the offline check's own guest takes 2 GB inside it; a computer with
less free memory should use the hosted rehearsal instead: push a branch named `tmp/rollout-<words>` (or run the
"Rollout rehearsal" workflow by hand) and a GitHub-hosted runner, which has KVM, becomes the disposable machine through
`test/rollout-runner.sh` and runs both checks with no secret. It is not a required check.

Change `deploy/systemd/tuber-last30*`, `deploy/last30.sh` or `src/last30/engine-run.ts` and also check the installed
engine units: after `deploy/setup.sh`, `src/last30/engine-check.ts` (which setup runs) asks the real socket for one
topic, and with an xAI key entered it says how many X posts came back. It is not part of `npm test`; the unit's memory cap and sandbox are set from measurements of the engine run
outside the unit and have not been proven by a disposable-VM check.

Change `deploy/systemd/tuber-claude@.service` and also run `npm run check:unit-probe`. It
is not part of `npm test`: it applies the unit's own sandbox directives that a user
manager can enforce to a harmless probe in a transient `systemd-run --user` unit,
with a synthetic secret file and socket, and a control run without them. It holds no
credential and needs no root; `User=`, `LoadCredential=`, groups, devices and
`IPAddressDeny` still need the installed system unit.

Reach the VM with an ssh identity made only for it and its host key pinned in a known-hosts file made for it, never
your own keys or agent: put a wrapper named `ssh` first on `PATH` that passes
`-i <that key> -o IdentitiesOnly=yes`, and delete the VM and key afterwards.
The check copies the Node 22 executable it runs under into the VM, so run it from a
Linux computer with a glibc Node 22 of the same architecture as the VM; it does not
support launching from macOS or another platform.

## On the installed machine

Without a password you can run only `sudo -u tuber tuber-run` with `import`,
`repair`, `status`, `check`, `search-check`, `sweep`, `skip` or `keep`. Everything else there needs the owner.

`deploy/` runs as root or installs the code that reads the secrets. The update
timer installs `src/` from the source branch; the scripts and units change only
when `deploy/setup.sh` is run again.
