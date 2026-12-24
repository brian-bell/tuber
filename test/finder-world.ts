// The stand-ins for a described routine: a model that plays the finder and the tool route, the recorded answers of Open-Meteo, the forecast
// service and ESPN's team lists, the owner's calendars, and a Bot wired to them. `extra` answers any other address a test needs.
import { Bot } from "../src/bot.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { checkKey } from "../src/model/checks.js";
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

export function world(finder: (message: string, asked: Asked) => object | string, tools: (prompt: Asked["prompt"]) => [string, object] | undefined, extra?: (url: URL) => Response | undefined) {
  const requested: string[] = [];
  const web: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requested.push(url.toString());
    if (url.host === "geocoding-api.open-meteo.com") return new Response(GEOCODING[url.searchParams.get("name")!] ?? JSON.stringify({}));
    if (url.host === "api.weather.gov" && url.pathname.startsWith("/points/")) return new Response(fixture("digest/nws-points.json"));
    const other = extra?.(url);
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
  const settings = config();
  store.recordCheck("anthropic/claude-opus-5.5", checkKey(settings, parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const library = new Library();
  const bot = new Bot({
    config: settings,
    chat,
    client: library,
    importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }),
    gate: new DeleteGate(library, store, settings.readingLiteUrl),
    ledger: store,
    ownerId: OWNER,
    modelFor: () => ({ model, reasoning: "low" }),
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

