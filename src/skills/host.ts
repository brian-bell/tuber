// Run by systemd once per connection to tuber-skill.socket, with the socket as
// standard input and output, as an account of its own with no network and none of
// the agent's files (deploy/systemd/tuber-skill@.service). Reads one request, runs
// one transform in a context that has only the language's own built-ins, and
// answers. Node's own checks below are a second layer: the unit is the boundary.
import vm from "node:vm";
import { LIMITS } from "./schema.js";
import type { HostReply } from "./sandbox.js";

const MAX_REQUEST_BYTES = 1024 * 1024;

async function readRequest(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("the request is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function transform(): Promise<HostReply> {
  const request = JSON.parse(await readRequest()) as { code?: unknown; input?: unknown };
  if (typeof request.code !== "string" || typeof request.input !== "string") throw new Error("the request is not a transform");
  const timeout = LIMITS.transformMs;
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  // The file is evaluated as the module it is, so imports cannot link, and the
  // only export that counts is the one function.
  const file = new vm.SourceTextModule(request.code, { context });
  await file.link(() => {
    throw new Error("a transform may not import anything");
  });
  await file.evaluate({ timeout });
  const exported = Object.keys(file.namespace);
  const entry = (file.namespace as Record<string, unknown>).transform;
  if (exported.length !== 1 || exported[0] !== "transform" || typeof entry !== "function") {
    return { ok: false, code: "failed", error: "a transform file must export function transform and nothing else" };
  }
  Object.assign(context, { __transform: entry, __input: request.input });
  // The guest's own exceptions and results never leave it as objects: it answers
  // with a string, so nothing it throws or returns is read here.
  const answer: unknown = vm.runInContext(
    `(function () {
      let result;
      try { result = __transform(JSON.parse(__input)); } catch (err) { return "T"; }
      try { const json = JSON.stringify(result); return typeof json === "string" ? "J" + json : "N"; } catch (err) { return "N"; }
    })()`,
    context,
    { timeout },
  );
  if (answer === "T") return { ok: false, code: "failed", error: "the transform threw" };
  if (typeof answer !== "string" || !answer.startsWith("J")) {
    return { ok: false, code: "invalid-output", error: "the transform's result cannot be sent as JSON" };
  }
  const text = answer.slice(1);
  if (Buffer.byteLength(text) > LIMITS.transformOutputBytes) {
    return { ok: false, code: "output-too-large", error: "the transform gave too much output" };
  }
  return { ok: true, output: text };
}

async function main(): Promise<void> {
  let reply: HostReply;
  const started = performance.now();
  try {
    reply = await transform();
  } catch {
    // Nothing the guest threw is read, not even its type: a deadline is told
    // by the clock, and anything else is only that the file did not run.
    reply =
      performance.now() - started >= LIMITS.transformMs
        ? { ok: false, code: "timeout", error: "the transform ran out of time" }
        : { ok: false, code: "failed", error: "the transform file could not be loaded" };
  }
  process.stdout.write(JSON.stringify(reply), () => process.exit(0));
}

void main();
