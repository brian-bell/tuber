// What the engine's unit does with one request: starts a loopback listener that leads to the unit's one way out (the
// allowlist proxy's socket), then runs the engine's Python once, with a fixed environment that holds no key but, for the X-only run, the owner's xAI key, and
// hands back its JSON. The unit's own sandbox is the boundary; this only builds the command and keeps it to its limits.
// The one key the unit may hold is the owner's xAI key for X posts: it goes only to a second, X-only run of the engine,
// so the run that reads the other sources never has it and an X failure or delay cannot cost them their answer.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, createServer, type AddressInfo } from "node:net";
import { z } from "zod";
import { LAST30_LIMITS } from "./limits.js";

export const ENGINE_DIR = "/opt/tuber/last30days/engine";
export const PROXY_SOCKET = "/run/tuber-last30-net.sock";
const PYTHON = "/usr/bin/python3";
const SCRATCH = "/tmp/home";

export const request = z.object({
  topic: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} .'+#&_-]{0,199}$/u),
  subreddits: z.array(z.string().regex(/^[A-Za-z0-9_]{3,21}$/)).max(LAST30_LIMITS.communities),
});
export type Request = z.infer<typeof request>;

// The engine's own extras that need another program, a sign-in or a key stay off; its model calls are off.
const EXCLUDED = "youtube,podcasts,youtube_comments,tiktok,instagram,jobs,patents,yahoo_finance";

export function enginePlan(topic: string, subreddits: string[], only?: "x"): { plan: string; args: string[] } {
  const sources = only === "x" ? ["x"] : ["hackernews", "polymarket", "github", ...(subreddits.length > 0 ? ["reddit"] : [])];
  const plan = JSON.stringify({
    intent: "breaking_news",
    freshness_mode: "balanced_recent",
    cluster_mode: "story",
    subqueries: [{ label: "primary", search_query: topic, ranking_query: `What happened with ${topic} in the last 30 days?`, sources, weight: 1.0 }],
  });
  // "--" so that a topic is never read as an option.
  return { plan, args: ["-I", `${ENGINE_DIR}/scripts/last30days.py`, "--plan", "-", ...(subreddits.length > 0 && only !== "x" ? ["--subreddits", subreddits.join(",")] : []), "--emit=json", "--", topic] };
}

// An xAI key is a short run of letters, digits and dashes; anything else is read as no key rather than put in an environment.
const KEY_SHAPE = /^[A-Za-z0-9._-]{8,256}$/;

// The unit's credential, loaded by systemd from a root-owned file setup writes. An empty file means no key was entered.
export function readXKey(folder: string | undefined = process.env.CREDENTIALS_DIRECTORY): string | undefined {
  if (!folder) return undefined;
  try {
    const value = readFileSync(join(folder, "xai-key"), "utf8").trim();
    return KEY_SHAPE.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function engineEnv(proxyPort: number, xKey?: string): Record<string, string> {
  const proxy = `http://127.0.0.1:${proxyPort}`;
  return {
    // Pinned so that no other X route, each of which wants a sign-in or a program, is tried.
    ...(xKey ? { XAI_API_KEY: xKey, LAST30DAYS_X_BACKEND: "xai" } : {}),
    HOME: SCRATCH,
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    LAST30DAYS_ENGINE: "python",
    LAST30DAYS_REASONING_PROVIDER: "off",
    FROM_BROWSER: "off",
    LAST30DAYS_NO_STAR_PROMPT: "1",
    LAST30DAYS_MEMORY_DIR: "",
    DO_NOT_TRACK: "1",
    EXCLUDE_SOURCES: EXCLUDED,
  };
}

// Every connection to the loopback port is carried to the proxy's socket and nowhere else.
export async function bridge(socketPath: string): Promise<{ port: number; close(): void }> {
  const open = new Set<import("node:net").Socket>();
  const server = createServer((client) => {
    open.add(client);
    const upstream = connect(socketPath);
    open.add(upstream);
    for (const socket of [client, upstream]) {
      socket.on("error", () => {});
      socket.on("close", () => {
        open.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      for (const socket of open) socket.destroy();
      server.close();
    },
  };
}

export interface RunOptions {
  python?: string;
  proxySocket?: string;
  engineMs?: number;
  xMs?: number;
  // The xAI key; read from the unit's credential when not given.
  xKey?: string | null;
}

// What the X-only run came to: no key was entered, it answered, or it failed and why.
export type XReply = { state: "no-key" } | { state: "ok"; output: string } | { state: "failed"; error: string };
export type HostReply = { ok: true; output: string; x: XReply } | { ok: false; error: string };

type Run = { ok: true; output: string } | { ok: false; error: string };

function spawnEngine(python: string, args: string[], env: Record<string, string>, plan: string, ms: number): Promise<Run> {
  return new Promise<Run>((resolve) => {
    const child = spawn(python, args, { env, cwd: SCRATCH, stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (reply: Run) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "the engine ran out of time" }), ms);
    child.on("error", () => finish({ ok: false, error: "the engine could not be started" }));
    child.stdin.on("error", () => {});
    child.stdin.end(plan);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LAST30_LIMITS.engineAnswerBytes) return finish({ ok: false, error: "the engine's answer is too large" });
      out.push(chunk);
    });
    child.on("close", (code) => finish(code === 0 ? { ok: true, output: Buffer.concat(out).toString("utf8") } : { ok: false, error: `the engine failed (exit ${code})` }));
  });
}

export async function runEngine(raw: unknown, options: RunOptions = {}): Promise<HostReply> {
  const parsed = request.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "the request is not a topic and its communities" };
  const python = options.python ?? PYTHON;
  const xKey = options.xKey === undefined ? readXKey() : (options.xKey ?? undefined);
  mkdirSync(SCRATCH, { recursive: true });
  const link = await bridge(options.proxySocket ?? PROXY_SOCKET);
  try {
    const main = enginePlan(parsed.data.topic, parsed.data.subreddits);
    const x = enginePlan(parsed.data.topic, [], "x");
    const [mainRun, xRun] = await Promise.all([
      spawnEngine(python, main.args, engineEnv(link.port), main.plan, options.engineMs ?? LAST30_LIMITS.engineMs),
      xKey ? spawnEngine(python, x.args, engineEnv(link.port, xKey), x.plan, options.xMs ?? LAST30_LIMITS.xMs) : Promise.resolve(undefined),
    ]);
    if (!mainRun.ok) return mainRun;
    const xReply: XReply = !xRun ? { state: "no-key" } : xRun.ok ? { state: "ok", output: xRun.output } : { state: "failed", error: xRun.error };
    return { ok: true, output: mainRun.output, x: xReply };
  } finally {
    link.close();
  }
}
