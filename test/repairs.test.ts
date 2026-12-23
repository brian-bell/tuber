import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Importer } from "../src/importer.js";
import { AlreadyRunning, exclusive, failedReadings, INBOX_STOP, listFailed, sweepFailed } from "../src/repairs.js";
import type { ListedReading } from "../src/readinglite.js";
import type { Page } from "../src/repair/browser.js";
import { Repairer } from "../src/repair/repairer.js";
import { Fetchers } from "../src/sources/index.js";
import { ledger as makeLedger, Library } from "./fakes.js";
import { ARTICLE, FAILURES, hnFetch, HN, NPM, page } from "./recorded.js";

// Intent: TUBE-130's approved plan for the failed-readings sweep: it pages
// reading-lite's list for every failed reading, newest first, acts at most 10
// times a run, once per failure and at most 3 times per reading, stages nothing
// while the inbox holds 180 of its 200 items, never promotes, never asks a model,
// retries a passing error at most 3 times, and tells the owner once.

const BASE = "https://readinglite.ai";
const ERROR = (id: string): NonNullable<ListedReading["error"]> => {
  const e = FAILURES[id]!.manifest.error;
  return { code: e.code as string, message: e.message as string, stage: e.stage as string, httpStatus: e.http_status as number | undefined, retryable: e.retryable === true };
};
const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;

function setup(options: { pages?: (url: string) => Page } = {}) {
  const library = new Library();
  const ledger = makeLedger();
  const opened: string[] = [];
  const asked: string[] = [];
  const sources = new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => "no model is set" });
  const repairer = new Repairer({
    client: library,
    importer: new Importer(library, ledger, { baseUrl: BASE, sources, sleep: async () => {} }),
    baseUrl: BASE,
    fetchPage: async (url) => {
      opened.push(url);
      return (options.pages ?? ((address) => page(address, ARTICLE)))(url);
    },
    fetchImpl: hnFetch(),
    pickUnknown: async (failure) => {
      asked.push(failure.code);
      return null;
    },
  });
  const run = () => sweepFailed({ client: library, repairer, ledger, baseUrl: BASE }, undefined);
  return { library, ledger, repairer, run, opened, asked };
}

// A CDN-refused page of its own, failed at the given attempt.
function blocked(library: Library, n: number, attempt = `at_${n}a`) {
  library.fail(`rd_blocked${n}`, `https://example.com/post/${n}`, ERROR(NPM), { attempt, createdAt: day(n) });
  return `rd_blocked${n}`;
}

test("only failed readings are touched, however many pages the list has", async () => {
  const { library, run } = setup();
  for (let n = 1; n <= 3; n++) blocked(library, n);
  for (let n = 0; n < 120; n++) library.add({ id: `rd_ready${n}`, status: "ready", url: `https://example.com/ready/${n}` });
  library.add({ id: "rd_pending", status: "pending", url: "https://example.com/pending" });
  const pages: number[] = [];
  const list = library.listReadings.bind(library);
  library.listReadings = async (offset, limit) => (pages.push(offset), list(offset, limit));

  const { counts } = await run();

  assert.deepEqual(counts, { staged: 3 });
  assert.deepEqual(pages, [0, 50, 100]);
  assert.deepEqual(library.inbox.map((item) => item.url).sort(), [1, 2, 3].map((n) => `https://example.com/post/${n}`));
  assert.equal(library.submitted.length, 0);
});

test("a run acts newest first and at most 10 times, and the rest wait for the next run", async () => {
  const { library, run } = setup();
  for (let n = 1; n <= 12; n++) blocked(library, n);

  const first = await run();
  assert.equal(first.counts.staged, 10);
  const staged = new Set(library.inbox.map((item) => item.url));
  assert.ok(!staged.has("https://example.com/post/1") && !staged.has("https://example.com/post/2"), "the two oldest wait");
  assert.ok(staged.has("https://example.com/post/12"));

  const second = await run();
  assert.equal(second.counts.staged, 2);
  assert.equal(library.inbox.length, 12);
});

test("a failure is acted on once: a second run sends nothing, and a discarded item is not staged again", async () => {
  const { library, run } = setup();
  blocked(library, 1);
  const first = await run();
  assert.equal(first.lines.length, 1);
  assert.match(first.lines[0]!, /Repaired \[.*\]\(https:\/\/readinglite\.ai\/readings\/rd_blocked1\): promote \[the staged text\]\(https:\/\/readinglite\.ai\/inbox\/in_new1\)/);

  library.inbox = [];
  const second = await run();
  assert.deepEqual(second.lines, []);
  assert.deepEqual(second.counts, {});
  assert.equal(library.inbox.length, 0);
});

test("a reading that fails again is acted on again, up to 3 failures, then left once", async () => {
  const { library, run } = setup();
  const id = blocked(library, 1, "at_1");
  for (const attempt of ["at_1", "at_2", "at_3"]) {
    blocked(library, 1, attempt);
    library.inbox = [];
    assert.equal((await run()).counts.staged, 1, attempt);
  }
  blocked(library, 1, "at_4");
  library.inbox = [];
  const fourth = await run();
  assert.deepEqual(fourth.counts, { left: 1 });
  assert.match(fourth.lines[0]!, /Left alone: .*I already acted on 3 failures of it\. To try again, send: repair https:\/\/readinglite\.ai\/readings\/rd_blocked1/);
  assert.equal(library.inbox.length, 0);
  assert.deepEqual((await run()).lines, [], id);
});

test("nothing is staged while the inbox holds 180 or more items, and the owner is told once", async () => {
  const { library, run } = setup();
  blocked(library, 1);
  library.inbox = Array.from({ length: INBOX_STOP }, (_, n) => ({ id: `in_${n}`, url: `https://example.com/waiting/${n}`, title: null, markdown_bytes: 10 }));

  const first = await run();
  assert.equal(library.inbox.length, INBOX_STOP);
  assert.match(first.lines.join("\n"), /Your inbox holds 180 of 200 items, so I staged nothing more this run/);
  assert.deepEqual((await run()).lines, []);

  library.inbox = library.inbox.slice(0, 10);
  assert.equal((await run()).counts.staged, 1);
});

test("a passing error is tried again at the next runs, 3 times in all, and then left and told once", async () => {
  const down = setup({ pages: () => { throw new Error("the browser timed out"); } });
  blocked(down.library, 1);

  assert.deepEqual(await down.run().then((r) => [r.counts, r.lines]), [{ passing: 1 }, []]);
  assert.deepEqual(await down.run().then((r) => [r.counts, r.lines]), [{ passing: 1 }, []]);
  const third = await down.run();
  assert.deepEqual(third.counts, { left: 1 });
  assert.match(third.lines[0]!, /Could not repair/);
  assert.equal(down.opened.length, 3);
  assert.deepEqual((await down.run()).lines, []);
  assert.equal(down.opened.length, 3);
});

test("a passing error that clears is repaired at the next run", async () => {
  let broken = true;
  const { library, run } = setup({ pages: (url) => (broken ? (() => { throw new Error("fetch failed: ECONNRESET network"); })() : page(url, ARTICLE)) });
  blocked(library, 1);
  assert.deepEqual((await run()).counts, { passing: 1 });
  broken = false;
  assert.deepEqual((await run()).counts, { staged: 1 });
});

test("a reading stuck pending is resubmitted under its own id", async () => {
  const { library, run } = setup();
  library.fail("rd_stale", "https://example.com/slow", { code: "stale_pending", message: "pending > 300s", retryable: false }, { createdAt: day(5), updatedAt: day(5) });

  const first = await run();

  assert.deepEqual(first.counts, { resubmitted: 1 });
  assert.deepEqual(library.submitted, ["https://example.com/slow"]);
  assert.match(first.lines[0]!, /^Resubmitted and ready: \[.*\]\(https:\/\/readinglite\.ai\/readings\/rd_stale\)/);
  assert.equal(library.readings.get("rd_stale")!.status, "ready");
  assert.deepEqual((await run()).lines, []);
});

test("a failure with no fix is left with its reason, told once, and no model is asked", async () => {
  const { library, run, asked } = setup();
  library.fail("rd_reddit", "https://www.reddit.com/r/a/comments/1/x", { code: "RedditManualImportError", message: "Reddit threads can't be fetched", retryable: false }, { attempt: "at_r", createdAt: day(1) });
  library.fail("rd_key", "https://example.com/a", { code: "provider_key_invalid", message: "the provider rejected the key", retryable: false }, { attempt: "at_k", createdAt: day(2) });
  library.fail("rd_odd", "https://example.com/odd", { code: "SomethingNewError", message: "strange", retryable: false }, { attempt: "at_o", createdAt: day(3) });

  const first = await run();

  assert.deepEqual(first.counts, { left: 3 });
  assert.equal(first.lines.length, 3);
  assert.match(first.lines[0]!, /Left alone: \[https:\/\/example\.com\/odd\]\(.*rd_odd\): no rule for SomethingNewError \(strange\)\. To try it anyway, send: repair https:\/\/readinglite\.ai\/readings\/rd_odd/);
  assert.match(first.lines[1]!, /model account or key needs attention \(provider_key_invalid\)/);
  assert.doesNotMatch(first.lines[1]!, /send: repair/);
  assert.match(first.lines[2]!, /reddit-import skill/);
  assert.deepEqual(asked, []);
  assert.equal(library.inbox.length, 0);

  const second = await run();
  assert.deepEqual(second.lines, []);
  assert.deepEqual(second.counts, { left: 3 }, "still counted, so the record shows what is left");
});

test("a failure of an address reading-lite refused is left, not fetched", async () => {
  const { library, run, opened } = setup();
  library.fail("rd_gone", "https://example.com/gone", { code: "BadStatusError", message: "bad response status 404", stage: "fetch_source", httpStatus: 404, retryable: false }, { attempt: "at_g", createdAt: day(1) });
  const result = await run();
  assert.match(result.lines[0]!, /the page is gone \(HTTP 404\)/);
  assert.deepEqual(opened, []);
});

test("--list says each failed reading's reason and fix, and changes nothing", async () => {
  const { library, ledger, opened, asked } = setup();
  blocked(library, 1);
  library.fail("rd_hn", "https://news.ycombinator.com/item?id=44373504", ERROR(HN), { attempt: "at_h", createdAt: day(2) });
  library.add({ id: "rd_fine", status: "ready", url: "https://example.com/fine" });
  const before = JSON.stringify([...library.readings], (_, v) => v);

  const lines = await listFailed({ client: library, ledger });

  assert.deepEqual(lines, [
    `rd_hn  https://news.ycombinator.com/item?id=44373504  OpenAIError: ${ERROR(HN).message}  ->  hn`,
    `rd_blocked1  https://example.com/post/1  BadStatusError: ${ERROR(NPM).message}  ->  browser`,
  ]);
  assert.equal(library.inbox.length, 0);
  assert.deepEqual([library.submitted, opened, asked], [[], [], []]);
  assert.equal(ledger.repair("rd_hn"), undefined);
  assert.equal(JSON.stringify([...library.readings], (_, v) => v), before);
});

test("failed readings come newest first from every page", async () => {
  const { library } = setup();
  for (const n of [3, 1, 2]) blocked(library, n);
  assert.deepEqual((await failedReadings(library)).map((r) => r.id), ["rd_blocked3", "rd_blocked2", "rd_blocked1"]);
});

test("a second run started while one holds the lock is refused and the first is unharmed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tuber-lock-"));
  let release!: () => void;
  const held = exclusive(dir, () => new Promise<string>((resolve) => (release = () => resolve("done"))));
  await new Promise((resolve) => setTimeout(resolve, 300));
  await assert.rejects(exclusive(dir, async () => "second"), AlreadyRunning);
  release();
  assert.equal(await held, "done");
  assert.equal(await exclusive(dir, async () => "after"), "after");
});
