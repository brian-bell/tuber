import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEdits, renderPatch, TOTAL_BYTES } from "../src/build/edits.js";
import { SERVICE_HOLD_MS } from "../src/build/limits.js";
import { exchange, TeardownHold } from "../src/build/wire.js";
import { ledgerHolds } from "../src/build/setup.js";
import { ledger } from "./fakes.js";
import { socketPublisher } from "../src/publish/client.js";
import { PATCH_MAX_BYTES, PREVIEW_PIECES, PREVIEW_PIECE_CHARS, REQUEST_LINE_MAX_BYTES } from "../src/publish/limits.js";
import { CHECK_NOT_MADE } from "../src/publish/publisher.js";
import { readPatch } from "../src/publish/patch.js";
import { mintPermit } from "../src/publish/permit.js";
import { goodPatch, EXAMPLES, MANIFEST } from "./skill-fixture.js";
import { PRIVATE } from "./github.js";

// Intent: TUBE-40 part 3, the publisher as the unit runs it: one request line in,
// one reply line out, and every patch a build can make fits through it.

const KEY = "p".repeat(40);
const SERVICE = fileURLToPath(new URL("../src/publish/service.js", import.meta.url));

// What systemd does for tuber-publish.socket: one process for each connection, with the
// connection as its input and output and its credentials in a folder.
async function listen() {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-"));
  writeFileSync(join(folder, "permit-key"), KEY);
  writeFileSync(join(folder, "app-key"), PRIVATE);
  const path = join(folder, "publish.sock");
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    const child = spawn(process.execPath, [SERVICE], { stdio: ["pipe", "pipe", "ignore"], env: { CREDENTIALS_DIRECTORY: folder, TUBER_PUBLISH_APP_ID: "1", TUBER_PUBLISH_INSTALLATION_ID: "2" } });
    connection.pipe(child.stdin);
    child.stdout.pipe(connection);
    child.on("close", () => connection.end());
    child.stdin.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, close: () => new Promise<void>((resolve) => server.close(() => (rmSync(folder, { recursive: true, force: true }), resolve()))) };
}

// The largest patch a build can make: two files whose bytes are nearly all line breaks, which
// are two bytes each in the patch and two characters each once the line is JSON.
function largest(): { patch: string; ms: number } {
  const blank = (head: string, tail: string, bytes: number) => `${head}${"\n".repeat(bytes - head.length - tail.length - 1)}${tail}`;
  const manifest = { ...MANIFEST, slug: "big-skill", steps: [{ op: "transform", from: "text", to: "lines" }], transform: { file: "transform.ts", sha256: "0".repeat(64) } };
  const examples = JSON.stringify(EXAMPLES);
  const started = Date.now();
  const made = parseEdits(
    {
      slug: "big-skill",
      files: [
        { path: "manifest.json", content: JSON.stringify(manifest) },
        { path: "transform.ts", content: blank("//", "export function transform(a: string): string[] { return [a]; }", (TOTAL_BYTES - 2048) / 2) },
        { path: "examples.json", content: blank(examples.slice(0, 1), examples.slice(1), (TOTAL_BYTES - 2048) / 2) },
      ],
    },
    new Set(),
  );
  assert.equal(made.ok, true, (made as { reason?: string }).reason);
  return { patch: renderPatch((made as { edits: Parameters<typeof renderPatch>[0] }).edits), ms: Date.now() - started };
}

test("the largest patch a build can make is read, shown in the messages allowed and carried through the publisher's socket", async () => {
  const { patch, ms } = largest();
  // A long run of line breaks is read in linear time: it took seconds when a trailing-break expression scanned it again from every position.
  assert.ok(ms < 2_000, `${ms} ms to read the files`);
  const bytes = Buffer.byteLength(patch);
  assert.ok(bytes > 200_000 && bytes <= PATCH_MAX_BYTES, `${bytes} bytes`);
  assert.equal(readPatch(patch).ok, true);
  assert.ok(Math.ceil(patch.length / PREVIEW_PIECE_CHARS) <= PREVIEW_PIECES);

  const request = { patch, permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "d".repeat(64), base: "a".repeat(40), slug: "big-skill", repo: "brian-bell/tuber", owner: 1 }, Date.now() - 3_600_000) };
  assert.ok(Buffer.byteLength(JSON.stringify(request)) <= REQUEST_LINE_MAX_BYTES);
  const service = await listen();
  try {
    const reply = await socketPublisher(service.path)(request, AbortSignal.timeout(20_000));
    // Past the line limit and the patch's own reading, to the permit, which is an hour old and is refused for that.
    assert.deepEqual(reply, { ok: false, kind: "refused", reason: "the permit has expired" });
  } finally {
    await service.close();
  }
});

test("a request over the limit, or a request that is not one, is refused and nothing else is said", async () => {
  const service = await listen();
  try {
    const call = socketPublisher(service.path);
    const permit = mintPermit(KEY, { job: "bj_0123456789ab", digest: "d".repeat(64), base: "a".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now());
    assert.deepEqual(await call({ patch: "x".repeat(PATCH_MAX_BYTES * 2 + 8 * 1024), permit }, AbortSignal.timeout(20_000)), { ok: false, kind: "refused", reason: "the publisher could not read a request or is not set up" });
    const reply = await call({ patch: goodPatch().slice(0, -1), permit }, AbortSignal.timeout(20_000));
    assert.deepEqual(reply, { ok: false, kind: "refused", reason: "the patch has no final line break" });
  } finally {
    await service.close();
  }
});

// Intent: TUBE-53 review, "preserve confirmed branch exposure": only a socket that was never reached is a
// publisher that is not installed; one that took the request and closed without a word may have written.
test("a publisher that is not there is told apart from one that closed on the request without answering", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-wire-"));
  const request = { patch: goodPatch(), permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "0".repeat(64), base: "1".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now()) };
  try {
    const absent = await socketPublisher(join(folder, "none.sock"))(request, AbortSignal.timeout(5_000));
    assert.deepEqual(absent, { ok: false, kind: "refused", reason: "the publisher is not installed" });

    const answers: (string | undefined)[] = [undefined, `${JSON.stringify({ ok: false, kind: "unknown", reason: "the pull request may or may not exist", branch: "tuber-auto/bj_0123456789ab-0123456789ab" })}\n`];
    const path = join(folder, "p.sock");
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      connection.once("data", () => {
        const answer = answers.shift();
        if (answer) connection.write(answer);
        connection.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const silent = await socketPublisher(path)(request, AbortSignal.timeout(5_000));
    assert.equal(silent.ok, false);
    assert.equal((silent as { kind: string }).kind, "unknown");
    assert.match((silent as { reason: string }).reason, /may already be public/);
    const named = await socketPublisher(path)(request, AbortSignal.timeout(5_000));
    assert.deepEqual([(named as { kind: string }).kind, (named as { branch?: string }).branch], ["unknown", "tuber-auto/bj_0123456789ab-0123456789ab"]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): while the publisher, and so
// its offline check, may still be running, the build route's teardown hold is armed, and it is let go only once the publisher closed.
test("the publisher's call keeps the checker's hold armed until the publisher is seen to close", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-hold-"));
  const path = join(folder, "p.sock");
  const hold = new TeardownHold();
  let answer: () => void = () => {};
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    connection.once("data", () => (answer = () => connection.end(`${JSON.stringify({ ok: false, kind: "refused", reason: "x" })}\n`)));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const request = { patch: goodPatch(), permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "0".repeat(64), base: "1".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now()) };
    const call = socketPublisher(path, hold)(request, AbortSignal.timeout(5_000));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hold.active(), true);
    answer();
    assert.equal((await call).ok, false);
    assert.equal(hold.active(), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): a publisher that closes without
// an answer says nothing of its separate checker unit, so that stays occupied for its own teardown time, and apart from the launcher's hold.
test("a publisher that closes without an answer leaves the checker occupied, and an answered one does not", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-silent-"));
  const path = join(folder, "p.sock");
  const answers: (string | undefined)[] = [undefined, `${JSON.stringify({ ok: false, kind: "refused", reason: "x" })}\n`];
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    connection.once("data", () => {
      const answer = answers.shift();
      if (answer) connection.write(answer);
      connection.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const request = { patch: goodPatch(), permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "0".repeat(64), base: "1".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now()) };
    const launcher = new TeardownHold();
    launcher.arm(60_000);
    const hold = new TeardownHold();
    await socketPublisher(path, hold)(request, AbortSignal.timeout(5_000));
    assert.equal(hold.active(), true);
    assert.equal(hold.active(Date.now() + SERVICE_HOLD_MS.check + 1_000), false);
    // Another service's end does not clear it, nor does this one clear the launcher's.
    launcher.release();
    assert.equal(hold.active(), true);
    launcher.arm(60_000);
    await socketPublisher(path, hold)(request, AbortSignal.timeout(5_000));
    assert.equal(launcher.active(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"), across a stop: the record in the
// ledger of a lost publisher is never cleared before its checker's teardown time is written, another service's end leaves it, and it
// is read again after a restart whether or not publication is on.
test("a lost publisher's hold in the ledger is never cleared, survives the launcher ending and a restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-ledger-"));
  const store = ledger();
  const writes: string[] = [];
  const set = store.setSetting.bind(store);
  store.setSetting = (name, value) => {
    if (name === "publish_hold_until") writes.push(value);
    set(name, value);
  };
  const servers = [join(folder, "p.sock"), join(folder, "l.sock")].map((path) => ({ path, server: createServer({ allowHalfOpen: true }, (c) => c.once("data", () => c.end(path.endsWith("p.sock") ? `{"ok":false,\n` : "answer\n"))) }));
  for (const { path, server } of servers) await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const request = { patch: goodPatch(), permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "0".repeat(64), base: "1".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now()) };
    const { hold, publishHold } = ledgerHolds(store);
    // A framed line that is not a reply is not an answer.
    await socketPublisher(servers[0]!.path, publishHold)(request, AbortSignal.timeout(5_000));
    assert.equal(writes.includes("0"), false);
    const launched = await exchange(servers[1]!.path, "{}", { hold: { on: hold, ms: 60_000 }, limit: 1024, timeoutMs: 5_000, signal: AbortSignal.timeout(5_000) });
    assert.equal(launched.kind, "line");
    assert.equal(hold.active(), false);
    const restarted = ledgerHolds(store);
    assert.equal(restarted.publishHold.active(), true);
    assert.equal(restarted.publishHold.active(Date.now() + SERVICE_HOLD_MS.check + 1_000), false);
  } finally {
    for (const { server } of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

// Intent: the captain's choice to queue checks one at a time (TUBE-53 decision "background-serial"): a valid refusal that says the
// publisher's check gave no answer does not show its checker stopped, so the hold stays, while another valid refusal ends it.
test("a valid refusal that the check gave no answer keeps the checker occupied; another refusal does not", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tuber-publish-noanswer-"));
  const path = join(folder, "p.sock");
  const reasons = [`${CHECK_NOT_MADE}: the offline check did not answer`, "the offline check does not pass on these files"];
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    connection.once("data", () => connection.end(`${JSON.stringify({ ok: false, kind: "refused", reason: reasons.shift() })}\n`));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const request = { patch: goodPatch(), permit: mintPermit(KEY, { job: "bj_0123456789ab", digest: "0".repeat(64), base: "1".repeat(40), slug: "first-links", repo: "brian-bell/tuber", owner: 1 }, Date.now()) };
    const hold = new TeardownHold();
    await socketPublisher(path, hold)(request, AbortSignal.timeout(5_000));
    assert.equal(hold.active(), true);
    await socketPublisher(path, hold)(request, AbortSignal.timeout(5_000));
    assert.equal(hold.active(), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});
