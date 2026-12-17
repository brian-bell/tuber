import { spawn } from "node:child_process";
import { connect } from "node:net";
import { z } from "zod";
import { redact } from "../log.js";
import { REPLY, type LauncherReply, type LauncherRequest } from "./claude.js";
import { BUILD_LIMITS } from "./limits.js";
import type { Edits } from "./edits.js";

// Tuber's side of the two services a build uses. Neither is trusted: the
// launcher spoke to a model and the check ran generated code.

export type Launcher = (request: LauncherRequest, signal: AbortSignal) => Promise<LauncherReply>;

const failed = (message: string): LauncherReply => ({ ok: false, stop: "failed", message });

// One call over the launcher's socket. The connection stays open while the call
// runs; destroying it is how a cancelled call is ended.
export function socketLauncher(socketPath: string): Launcher {
  return (request, signal) =>
    new Promise<LauncherReply>((resolve) => {
      if (signal.aborted) return resolve({ ok: false, stop: "cancelled", message: "cancelled" });
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (reply: LauncherReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        socket.destroy();
        resolve(reply);
      };
      const abort = () => finish({ ok: false, stop: "cancelled", message: "cancelled" });
      const socket = connect(socketPath, () => socket.write(`${JSON.stringify(request)}\n`));
      // The launcher's own limit comes first; this is for one that never answers.
      const timer = setTimeout(() => finish({ ok: false, stop: "timeout", message: "the launcher did not answer" }), request.timeoutMs + 15_000);
      signal.addEventListener("abort", abort, { once: true });
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > BUILD_LIMITS.answerBytes + 4096) return finish(failed("the launcher's answer is too large"));
        chunks.push(chunk);
      });
      socket.on("error", (err: NodeJS.ErrnoException) =>
        finish(failed(err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "EACCES" ? "the Claude launcher is not installed" : "the Claude launcher failed")),
      );
      socket.on("close", () => {
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return finish(failed("the launcher ended without an answer"));
        }
        const reply = REPLY.safeParse(json);
        finish(reply.success ? reply.data : failed("the launcher gave an answer that is not a reply"));
      });
    });
}

export interface CheckResult {
  passed: boolean;
  // Bounded and cleaned: all that may go back to the model.
  diagnostics: string;
}

export type Checker = (edits: Edits, signal: AbortSignal) => Promise<CheckResult>;

// Text from a check that ran generated code. It may hold anything, so it is
// reduced to printable text, stripped of the owner's registered secrets and of
// anything shaped like a credential, and cut short.
export function cleanDiagnostics(text: string): string {
  return redact(text)
    .replace(/[^\n\t\x20-\x7e]/g, "?")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[long token removed]")
    .replace(/(sk-ant-|ghp_|github_pat_|xox[abprs]-)\S*/g, "[credential removed]")
    .slice(0, BUILD_LIMITS.diagnosticChars);
}

const CHECK_ANSWER = z.strictObject({ passed: z.boolean(), diagnostics: z.string().max(100_000) });

// The check is a program of its own (deploy/build-vm-check): it takes the edits
// on standard input and answers with one JSON line. It starts with an empty
// environment, so no token or key of Tuber's is passed to it.
export function commandChecker(command: string, timeoutMs: number): Checker {
  return (edits, signal) =>
    new Promise<CheckResult>((resolve) => {
      const unavailable: CheckResult = { passed: false, diagnostics: "the offline check did not run" };
      if (signal.aborted) return resolve(unavailable);
      const child = spawn(command, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], detached: true });
      let out = "";
      let settled = false;
      const finish = (result: CheckResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", end);
        resolve(result);
      };
      const end = () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        finish(unavailable);
      };
      const timer = setTimeout(end, timeoutMs);
      signal.addEventListener("abort", end, { once: true });
      child.on("error", () => finish(unavailable));
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(edits));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
        if (out.length > 200_000) end();
      });
      child.on("close", () => {
        const line = out.trim().split("\n").pop() ?? "";
        try {
          const answer = CHECK_ANSWER.parse(JSON.parse(line));
          finish({ passed: answer.passed, diagnostics: cleanDiagnostics(answer.diagnostics) });
        } catch {
          finish({ passed: false, diagnostics: "the offline check gave no answer" });
        }
      });
    });
}
