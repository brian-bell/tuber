// One 30-day question for one owner message: the topic is made public by code, the engine, the two news feeds and
// YouTube are read side by side, one tool-free call writes from the numbered items, and code checks it and writes the
// links. Nothing is retried, no other provider is tried, and every source that fails is named in the answer.
import { etParts } from "../briefings/time.js";
import { stamp } from "../chat/context.js";
import { publicTopic } from "../research/query.js";
import type { GoogleCalls } from "../videos.js";
import { check, fitAnswer, fitList, prepare, type Reading } from "./answer.js";
import { EngineNotInstalled, type RunEngine } from "./engine.js";
import { LAST30_LIMITS } from "./limits.js";
import { COMMUNITY_INSTRUCTIONS, COMMUNITY_TOKENS, communitiesFrom, WRITER_INSTRUCTIONS, WRITER_TOKENS, writtenFrom, type Ask } from "./model.js";
import { readNews } from "./news.js";
import type { Found, SourceNote } from "./types.js";
import { readYouTube } from "./youtube.js";

export interface Last30Deps {
  // Absent when the engine is not installed; the caller says so before it starts.
  engine: RunEngine;
  ask: Ask;
  fetch: typeof fetch;
  google: GoogleCalls | undefined;
  now: () => number;
  // Shorter limits, for tests.
  totalMs?: number;
  // Characters the answer may take when it must go out as one message; absent, it is whole.
  room?: number;
}

export interface Last30Outcome {
  text: string;
  // The topic, titles, dates and links as code wrote them, kept in the conversation; never what a model said.
  facts: string[];
  // True only when the words are a written answer whose claims were checked against the items; a refusal or a bare list is not.
  answered: boolean;
  // False only when the answer could not be made to fit its room and the text is the notice saying so.
  fit?: boolean;
}

const message = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0]!.slice(0, 120) : "it failed");

async function communities(deps: Last30Deps, topic: string, signal: AbortSignal): Promise<{ names: string[]; why?: string }> {
  try {
    const names = communitiesFrom(await deps.ask(COMMUNITY_INSTRUCTIONS, `Topic: ${topic}`, COMMUNITY_TOKENS, AbortSignal.any([signal, AbortSignal.timeout(LAST30_LIMITS.communitiesMs)])));
    return names.length > 0 ? { names } : { names, why: "no community was named for the topic" };
  } catch (err) {
    if (signal.aborted) throw err;
    return { names: [], why: `no community could be named (${message(err)})` };
  }
}

async function engineStep(deps: Last30Deps, topic: string, signal: AbortSignal): Promise<{ found: Found[]; notes: SourceNote[] }> {
  const named = await communities(deps, topic, signal);
  try {
    const result = await deps.engine({ topic, subreddits: named.names }, signal);
    const notes = result.notes.map((note): SourceNote => (note.source === "reddit" && named.names.length === 0 ? { source: "reddit", state: "skipped", count: 0, why: named.why ?? "no community was named" } : note));
    return { found: result.found, notes };
  } catch (err) {
    if (signal.aborted) throw err;
    const why = err instanceof EngineNotInstalled ? "the engine is not installed" : `the engine failed: ${message(err)}`;
    return { found: [], notes: (["reddit", "hackernews", "github", "polymarket", "x"] as const).map((source) => ({ source, state: "not-reached", count: 0, why })) };
  }
}

export async function lastThirtyDays(deps: Last30Deps, text: string, signal: AbortSignal): Promise<Last30Outcome> {
  const asked = publicTopic(text);
  if ("refused" in asked) return { text: asked.refused, facts: [], answered: false };
  const topic = asked.query;
  const started = deps.now();
  const hardEnd = Date.now() + (deps.totalMs ?? LAST30_LIMITS.totalMs) - LAST30_LIMITS.replyMs;
  const [engine, news, youtube] = await Promise.all([engineStep(deps, topic, signal), readNews(topic, started, deps.fetch, signal).catch((err): Awaited<ReturnType<typeof readNews>> => {
    if (signal.aborted) throw err;
    return { found: [], note: { source: "news", state: "not-reached", count: 0, why: message(err) } };
  }), readYouTube(topic, started, deps.google)]);
  const found = [...engine.found, ...news.found, ...youtube.found];
  const notes = [...engine.notes, news.note, youtube.note];
  const now = deps.now();
  const head = `30-day research: "${topic}" (retrieved ${stamp(now)})`;
  // Each item's New York day, as the writer and the dated list give it. Not publishedDay: the engine and the feeds already move a
  // day-only date to noon UTC, so a stamp of midnight UTC here is a real 7 PM Eastern one.
  const listed = (items: Found[]) => items.slice(0, 7).map((one) => `"${one.title.slice(0, 120)}" (${etParts(new Date(one.date)).date}) ${one.url}`);

  if (found.length === 0) return { ...fitList(topic, found, notes, "Nothing came back for that topic.", deps.room), facts: [head], answered: false };
  const room = hardEnd - Date.now();
  const failure = (why: string) => ({ answered: false, ...fitList(topic, found, notes, why, deps.room), facts: [head, ...listed([...found].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)))] });
  if (room < 3_000) return failure("I ran out of time before the summary could be written.");

  const prepared = prepare(topic, found, now);
  let reading: Reading;
  try {
    const wrote = await deps.ask(WRITER_INSTRUCTIONS, prepared.prompt, WRITER_TOKENS, AbortSignal.any([signal, AbortSignal.timeout(Math.min(LAST30_LIMITS.writerMs, room))]));
    reading = check(writtenFrom(wrote), prepared.items);
  } catch (err) {
    if (signal.aborted) throw err;
    return failure(`The writer could not be used (${message(err)}).`);
  }
  if (!reading.lead && reading.claims.length === 0) return failure("Nothing the writer said held up against the items.");
  const cited = [...(reading.lead ? [reading.lead] : []), ...reading.claims].flatMap((claim) => claim.cites.map((n) => prepared.items[n - 1]!));
  return { answered: true, ...fitAnswer(topic, reading, notes, deps.room), facts: [head, ...listed([...new Map(cited.map((one) => [one.url, one])).values()])] };
}
