import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  // An answer counts only after Claude Code said how it signed in.
  private signedIn = false;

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
        } else if (event.subtype === "init") {
          this.signedIn = true;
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
        this.verdict = !this.signedIn && event.is_error !== true ? stop("apikey", "Claude Code did not say how it signed in") : judgeResult(event);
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
  // The root-owned file that verifies paid overage off; see overageVerified.
  markFile: string;
  now?: () => number;
  environment?: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

// The gate on every unattended call. Claude Code tells of paid overage only once
// a call is under way, which is too late to be the only guard, and Tuber cannot
// read the account's settings, so no call is made unless a file the launcher
// cannot write says that paid overage was confirmed off for this Claude Code
// version and this exact subscription token. It reads
// "<version> <sha256 of the token> <expiry in ms>": a different version, a
// replaced token or a lapsed expiry reads as unverified, so a setting changed
// later cannot stay trusted for long. Without a token there is no credential to
// name, so unattended use stays off. Only the rollout writes the file, as root,
// outside the launcher's home, and renews it after each confirmation.
export const OVERAGE_VALID_MS = 24 * 60 * 60_000;

export function overageMark(token: string, expiresAt: number): string {
  return `${CLAUDE_VERSION} ${createHash("sha256").update(token).digest("hex")} ${expiresAt}`;
}

export function overageVerified(markFile: string, token: string | undefined, now: number): boolean {
  if (!token) return false;
  try {
    const [version, digest, expiry] = readFileSync(markFile, "utf8").trim().split(" ");
    const until = Number(expiry);
    return `${version} ${digest}` === overageMark(token, 0).split(" ").slice(0, 2).join(" ") && Number.isFinite(until) && now < until && until - now <= OVERAGE_VALID_MS;
  } catch {
    return false;
  }
}

interface Waited {
  text: string;
  code: number | null;
  failed: boolean;
  overflow: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// The one way a Claude Code process is waited on: a spawn that fails, an output
// past its cap, a deadline and a cancellation each end it, and it resolves only
// when the process has gone.
function waitFor(
  child: ChildProcess,
  options: { limit: number; timeoutMs: number; signal: AbortSignal; onLine?: (line: string) => void; stop?: () => boolean },
): Promise<Waited> {
  return new Promise((resolve) => {
    const out: Waited = { text: "", code: null, failed: false, overflow: false, timedOut: false, aborted: false };
    let rest = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      resolve(out);
    };
    const timer = setTimeout(() => {
      out.timedOut = true;
      killGroup(child);
    }, options.timeoutMs);
    const abort = () => {
      out.aborted = true;
      killGroup(child);
    };
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => {
      out.failed = true;
      if (child.pid === undefined) finish();
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      if (out.overflow) return;
      out.text += chunk;
      if (out.text.length > options.limit) {
        out.overflow = true;
        out.text = "";
        killGroup(child);
        return;
      }
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const line of lines) options.onLine?.(line);
      if (options.stop?.()) killGroup(child);
    });
    child.on("close", (code) => {
      out.code = code;
      if (rest && !out.overflow) options.onLine?.(rest);
      finish();
    });
  });
}

export async function runClaude(request: LauncherRequest, options: RunOptions): Promise<LauncherReply> {
  const environment = options.environment ?? process.env;
  const foreign = foreignVariables(environment);
  if (foreign.length > 0) return stop("apikey", `the launcher's environment holds ${foreign[0]}, which could change how Claude Code signs in`);
  if (!overageVerified(options.markFile, options.token, (options.now ?? Date.now)())) {
    return stop("overage", "paid overage has not been verified off for this subscription token, so no unattended call is made");
  }
  const env = claudeEnv(options.home, options.token);
  // Claude Code's version, which must be the pinned one before anything is sent.
  const probe = spawn(options.bin, ["--version"], { env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const probed = await waitFor(probe, { limit: 200, timeoutMs: 10_000, signal: options.signal });
  if (options.signal.aborted) return stop("cancelled", "cancelled");
  if (probed.failed || probed.timedOut || probed.code !== 0) return stop("failed", "Claude Code could not be started");
  if (!probed.text.trim().startsWith(`${CLAUDE_VERSION} `)) return stop("version", `Claude Code ${CLAUDE_VERSION} is the only version run`);

  // An empty folder of its own: nothing of the launcher's is the working directory.
  const cwd = mkdtempSync(join(tmpdir(), "tuber-claude-"));
  try {
    const child = spawn(options.bin, claudeArgs(request.schema), { env, cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const judge = new StreamJudge();
    child.stderr!.resume();
    child.stdin!.on("error", () => {});
    child.stdin!.end(request.prompt);
    const waited = await waitFor(child, {
      limit: BUILD_LIMITS.answerBytes * 4,
      timeoutMs: request.timeoutMs,
      signal: options.signal,
      onLine: (line) => judge.push(line),
      stop: () => judge.verdict !== undefined,
    });
    if (waited.aborted) return stop("cancelled", "cancelled");
    if (waited.timedOut) return stop("timeout", "the call ran out of time");
    if (judge.verdict) return judge.verdict;
    if (waited.failed) return stop("failed", "Claude Code could not be started");
    if (waited.overflow) return stop("failed", "Claude Code gave too much output");
    return stop("failed", "Claude Code ended without an answer");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
