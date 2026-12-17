import { REPLY, type LauncherReply, type LauncherRequest } from "./claude.js";
import { BUILD_LIMITS, SERVICE_HOLD_MS } from "./limits.js";
import { exchange, type TeardownHold } from "./wire.js";
import { CHECK_REPLY, editsBytes, type CheckReply, type Checker } from "./check.js";

// Tuber's side of the two services a build uses. Neither is trusted: the
// launcher spoke to a model and the check ran generated code.

export type Launcher = (request: LauncherRequest, signal: AbortSignal) => Promise<LauncherReply>;

const failed = (message: string): LauncherReply => ({ ok: false, stop: "failed", message });

// One call over the launcher's socket. The connection stays open while the call
// runs; leaving it is how a cancelled call is ended, and the call is over for
// Tuber only when the launcher has ended it.
export function socketLauncher(socketPath: string, hold?: TeardownHold): Launcher {
  return async (request, signal) => {
    // The launcher's own limit comes first; the extra time is for one that never answers.
    const wire = await exchange(socketPath, JSON.stringify(request), { limit: BUILD_LIMITS.answerBytes + 4096, timeoutMs: request.timeoutMs + 15_000, signal, ...(hold ? { hold: { on: hold, ms: SERVICE_HOLD_MS.launcher } } : {}) });
    if (wire.kind === "cancelled") return { ok: false, stop: "cancelled", message: "cancelled" };
    if (wire.kind === "timeout") return { ok: false, stop: "timeout", message: "the launcher did not answer" };
    if (wire.kind === "failed") {
      if (wire.reason === "missing") return failed("the Claude launcher is not installed");
      if (wire.reason === "too-large") return failed("the launcher's answer is too large");
      return failed(wire.reason === "unterminated" ? "the launcher ended without an answer" : "the Claude launcher failed");
    }
    let json: unknown;
    try {
      json = JSON.parse(wire.line);
    } catch {
      return failed("the launcher ended without an answer");
    }
    const reply = REPLY.safeParse(json);
    return reply.success ? reply.data : failed("the launcher gave an answer that is not a reply");
  };
}

// One check over the check service's socket, the same way: the check is over for
// Tuber only when its guest has stopped and its input is gone.
export function socketChecker(socketPath: string, timeoutMs: number, hold?: TeardownHold): Checker {
  const unavailable = (message: string): CheckReply => ({ ok: false, message });
  return async (edits, signal) => {
    const wire = await exchange(socketPath, editsBytes(edits), { limit: 200_000, timeoutMs, signal, ...(hold ? { hold: { on: hold, ms: SERVICE_HOLD_MS.check } } : {}) });
    if (wire.kind === "cancelled") return unavailable("cancelled");
    if (wire.kind === "timeout") return unavailable("the offline check did not answer");
    if (wire.kind === "failed") {
      if (wire.reason === "too-large") return unavailable("the offline check's answer is too large");
      return unavailable(wire.reason === "unterminated" ? "the offline check ended without an answer" : "the offline check is not installed or failed");
    }
    let json: unknown;
    try {
      json = JSON.parse(wire.line);
    } catch {
      return unavailable("the offline check ended without an answer");
    }
    const reply = CHECK_REPLY.safeParse(json);
    return reply.success ? reply.data : unavailable("the offline check gave an answer that is not a reply");
  };
}
