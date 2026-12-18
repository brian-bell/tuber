import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { editsDigest } from "../src/build/check.js";
import { PilotTrace } from "../src/build/pilot.js";
import { BuildQueue } from "../src/build/queue.js";
import { Ledger } from "../src/ledger.js";
import { OWNER } from "./fakes.js";

// Intent: the good and the bad guest proof the pilot waits for, and the pilot's own
// request and reading of the ledger: a check that passes everything, or refuses for
// another reason, proves nothing, and no prompt, answer or request of the owner's is printed.

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PROBE = join(ROOT, "deploy", "rollout-probe.mjs");
const BASE = "0123456789abcdef0123456789abcdef01234567";
const PILOT = "pl_0123456789ab";

async function serve(t: TestContext, reply: (request: string) => unknown): Promise<string> {
  const path = join(mkdtempSync(join(tmpdir(), "probe-sock-")), "s.sock");
  const server = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
      if (text.endsWith("\n")) socket.end(`${JSON.stringify(reply(text))}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(() => server.close());
  return path;
}

async function probe(...args: string[]): Promise<string> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", PROBE, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  await new Promise((resolve) => child.on("close", resolve));
  return out.trim();
}

// What the guest answers, in the form deploy/guest/tuber-check-guest.mjs gives it: the failed tests
// and the counts, here read from this repository's suite on the guest's Node 22 with that wrong example.
const REFUSED = [
  "secs=47 status=1",
  "not ok 460 - every installed skill loads and gives the output of each of its examples",
  "not ok 482 - under the unit's directives the real service runs a transform skill and refuses what a transform cannot be trusted to give",
  "# tests 530",
  "# pass 528",
  "# fail 2",
  "# skipped 0",
  "----",
  "# duration_ms 41234.5",
].join("\n");
const PASSED = ["secs=47 status=0", "# tests 530", "# pass 530", "# fail 0", "# skipped 0", "----", "# duration_ms 41234.5"].join("\n");

const guest = (passed: boolean, diagnostics: string, base = BASE) => (request: string) => ({ ok: true, passed, diagnostics, base, editsDigest: editsDigest(JSON.parse(request)) });

test("the guest is proved by a right skill it passes, on the pinned commit's image", async (t) => {
  assert.match(await probe("check", "good", await serve(t, guest(true, PASSED)), BASE, ROOT), /^ok \d+s, 530 passed, 0 failed, 0 skipped, image 0123456789ab$/);
  assert.match(await probe("check", "good", await serve(t, guest(false, REFUSED)), BASE, ROOT), /^the skill did not pass: /);
  assert.match(await probe("check", "good", await serve(t, guest(true, PASSED, "f".repeat(40))), BASE, ROOT), /^the image was made from ffffffffffff/);
});

test("the guest is proved by a wrong skill only if it refuses it, and for its wrong example alone", async (t) => {
  let sent = "";
  const refuses = await serve(t, (request) => {
    sent = request;
    return guest(false, REFUSED)(request);
  });
  assert.match(await probe("check", "wrong", refuses, BASE, ROOT), /^ok refused for its wrong example: \d+s, 528 passed, 2 failed/);
  const examples = JSON.parse(JSON.parse(sent).files.find((file: { path: string }) => file.path === "examples.json").content);
  assert.equal(examples.examples[0].output[0], "1. https://example.com/not-in-the-text");

  assert.match(await probe("check", "wrong", await serve(t, guest(true, PASSED)), BASE, ROOT), /^a skill with a wrong example passed: /);
  const more = REFUSED.replace("# tests", "not ok 471 - a transform cannot read the process, load a module or reach the network\n# tests");
  assert.match(await probe("check", "wrong", await serve(t, guest(false, more)), BASE, ROOT), /^it was refused for another reason: /);
  const another = REFUSED.replace(/^not ok 460.*\n/m, "");
  assert.match(await probe("check", "wrong", await serve(t, guest(false, another)), BASE, ROOT), /^it was refused for another reason: /);
  assert.match(await probe("check", "wrong", await serve(t, guest(false, "the guest could not read the files it was given")), BASE, ROOT), /^it was refused for another reason: /);
});

const PROVIDER = { sent: true, signIn: "oauth", limits: [{ status: "allowed", isUsingOverage: false, overageStatus: "rejected", overageDisabledReason: "org_level_disabled" }], ms: 1200 };

test("the pilot's request prints what came of it and the provider's fields, and neither its prompt nor the answer", async (t) => {
  let asked = "";
  const word = (request: string) => /the word (\S+) and/.exec(JSON.parse(request).prompt)![1]!;
  const answers = await serve(t, (request) => ({ ok: true, output: { word: (asked = word(request)) }, provider: PROVIDER }));
  const printed = await probe("request", answers, "5000", ROOT);
  const { at, ms, ...rest } = JSON.parse(printed);
  assert.deepEqual(rest, { outcome: "answer", provider: PROVIDER });
  assert.ok(Number.isInteger(at) && Number.isInteger(ms));
  assert.match(asked, /^[0-9a-f]{12}$/);
  assert.doesNotMatch(printed, new RegExp(asked));

  assert.equal(JSON.parse(await probe("request", await serve(t, () => ({ ok: true, output: { word: "hello" }, provider: PROVIDER })), "5000", ROOT)).outcome, "wrong answer");
  assert.equal(JSON.parse(await probe("request", await serve(t, () => ({ ok: false, stop: "overage", message: "paid use is allowed", provider: PROVIDER })), "5000", ROOT)).outcome, "overage");
});

test("before a pilot the ledger says how many of the day's two starts are left and whether a lost service may still run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-ledger-"));
  const store = Ledger.open(dir);
  const queue = new BuildQueue(store.database);
  const ask = () => probe("ledger", dir, ROOT).then((line) => JSON.parse(line));
  assert.deepEqual(await ask(), { startsLeft: 2, held: false });
  queue.enqueue({ source: "1", ownerId: OWNER, chatId: OWNER, ask: "number the links" }, Date.now());
  queue.claim(Date.now());
  assert.deepEqual(await ask(), { startsLeft: 1, held: false });
  store.database.prepare("INSERT OR REPLACE INTO settings (name, value) VALUES ('build_hold_until', ?)").run(String(Date.now() + 60_000));
  assert.deepEqual(await ask(), { startsLeft: 1, held: true });
  store.close();
});

test("watching a pilot prints its own job and steps as they change, never the owner's words, and ends with its input", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-ledger-"));
  const store = Ledger.open(dir);
  t.after(() => store.close());
  const queue = new BuildQueue(store.database);
  const trace = new PilotTrace(store.database, PILOT);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", PROBE, "watch", dir, PILOT], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const until = async (seen: RegExp) => {
    for (let waited = 0; !seen.test(out); waited += 1) {
      assert.ok(waited < 400, `${seen} in ${out}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await until(/^\{"steps":\[\]\}\n/);
  queue.enqueue({ source: "1", ownerId: OWNER, chatId: OWNER, ask: "number the links in my text" }, Date.now(), PILOT);
  const job = queue.claim(Date.now(), PILOT);
  assert.equal(job.kind, "job");
  await trace.launcher(async () => ({ ok: true, output: { secret: "the answer" }, provider: PROVIDER }))({ prompt: "the prompt", schema: {}, timeoutMs: 1 }, AbortSignal.timeout(1000));
  await until(/"outcome":"answer"/);
  const last = JSON.parse(out.trim().split("\n").at(-1)!);
  assert.equal(last.job.state, "running");
  assert.deepEqual(last.steps.map((step: { kind: string; provider: unknown }) => [step.kind, step.provider]), [["call", PROVIDER]]);
  assert.doesNotMatch(out, /number the links|the answer|the prompt/);
  const ended = new Promise((resolve) => child.on("close", resolve));
  child.stdin.end();
  assert.equal(await ended, 0);
});
