import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BUILD_LIMITS, CLAUDE_VERSION } from "./limits.js";

// The launcher's side of a Claude call. It runs as an account of its own
// (deploy/systemd/tuber-claude@.service), the only place the owner's Claude
// sign-in exists. Tuber, the model's tools and the offline check never hold it.

export const STOPS = ["quota", "overage", "auth", "apikey", "version", "timeout", "cancelled", "failed"] as const;
export type Stop = (typeof STOPS)[number];

export const REQUEST = z.strictObject({
  prompt: z.string().min(1).max(BUILD_LIMITS.promptBytes),
  schema: z.record(z.string(), z.unknown()),
  timeoutMs: z.number().int().min(1_000).max(BUILD_LIMITS.wallMs),
});
export type LauncherRequest = z.infer<typeof REQUEST>;

export const REPLY = z.union([
  z.strictObject({ ok: z.literal(true), output: z.unknown() }),
  z.strictObject({ ok: z.literal(false), stop: z.enum(STOPS), message: z.string().max(300) }),
]);
export type LauncherReply = z.infer<typeof REPLY>;

const stop = (kind: Stop, message: string): LauncherReply => ({ ok: false, stop: kind, message: message.slice(0, 300) });

// Restricted print mode with everything that could act or inherit turned off:
// no built-in tool, no MCP server, no setting file, hook, plugin, skill or
// saved session. The prompt goes in on standard input, not in the argument list.
export function claudeArgs(schema: unknown): string[] {
  return [
    "--print",
    "--output-format", "stream-json",
    "--verbose",
    "--safe-mode",
    "--restricted",
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--json-schema", JSON.stringify(schema),
  ];
}

// Variables that point Claude Code at an API key, another provider, a gateway or
// a login of someone else's. None may reach the launcher: a subscription
// session that quietly became paid API use is the failure this route must not have.
const FOREIGN = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH|AWS_|GOOGLE_|CLOUD_ML_|VERTEX_|AZURE_|OPENAI_|XAI_|GEMINI_|GITHUB_|GH_|TUBER_|TELEGRAM_|HTTPS?_PROXY$|ALL_PROXY$|NODE_OPTIONS$)/i;

export function foreignVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((name) => FOREIGN.test(name));
}

// What Claude Code is started with: its own home and nothing else of ours.
export function claudeEnv(home: string, token: string | undefined): NodeJS.ProcessEnv {
  return {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
  };
}

// Judges Claude Code's stream-json output one line at a time. It stops at the
// first sign that the call is leaving the subscription or the allowance.
export class StreamJudge {
  verdict: LauncherReply | undefined;

  push(line: string): void {
    if (this.verdict || !line.trim()) return;
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    switch (event.type) {
      case "system":
        // Only a signed-in subscription session is used; a key source of any
        // other kind, or none said, is refused.
        if (event.subtype === "init" && event.apiKeySource !== "oauth" && event.apiKeySource !== "none") {
          this.verdict = stop("apikey", "Claude Code is not using the subscription sign-in");
        }
        return;
      case "rate_limit_event": {
        const info = event.rate_limit_info as Record<string, unknown> | undefined;
        if (info?.isUsingOverage === true) this.verdict = stop("overage", "the call would use paid overage");
        else if (info?.status === "rejected") this.verdict = stop("quota", "the plan allowance is used up");
        return;
      }
      case "assistant": {
        const error = event.error;
        if (error === "authentication_failed") this.verdict = stop("auth", "Claude Code is not signed in");
        else if (error === "rate_limit") this.verdict = stop("quota", "the plan allowance is used up");
        else if (error === "billing_error") this.verdict = stop("overage", "Claude Code reports a billing problem");
        return;
      }
      case "result":
        this.verdict = judgeResult(event);
        return;
    }
  }
}

function judgeResult(event: Record<string, unknown>): LauncherReply {
  const text = typeof event.result === "string" ? event.result : "";
  if (event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success")) {
    if (/limit reached|usage limit|rate.?limit|quota|out of (extra )?usage/i.test(text)) return stop("quota", "the plan allowance is used up");
    if (/log ?in|sign ?in|authenticat|invalid api key|oauth|credential|token (has )?expired|unauthori[sz]ed/i.test(text)) {
      return stop("auth", "Claude Code is not signed in");
    }
    return stop("failed", "Claude Code ended with an error");
  }
  if (event.structured_output === undefined || event.structured_output === null) return stop("failed", "Claude Code gave no structured answer");
  return { ok: true, output: event.structured_output };
}

export interface RunOptions {
  bin: string;
  // The launcher's own home, which holds Claude Code's sign-in.
  home: string;
  token?: string | undefined;
  environment?: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

function collect(child: ChildProcess, limit: number, onLine?: (line: string) => void): Promise<{ text: string; over: boolean }> {
  return new Promise((resolve) => {
    let text = "";
    let rest = "";
    let over = false;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (over) return;
      text += chunk;
      if (text.length > limit) {
        over = true;
        resolve({ text: "", over });
        return;
      }
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const line of lines) onLine?.(line);
    });
    child.on("close", () => {
      if (rest) onLine?.(rest);
      resolve({ text, over });
    });
  });
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// Claude Code's version, which must be the pinned one before anything is sent.
async function version(options: RunOptions, env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(options.bin, ["--version"], { env, stdio: ["ignore", "pipe", "ignore"] });
  const { text } = await collect(child, 200);
  return text.trim();
}

export async function runClaude(request: LauncherRequest, options: RunOptions): Promise<LauncherReply> {
  const environment = options.environment ?? process.env;
  const foreign = foreignVariables(environment);
  if (foreign.length > 0) return stop("apikey", `the launcher's environment holds ${foreign[0]}, which could change how Claude Code signs in`);
  const env = claudeEnv(options.home, options.token);
  try {
    if (!(await version(options, env)).startsWith(`${CLAUDE_VERSION} `)) return stop("version", `Claude Code ${CLAUDE_VERSION} is the only version run`);
  } catch {
    return stop("failed", "Claude Code could not be started");
  }
  if (options.signal.aborted) return stop("cancelled", "cancelled");

  // An empty folder of its own: nothing of the launcher's is the working directory.
  const cwd = mkdtempSync(join(tmpdir(), "tuber-claude-"));
  let timedOut = false;
  try {
    const child = spawn(options.bin, claudeArgs(request.schema), { env, cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const judge = new StreamJudge();
    const give = () => {
      if (judge.verdict) killGroup(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, request.timeoutMs);
    const abort = () => killGroup(child);
    options.signal.addEventListener("abort", abort, { once: true });
    child.stderr!.resume();
    child.stdin!.on("error", () => {});
    child.stdin!.end(request.prompt);
    const output = await collect(child, BUILD_LIMITS.answerBytes * 4, (line) => {
      judge.push(line);
      give();
    });
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    if (options.signal.aborted) return stop("cancelled", "cancelled");
    if (timedOut) return stop("timeout", "the call ran out of time");
    if (judge.verdict) return judge.verdict;
    if (output.over) return stop("failed", "Claude Code gave too much output");
    return stop("failed", "Claude Code ended without an answer");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
