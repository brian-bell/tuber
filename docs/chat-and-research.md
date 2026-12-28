# Chat and research

## Model settings

`model` shows the active setting. `model <company>/<model>` selects a Cloudflare
catalog ID. Bare `anthropic`, `openai`, `google` and `xai` select their defaults.
The initial default is `anthropic/claude-opus-5.5`, with low reasoning effort.
Legacy settings such as `anthropic:claude-opus-5-5` are read as catalog IDs.

Setup stores `CLOUDFLARE_ACCOUNT_ID`, `TUBER_CLOUDFLARE_AI_TOKEN` and, for a
gateway other than `tuber`, `TUBER_CLOUDFLARE_GATEWAY`. Cloudflare sees each
message sent to the main model. These requests use Cloudflare credits and a
token scoped to the gateway. Optional [Jev shadow](intent-evaluation.md#optional-jev-shadow-observations),
[X search](#the-last-30-days) and [Claude Code builds](skills-and-builds.md#asking-for-a-new-skill)
use their own paths and credentials.

[The gateway client](../src/model/providers.ts) uses pi's streaming chat
completions client with Tuber's restricted fetch and sends requests to
`https://api.cloudflare.com/client/v4/accounts/<account>/ai/v1/chat/completions`
with `cf-aig-gateway-id`, `cf-aig-allowed-providers` naming the fixed model's
company using Cloudflare's provider name, and `cf-aig-max-attempts: 1`.
It sends `cf-aig-collect-log-payload: false` to turn off payload logging.
Tuber asks only for the active model setting. Links still import if the
model is unavailable.

A model must pass its [qualification checks](development-checks.md#model-qualification)
before use. Run `sudo -u tuber tuber-run check <company>/<model>` on the
installed host to qualify it explicitly.

### Auto Router

`model <company>/auto` restricts Cloudflare's Auto Router to one company's
checked pool. `model auto` uses all checked companies. Auto Router is unavailable
in a paid trial. Cloudflare's classifier reads the conversations and any
briefing excerpts sent with them. The companies in the pool are potential
recipients. Cloudflare can fall back within that pool.

`tuber-run check <setting>` checks each pool member from
[providers.ts](../src/model/providers.ts) alone and records each result. Requests
use `cloudflare/auto` with only the passing members in `cf-aig-allowed-models`,
their gateway provider names in `cf-aig-allowed-providers`, and a random
`cf-aig-session-id` scoped to the conversation and renewed by `/new`.
Tuber uses the reply only when `cf-aig-routed-model` names a checked member.
A model outside the pool, such as a retired member's successor, may already
have received the request when Tuber refuses its reply. Replies identify the
model that answered and `status` shows the last reported model.

## Conversation and tool routing

Fixed commands and plain links are recognized in code. In free text, an
eligible 30-day question is recognized before the tool route. A message that
may ask Tuber to act or look up a project can go through the tool route,
which sees only that message and, for a reply to a routine, its name written
by code. A request that only looks things up gets reading tools alone.
Version and release-note lookups cover JDK, Go, Rust, Spring projects,
Claude Code, Codex and GitHub repositories named as `owner/name`. Advisory
lookups use GitHub advisories, OSV, the Go vulnerability database and
RustSec. Code renders these replies. The tool model sees only identifiers,
titles, versions, dates and links.

When the tool route does not answer, an eligible current question or a
question about a public link can go to a lookup. A stable question goes to
the tool-free chat route. A bare lookup follow-up refers to the previous
exchange or to the answer you replied to.

Tool turns use a separate pi durable conversation per Telegram update, with
at most four turns. The chat route reads the earlier turns of one living
pi durable conversation per gateway scope. A request can also carry up to
8 KiB of context about the newest delivered briefing from the last day and
up to two older briefings the conversation asked about.
It receives recorded claims, source outcomes and observation times rather
than source bodies. Reply to a briefing or name it by name or day. When
two fit equally, Tuber asks which. Reported source failures are as of
delivery. The reply index keeps up to 32 snapshots for seven days.

The living conversation persists across restarts unless
`TUBER_CHAT_MEMORY=ram`. It expires after 24 hours of inactivity. After
40 exchanges, the next message starts a new conversation and says so in
the reply. Tuber keeps the original turns without model compaction.
A lookup or save leaves the user's request and code-written facts such as
titles, versions, dates, advisory IDs and links. Confirmation replies,
pending questions and the research reader's answer text are excluded.
`/new` clears context and pending confirmations. A gateway change clears
context. A model change, including a change of company, keeps context, so
earlier messages can be read by a different company. Forwards and inline-bot
messages are answered outside the conversation.

Digest exchanges stay separate from the living conversation and are recalled
only when you reply to or name the digest. Up to 12 are kept in the ledger
(in memory with `TUBER_CHAT_MEMORY=ram`), with up to 8 KiB of context per
request. Each expires 24 hours after its own exchange. `/new` and gateway
changes clear them as well. For a question about a claim's provenance, the
model can see the saved public pages for that claim.

## Web questions

Set `TUBER_SEARCH=on` and `TUBER_BRAVE_API_KEY` in the private environment on
the installed host to enable public lookup. A paid trial disables it. A
typed question with an eligible HTTPS link opens that page first. A plain
link on its own is an import. Include `https://` when asking about an
address such as `example.com/pricing`.

A tool-free chooser can see the owner's current message, the time, the
stored lookup subject and, for a bare follow-up, the owner's relevant earlier
message. Existing fixed routes can build a query in code. The query is at most
12 words. Code screens for private terms, email addresses, IDs, keys and
long numbers. Tuber shows the words it sends to Brave, which can include a
name typed by the owner. A supplied URL containing private details can
block a follow-up search. For a failed source's replacement, the search uses
its site and rankings prefer the official site. The result can suggest a
replacement. A saved source changes only on the owner's authorization.

The lookup has up to 90 seconds once the browser is free. It runs beside
the command queue and replies to the question. After 30 seconds the bot can
say it is reading further. Only one chat lookup or 30-day request is active
at a time. `/new` drops its pending result. Scheduled or manual routines use
the same services with the [priority and budgets described for routines](routines.md#scheduling-and-delivery).

- **Search and page limits.** A lookup makes at most two Brave searches and
  eight page opens, at most two at once. Searches spend from 900 per rolling
  30 days. Pages come
  from a supplied public HTTPS link, search results or numbered links in
  pages already read. The model cannot supply a URL or a new search after
  reading a page.
- **Browser boundary.** The public-only service uses its own socket and
  passes all traffic through a proxy that checks public addresses and
  connects to the address it checked on port 443. It first tries a plain
  request with a three-second budget, up to three redirects, a 5 MB limit
  and no cookies. A page that needs Chromium uses the same proxy. The
  service reads what has loaded within 6.5 seconds, inside the eight-second
  page deadline. Repair and briefing page reads use the separate browser service
  and wait for the page to settle.
- **Evidence.** With `TUBER_SEARCH_EVIDENCE=excerpts` (default), up to three
  tool-free reader calls each receive up to 8 KiB, including numbered
  passages and publication dates as supplied by the page. The reader can
  choose numbered links from the article, main region or cleaned body. Code
  keeps claims with valid citations and checks figures against those
  passages, requires two pages for a disagreement, and writes all links and
  the publication day in New York and the retrieval date. With `metadata`, no model reads the
  page and the reply lists checked links.

Rerun `deploy/setup.sh` when installing the public browser service. Setup
checks a public page, refusal of the machine's own addresses, the repair
service's loopback boundary and cleanup after client disconnect.
`sudo -u tuber tuber-run search-check` tests the installed search key and
browser with three fixed public queries and two pages, even when search is
off. The queries count against the same budget. It exits 1 on failure and
is unavailable in a paid trial.

## The last 30 days

Send `/last30days <topic>` or ask in words, such as “What happened with Home
Assistant in the last 30 days?” The engine runs for owner-typed requests or
authorized source-free routines with a usable model, outside paid trials.
`TUBER_LAST30DAYS=off` disables it independently of Brave search. The
three-minute answer budget begins once the engine is free.

Setup installs the pinned [last30days engine](https://github.com/mvanhorn/last30days-skill)
under `/opt/tuber/last30days` when Python 3.12 or later is available. If setup
could not install it, rerun setup to try again. `tuber-last30@.service` has no
Tuber state and reaches six fixed public HTTPS hosts through its own proxy.
It reads Reddit through Arctic Shift, along with Hacker News, GitHub and Polymarket.
Tuber adds headlines and short excerpts from Google News and Bing News, plus
YouTube titles, views and top comments if Google is signed in. The engine
never receives the Google sign-in.

Setup's optional “xAI key for X posts” is stored in the root-only
`/etc/tuber-last30/xai-key` and loaded as a credential. Enter `none` to clear
it. Only the separate X-only engine run gets the key. It sends the key to
`api.x.ai` for one billable model search, with the engine's other model
calls disabled. The engine checks each returned X link and its ID-derived date against the window.
The words sent to the writer are xAI's reading of the posts. With no key or
with a slow or failed X request, the reply uses the other sources and says
X was not reached. TikTok is outside the source list.

Code screens the topic and makes the query from up to six content words.
One tool-free call sees only the topic and can name up to four Reddit
communities. A second tool-free call writes from at most 60 numbered items.
Code checks citations, figures and dates and supplies the links. If the writer
fails or no claims pass, the reply is a dated item list with the status of
each source. No other model setting is tried.
