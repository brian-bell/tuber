import { connect } from "node:net";
import { LIMITS } from "./schema.js";

// A skill's transform runs in a service of its own, never in this process:
// tuber-skill@.service gives each run a throwaway account, no network, none of the
// agent's files or sockets, and memory, task and time limits that the system
// enforces. When that service is not there, the transform does not run.

export type SandboxFailure = "timeout" | "output-too-large" | "failed";

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxFailure,
    message: string,
  ) {
    super(message);
  }
}

export type HostReply = { ok: true; output: string } | { ok: false; code: SandboxFailure; error: string };

// Takes the transform file with its types stripped, and the JSON input.
export type Transform = (code: string, input: unknown) => Promise<unknown>;

// The service gets its start, the transform its own limit.
const ANSWER_MS = LIMITS.transformMs + 4_000;

export function socketTransform(socketPath: string): Transform {
  return (code, input) =>
    new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (error: SandboxError | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      };
      const socket = connect(socketPath, () => socket.end(JSON.stringify({ code, input: JSON.stringify(input) })));
      const timer = setTimeout(() => finish(new SandboxError("timeout", "the transform ran out of time")), ANSWER_MS);
      socket.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > LIMITS.transformOutputBytes + 1024) finish(new SandboxError("output-too-large", "the transform gave too much output"));
        else chunks.push(chunk);
      });
      socket.on("error", (err: NodeJS.ErrnoException) => {
        const missing = err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "EACCES";
        finish(new SandboxError("failed", missing ? "the skill runner is not installed; run deploy/setup.sh again" : `the skill runner failed: ${err.message}`));
      });
      socket.on("close", () => {
        let reply: HostReply;
        try {
          reply = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HostReply;
        } catch {
          return finish(new SandboxError("failed", "the transform ended without an answer"));
        }
        if (!reply.ok) return finish(new SandboxError(reply.code, reply.error));
        try {
          finish(null, JSON.parse(reply.output));
        } catch {
          finish(new SandboxError("failed", "the transform gave no JSON"));
        }
      });
    });
}
