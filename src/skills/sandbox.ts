import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { LIMITS } from "./schema.js";

// Runs a skill's transform away from Tuber's own process. The child has an empty
// environment, Node's permission model (no file reads or writes, no child
// processes, no workers, no native addons) and a script that runs the transform in
// a context with no require, process or fetch. Only a JSON string goes in and
// only a JSON string comes out. Node 22's permission model does not block the
// network, so the context's lack of any network API is what keeps it offline; the
// part that runs generated code before a merge adds a stronger boundary.

export type SandboxFailure = "timeout" | "output-too-large" | "failed";

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxFailure,
    message: string,
  ) {
    super(message);
  }
}

const RUNNER = `
const vm = require("node:vm");
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (data += chunk));
process.stdin.on("end", () => {
  let reply;
  try {
    const { code, input, timeout } = JSON.parse(data);
    const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    context.__input = input;
    vm.runInContext(code, context, { timeout });
    const output = vm.runInContext("JSON.stringify(transform(JSON.parse(__input)))", context, { timeout });
    reply = { ok: true, output: typeof output === "string" ? output : "null" };
  } catch (err) {
    let message = "the transform threw";
    try { message = "the transform threw: " + String(err && err.message).slice(0, 120); } catch {}
    reply = { ok: false, error: message };
  }
  process.stdout.write(JSON.stringify(reply), () => process.exit(0));
});
`;

// The JavaScript that runs is the file's types stripped, with its one export
// removed so the code is a plain script that defines transform.
export function toScript(stripped: string): string {
  const script = stripped.replace(/^export\s+(?:default\s+)?function\s+transform\b/m, "function transform");
  if (!/^function\s+transform\b/m.test(script)) throw new SandboxError("failed", "the transform file must export function transform");
  if (/^\s*(?:import|export)\b/m.test(script)) throw new SandboxError("failed", "a transform file may not import or export anything else");
  return script;
}

export async function runTransform(script: string, input: unknown): Promise<unknown> {
  const payload = JSON.stringify({ code: script, input: JSON.stringify(input), timeout: LIMITS.transformMs });
  const child = spawn(
    process.execPath,
    [
      "--permission",
      `--max-old-space-size=${LIMITS.transformMemoryMb}`,
      "--disallow-code-generation-from-strings",
      "--disable-warning=ExperimentalWarning",
      "-e",
      RUNNER,
    ],
    { env: {}, cwd: tmpdir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );

  return new Promise<unknown>((resolve, reject) => {
    let out = "";
    let settled = false;
    const finish = (error: SandboxError | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (error) reject(error);
      else resolve(value);
    };
    // The runner stops the transform itself at transformMs; this is for a
    // transform that outlasts that, such as one that starves the event loop.
    const timer = setTimeout(() => finish(new SandboxError("timeout", "the transform ran out of time")), LIMITS.transformMs + 1_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > LIMITS.transformOutputBytes) finish(new SandboxError("output-too-large", "the transform gave too much output"));
    });
    child.on("error", (err) => finish(new SandboxError("failed", `the sandbox did not start: ${err.message}`)));
    child.stdin.on("error", () => {});
    child.on("close", () => {
      let reply: { ok?: boolean; output?: string; error?: string };
      try {
        reply = JSON.parse(out);
      } catch {
        return finish(new SandboxError("failed", "the transform ended without an answer"));
      }
      if (!reply.ok || typeof reply.output !== "string") return finish(new SandboxError("failed", reply.error ?? "the transform failed"));
      try {
        finish(null, JSON.parse(reply.output));
      } catch {
        finish(new SandboxError("failed", "the transform gave no JSON"));
      }
    });
    child.stdin.end(payload);
  });
}
