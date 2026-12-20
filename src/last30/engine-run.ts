// What the engine's unit does with one request: starts a loopback listener that leads to the unit's one way out (the
// allowlist proxy's socket), then runs the engine's Python once, with a fixed environment that holds no key, and
// hands back its JSON. The unit's own sandbox is the boundary; this only builds the command and keeps it to its limits.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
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

export function enginePlan(topic: string, subreddits: string[]): { plan: string; args: string[] } {
  const sources = ["hackernews", "polymarket", "github", ...(subreddits.length > 0 ? ["reddit"] : [])];
  const plan = JSON.stringify({
    intent: "breaking_news",
    freshness_mode: "balanced_recent",
    cluster_mode: "story",
    subqueries: [{ label: "primary", search_query: topic, ranking_query: `What happened with ${topic} in the last 30 days?`, sources, weight: 1.0 }],
  });
  // "--" so that a topic is never read as an option.
  return { plan, args: ["-I", `${ENGINE_DIR}/scripts/last30days.py`, "--plan", "-", ...(subreddits.length > 0 ? ["--subreddits", subreddits.join(",")] : []), "--emit=json", "--", topic] };
}

export function engineEnv(proxyPort: number): Record<string, string> {
  const proxy = `http://127.0.0.1:${proxyPort}`;
  return {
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
}

export type HostReply = { ok: true; output: string } | { ok: false; error: string };

export async function runEngine(raw: unknown, options: RunOptions = {}): Promise<HostReply> {
  const parsed = request.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "the request is not a topic and its communities" };
  const { plan, args } = enginePlan(parsed.data.topic, parsed.data.subreddits);
  mkdirSync(SCRATCH, { recursive: true });
  const link = await bridge(options.proxySocket ?? PROXY_SOCKET);
  try {
    return await new Promise<HostReply>((resolve) => {
      const child = spawn(options.python ?? PYTHON, args, { env: engineEnv(link.port), cwd: SCRATCH, stdio: ["pipe", "pipe", "ignore"] });
      const out: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (reply: HostReply) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ ok: false, error: "the engine ran out of time" }), options.engineMs ?? LAST30_LIMITS.engineMs);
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
  } finally {
    link.close();
  }
}
