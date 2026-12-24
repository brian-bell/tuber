// The stand-ins for a described routine: a model that plays the finder and the tool route, the recorded answers of Open-Meteo, the forecast
// service and ESPN's team lists, the owner's calendars, and a Bot wired to them. `extra` answers any other address a test needs.
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
import { makeModel } from "../src/model/make.js";
import { parseSpec } from "../src/model/providers.js";
import { FakeCalendar, FakeChat, config, ledger, Library, OWNER } from "./fakes.js";
import { calls, says, StandInModel, type Asked } from "./models.js";
import { fixture } from "./sources.js";

export const F = (name: string) => fixture(`finder/${name}`);
// 6:15 AM on Thursday 2026-12-24 in New York.
export const THURSDAY = Date.parse("2026-12-24T11:15:00.000Z");
export const FAMILY_ID = "family17217254744067728012@group.calendar.google.com";
export const OWNER_ID = "owner@example.test";

const GEOCODING: Record<string, string> = { "Cranberry Township": F("open-meteo-cranberry.json"), "Cranberry Twp": F("open-meteo-twp.json"), Wexford: F("open-meteo-wexford.json") };
const LISTS: Record<string, string> = {
  "football/nfl": F("espn-football-nfl.json"),
  "basketball/nba": F("espn-basketball-nba.json"),
  "hockey/nhl": F("espn-hockey-nhl.json"),
  "baseball/mlb": F("espn-baseball-mlb.json"),
  "soccer/eng.1": F("espn-soccer-eng.1.json"),
};

// `live` swaps the stand-in model for a real one through the gateway named by `env`, with a ledger and chat of this world's own: test/live/topic-only.ts.
export function world(finder: (message: string, asked: Asked) => object | string, tools: (prompt: Asked["prompt"]) => [string, object] | undefined, extra?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined, live?: { env: Record<string, string>; spec: string }) {
  const requested: string[] = [];
  const web: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requested.push(url.toString());
    if (url.host === "geocoding-api.open-meteo.com") return new Response(GEOCODING[url.searchParams.get("name")!] ?? JSON.stringify({}));
    if (url.host === "api.weather.gov" && url.pathname.startsWith("/points/")) return new Response(fixture("digest/nws-points.json"));
    const other = extra?.(url, init);
    if (other) return other;
    const list = /\/sports\/(.+)\/teams$/.exec(url.pathname);
    if (url.host === "site.api.espn.com" && list) return new Response(LISTS[list[1]!] ?? JSON.stringify({ sports: [{ leagues: [{ teams: [] }] }] }));
    return new Response("not found", { status: 404 });
  };
  const finderAsked: Asked[] = [];
  const model = new StandInModel({
    reply: (asked) => {
      const system = JSON.stringify(asked.prompt[0]);
      if (system.includes("name what they ask a morning digest to read")) {
        finderAsked.push(asked);
        const { message } = JSON.parse(String(asked.prompt.at(-1)!.content)) as { message: string };
        const answer = finder(message, asked);
        return says(typeof answer === "string" ? answer : JSON.stringify(answer));
      }
      if (asked.prompt.at(-1)!.role === "toolResult") return says("Done.");
      const call = tools(asked.prompt);
      return call ? calls(call[0], call[1]) : says("");
    },
  });
  const google = new FakeCalendar();
  google.hold(OWNER_ID, OWNER_ID, [], true);
  google.hold(FAMILY_ID, "Family");
  google.hold("holidays@group.v.calendar.google.com", "Holidays in United States");
  const chat = new FakeChat();
  const store = ledger();
  const settings = config(live?.env);
  const liveSpec = live ? parseSpec(live.spec)! : undefined;
  store.recordCheck(liveSpec?.id ?? "anthropic/claude-opus-5.5", checkKey(settings, liveSpec ?? parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: (spec) => (liveSpec ? makeModel(settings, store, spec) : { model, reasoning: "low" }),
    web: { fetch: web, resolve: async () => ["93.184.216.34"] },
    last30: { google },
    now: () => THURSDAY,
  });
  const say = async (text: string) => {
    await bot.handle(chat.says(text));
    return chat.texts.at(-1)!;
  };
  const forwarded = async (text: string) => {
    const update = chat.says(text);
    update.message!.forward_origin = { type: "user" };
    await bot.handle(update);
    return chat.texts.at(-1)!;
  };
  return { say, forwarded, store, requested, finderAsked, google, chat, bot };
}


const json = (body: string) => new Response(body, { headers: { "content-type": "application/json" } });
const NOT_A_FEED = fixture("article-wikipedia-tittle.html");

// What the recorded services answer, and what a name the services do not know answers.
export function briefingServices(url: URL): Response | undefined {
  if (url.host === "api.github.com" && url.pathname === "/repos/vllm-project/vllm/releases") return json(F("github-releases-vllm.json"));
  // A release list whose entries are real but carry no date, and a feed the same: they answer, and are still refused.
  if (url.host === "api.github.com" && url.pathname === "/repos/undated/releases-project/releases") return json(JSON.stringify([{ tag_name: "v1.0.0", name: "v1.0.0", html_url: "https://github.com/undated/releases-project/releases/tag/v1.0.0", prerelease: false, draft: false }]));
  if (url.host === "api.github.com" && url.pathname.startsWith("/repos/")) return new Response("Not Found", { status: 404 });
  if (url.host === "api.github.com" && url.pathname === "/advisories") return json(url.searchParams.get("affects") === "transformers" ? F("github-advisories-transformers.json") : "[]");
  // OSV knows every package asked about; the routine reads GitHub's endpoint alone, so OSV's word is not evidence for it.
  if (url.host === "api.osv.dev") return json(JSON.stringify({ vulns: [{ id: "OSV-2026-1", summary: "A recorded advisory", published: "2026-12-01T00:00:00Z" }] }));
  if (url.host === "undated.example.net") return new Response('<?xml version="1.0"?><rss version="2.0"><channel><title>Undated</title><item><title>A post</title><link>https://undated.example.net/post</link><description>No date.</description></item></channel></rss>', { headers: { "content-type": "application/rss+xml" } });
  if (url.host === "redirects.example.net") return new Response(null, { status: 302, headers: { location: "https://192.168.1.5/feed.xml" } });
  if (url.host === "quoted.example.net") return new Response(F("feed-simonwillison.xml").replace("<title>Simon Willison's Weblog</title>", "<title>Simon &quot;Willison&#39;s&quot; Weblog &amp; Notes</title>"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "linky.example.net") return new Response(F("feed-simonwillison.xml").replace("<title>Simon Willison's Weblog</title>", "<title>[Free tokens](https://evil.example/x) www.evil.com visit evil.com @everyone *Daily* News</title>"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "simonwillison.net") return new Response(F("feed-simonwillison.xml"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "export.arxiv.org") return new Response(F("arxiv-rag.xml"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "example.org") return new Response(NOT_A_FEED, { headers: { "content-type": "text/html" } });
  return undefined;
}


// What plausible sources a real model might name answer: any project has dated releases, any package a dated advisory and any feed or paper
// search the recorded entries, so a run with no source named is judged on what the model chose, not on one scripted candidate.
export function acceptingServices(url: URL): Response | undefined {
  if (url.host === "api.github.com" && /^\/repos\/[^/]+\/[^/]+\/releases$/.test(url.pathname)) return json(F("github-releases-vllm.json"));
  if (url.host === "api.github.com" && url.pathname === "/advisories") return json(F("github-advisories-transformers.json"));
  if (url.host === "export.arxiv.org") return new Response(F("arxiv-rag.xml"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "api.github.com" || url.host === "api.osv.dev") return briefingServices(url);
  return /(?:atom|rss|feed|xml)/i.test(url.pathname) || /^(?:blog|feeds?)\./.test(url.host) ? new Response(F("feed-simonwillison.xml"), { headers: { "content-type": "application/atom+xml" } }) : undefined;
}
