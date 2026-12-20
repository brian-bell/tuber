// The client of the 30-day engine's own unit (deploy/systemd/tuber-last30@.service). The engine is the last30days
// skill's Python at one pinned commit; it runs there with no key but the owner's xAI key for X posts, none of Tuber's files and no network of its own.
// What comes back is data: only its JSON of schema version 1.x is read, and only items whose link is https and whose
// date is inside the window are kept, so nothing the engine says reaches a model unchecked.
import { connect } from "node:net";
import { z } from "zod";
import { DAY_MS, LAST30_LIMITS } from "./limits.js";
import type { Found, SourceId, SourceNote } from "./types.js";

export interface EngineRequest {
  topic: string;
  // Reddit communities, each a valid name; none means Reddit is not asked.
  subreddits: string[];
}

export interface EngineResult {
  found: Found[];
  notes: SourceNote[];
}

export type RunEngine = (request: EngineRequest, signal: AbortSignal) => Promise<EngineResult>;

export class EngineNotInstalled extends Error {
  constructor() {
    super("the 30-day engine is not installed yet; run deploy/setup.sh");
  }
}

const SOURCES: SourceId[] = ["reddit", "hackernews", "github", "polymarket"];
// X comes from its own run of the engine, read the same way.
const X_SOURCES: SourceId[] = ["x"];

const item = z.object({
  source: z.string(),
  title: z.string(),
  url: z.string(),
  published_at: z.string().optional().nullable(),
  summary: z.string().optional().nullable(),
  relevance_score: z.number().optional().nullable(),
  engagement: z.record(z.string(), z.unknown()).optional().nullable(),
});
const output = z.object({
  schema_version: z.string(),
  results: z.array(z.unknown()),
  source_status: z.record(z.string(), z.string()).default({}),
});

const clean = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

function engagement(values: Record<string, unknown> | null | undefined): string {
  const names: Record<string, string> = { points: "points", score: "points", comments: "comments", num_comments: "comments", reactions: "reactions", likes: "likes", reposts: "reposts", replies: "replies", quotes: "quotes", volume: "volume (USD)", liquidity: "liquidity (USD)" };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [key, label] of Object.entries(names)) {
    const value = values?.[key];
    if (typeof value !== "number" || !Number.isFinite(value) || seen.has(label)) continue;
    seen.add(label);
    out.push(`${Math.round(value).toLocaleString("en-US")} ${label}`);
  }
  return out.join(", ");
}

// The engine's day-only dates are read at noon UTC, so no time zone puts one outside its own day.
function dateOf(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const at = /^\d{4}-\d\d-\d\d$/.test(value) ? Date.parse(`${value}T12:00:00Z`) : Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

export function parseEngineOutput(text: string, now: number, sources: SourceId[] = SOURCES): EngineResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("the engine's answer was not JSON");
  }
  const parsed = output.safeParse(value);
  if (!parsed.success || !/^1\.\d+/.test(parsed.data.schema_version)) throw new Error("the engine's answer is not in the schema version this release reads");
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of parsed.data.results.entries()) {
    const row = item.safeParse(raw);
    if (!row.success || !sources.includes(row.data.source as SourceId)) continue;
    const at = dateOf(row.data.published_at);
    let url: URL;
    try {
      url = new URL(row.data.url);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || at === undefined || at > now + DAY_MS || at < now - LAST30_LIMITS.windowDays * DAY_MS) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const title = clean(row.data.title, 200);
    if (!title) continue;
    const facts = engagement(row.data.engagement);
    const said = clean(row.data.summary ?? "", 400);
    found.push({
      source: row.data.source as SourceId,
      title,
      url: url.href,
      date: new Date(at).toISOString(),
      text: [said === title ? "" : said, facts].filter(Boolean).join(" | "),
      rank: row.data.relevance_score ?? -index,
    });
  }
  // A source reads as reached when the engine said it answered, and as empty when it said so.
  const notes: SourceNote[] = sources.map((source) => {
    const count = found.filter((one) => one.source === source).length;
    const status = parsed.data.source_status[source];
    if (count > 0) return { source, state: "read", count };
    if (status === undefined || status === "ok" || status === "no-results") return { source, state: "empty", count };
    return { source, state: "not-reached", count, why: source === "x" && status === "auth-failed" ? "xAI refused the key" : status };
  });
  return { found, notes };
}

interface HostReply {
  ok: boolean;
  output?: string;
  error?: string;
  x?: { state?: string; output?: string; error?: string };
}

// The X run's own answer as a note and its posts. Whatever goes wrong here costs only X, never the other sources.
function readX(reply: HostReply["x"], now: number): EngineResult {
  const lost = (why: string): EngineResult => ({ found: [], notes: [{ source: "x", state: "not-reached", count: 0, why }] });
  if (!reply || reply.state === "no-key") return lost("no xAI key is set");
  if (reply.state !== "ok" || typeof reply.output !== "string") return lost(`the search failed: ${(reply.error ?? "it failed").slice(0, 80)}`);
  try {
    return parseEngineOutput(reply.output, now, X_SOURCES);
  } catch (err) {
    return lost(err instanceof Error ? err.message.slice(0, 80) : "its answer could not be read");
  }
}

// One connection carries one request; the unit ends with it. Closing the connection stops the engine.
export function engineClient(socketPath: string, now: () => number): RunEngine {
  return (request, signal) =>
    new Promise<EngineResult>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const socket = connect(socketPath, () => socket.end(JSON.stringify(request)));
      const timer = setTimeout(() => socket.destroy(new Error("the engine did not answer in time")), LAST30_LIMITS.engineWaitMs);
      const stop = () => socket.destroy(new Error("stopped"));
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > LAST30_LIMITS.engineAnswerBytes + 1024) socket.destroy(new Error("the engine's answer is too large"));
        else chunks.push(chunk);
      });
      socket.on("error", (err: NodeJS.ErrnoException) => reject(["ENOENT", "ECONNREFUSED", "EACCES"].includes(err.code ?? "") ? new EngineNotInstalled() : err));
      socket.on("close", () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        let reply: HostReply;
        try {
          reply = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HostReply;
        } catch {
          return reject(new Error("the engine stopped without an answer"));
        }
        if (!reply.ok || typeof reply.output !== "string") return reject(new Error(reply.error ?? "the engine failed"));
        try {
          const at = now();
          const main = parseEngineOutput(reply.output, at);
          const x = readX(reply.x, at);
          resolve({ found: [...main.found, ...x.found], notes: [...main.notes, ...x.notes] });
        } catch (err) {
          reject(err);
        }
      });
    });
}
