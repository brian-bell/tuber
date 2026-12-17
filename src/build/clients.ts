import { connect } from "node:net";
import { REPLY, type LauncherReply, type LauncherRequest } from "./claude.js";
import { BUILD_LIMITS } from "./limits.js";
import { CHECK_REPLY, editsBytes, type CheckReply, type Checker } from "./check.js";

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

// One check over the check service's socket. As with the launcher, the connection
// stays open while the check runs and destroying it ends the guest.
export function socketChecker(socketPath: string, timeoutMs: number): Checker {
  const unavailable = (message: string): CheckReply => ({ ok: false, message });
  return (edits, signal) =>
    new Promise<CheckReply>((resolve) => {
      if (signal.aborted) return resolve(unavailable("cancelled"));
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (reply: CheckReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        socket.destroy();
        resolve(reply);
      };
      const abort = () => finish(unavailable("cancelled"));
      const socket = connect(socketPath, () => socket.write(`${editsBytes(edits)}\n`));
      // The service's own limit comes first; this is for one that never answers.
      const timer = setTimeout(() => finish(unavailable("the offline check did not answer")), timeoutMs);
      signal.addEventListener("abort", abort, { once: true });
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 200_000) return finish(unavailable("the offline check's answer is too large"));
        chunks.push(chunk);
      });
      socket.on("error", () => finish(unavailable("the offline check is not installed or failed")));
      socket.on("close", () => {
        // Only a whole line is an answer: a connection cut short is not one.
        const text = Buffer.concat(chunks).toString("utf8");
        if (!text.endsWith("\n")) return finish(unavailable("the offline check ended without an answer"));
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return finish(unavailable("the offline check ended without an answer"));
        }
        const reply = CHECK_REPLY.safeParse(json);
        finish(reply.success ? reply.data : unavailable("the offline check gave an answer that is not a reply"));
      });
    });
}
