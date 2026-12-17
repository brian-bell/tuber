import { connect } from "node:net";
import { z } from "zod";
import { LIMITS } from "./schema.js";

// A skill's transform runs in a service of its own, never in this process:
// tuber-skill@.service runs as an account of its own with an empty root, no
// network and no new connections, and memory, task and time limits that the
// system enforces. When that service is not there, the transform does not run.

export type SandboxFailure = "timeout" | "output-too-large" | "invalid-output" | "failed";

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxFailure,
    message: string,
  ) {
    super(message);
  }
}

const REPLY = z.union([
  z.strictObject({ ok: z.literal(true), output: z.string() }),
  z.strictObject({ ok: z.literal(false), code: z.enum(["timeout", "output-too-large", "invalid-output", "failed"]), error: z.string().max(300) }),
]);
export type HostReply = z.infer<typeof REPLY>;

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
        if (settled) return;
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return finish(new SandboxError("failed", "the transform ended without an answer"));
        }
        // What the service sends is not trusted: it ran generated code.
        const reply = REPLY.safeParse(json);
        if (!reply.success) return finish(new SandboxError("failed", "the skill runner gave an answer that is not a reply"));
        if (!reply.data.ok) return finish(new SandboxError(reply.data.code, reply.data.error));
        try {
          finish(null, JSON.parse(reply.data.output));
        } catch {
          finish(new SandboxError("failed", "the transform gave no JSON"));
        }
      });
    });
}
