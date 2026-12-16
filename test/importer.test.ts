import assert from "node:assert/strict";
import { test } from "node:test";
import { formatImport, Importer } from "../src/importer.js";
import { ledger, Library } from "./fakes.js";

// Intent: the agent's spec, "dedup on URL, X status id or YouTube
// id ..., submit, poll, reply with a readinglite.ai link and the reading's
// summary line".

function importer(library: Library) {
  return new Importer(library, ledger(), { baseUrl: "https://readinglite.ai", sleep: async () => {} });
}

test("a new link is submitted, waited for, and answered with its link and summary", async () => {
  const library = new Library();
  const result = await importer(library).import("https://paulgraham.com/greatwork.html");

  assert.deepEqual(library.submitted, ["https://paulgraham.com/greatwork.html"]);
  assert.equal(
    formatImport(result),
    "[How to do great work](https://readinglite.ai/readings/rd_new1)\nPick work you are curious about.",
  );
});

test("sending the same source again returns the reading already saved", async () => {
  const library = new Library();
  const tuber = importer(library);
  await tuber.import("https://youtu.be/dQw4w9WgXcQ");
  const again = await tuber.import("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s");

  assert.equal(library.submitted.length, 1);
  assert.equal(again.id, "rd_new1");
  assert.match(formatImport(again), /\(already in your library\)/);
});

test("a reading saved before the agent existed is found under another spelling", async () => {
  const library = new Library();
  library.add({ id: "rd_old", status: "ready", url: "https://twitter.com/paulg/status/1667183426455367680", title: "On work" });

  const result = await importer(library).import("https://x.com/paulg/status/1667183426455367680");

  assert.equal(result.id, "rd_old");
  assert.deepEqual(library.submitted, []);
});

test("two copies of a link sent together submit it once", async () => {
  const library = new Library();
  const tuber = importer(library);
  const url = "https://paulgraham.com/greatwork.html";
  await Promise.all([tuber.import(url), tuber.import(`${url}?utm_medium=chat`)]);

  assert.equal(library.submitted.length, 1);
});

test("a saved reading that failed is retried under its own address", async () => {
  const library = new Library();
  library.add({ id: "rd_old", status: "failed", url: "https://twitter.com/paulg/status/1667183426455367680" });

  const result = await importer(library).import("https://x.com/paulg/status/1667183426455367680");

  assert.deepEqual(library.submitted, ["https://twitter.com/paulg/status/1667183426455367680"]);
  assert.equal(result.id, "rd_old");
  assert.equal(result.status, "ready");
});

test("a reading deleted on the website is imported afresh", async () => {
  const library = new Library();
  const tuber = importer(library);
  await tuber.import("https://paulgraham.com/greatwork.html");
  library.readings.clear();

  const result = await tuber.import("https://paulgraham.com/greatwork.html");

  assert.equal(library.submitted.length, 2);
  assert.equal(result.id, "rd_new2");
});

test("a reading still processing after the wait is reported as such, with its link", async () => {
  const library = new Library();
  library.processing = ["pending"];
  let now = 0;
  const tuber = new Importer(library, ledger(), {
    baseUrl: "https://readinglite.ai",
    timeoutMs: 60_000,
    now: () => now,
    sleep: async (ms) => void (now += ms),
  });

  const result = await tuber.import("https://paulgraham.com/greatwork.html");

  assert.equal(formatImport(result), "Still processing: [How to do great work](https://readinglite.ai/readings/rd_new1)");
});

test("a video or post saved under an unguessed address is found by its id", async () => {
  const library = new Library();
  library.add({ id: "rd_video", status: "ready", url: "https://www.youtube.com/watch?app=desktop&v=dQw4w9WgXcQ" });
  library.add({ id: "rd_post", status: "ready", url: "https://twitter.com/old_handle/status/1667183426455367680" });
  // Only mentions the id, so it is not that source.
  library.add({ id: "rd_about", status: "ready", url: "https://example.com/about?post=1700000000000000001" });
  const tuber = importer(library);

  assert.equal((await tuber.import("https://youtu.be/dQw4w9WgXcQ")).id, "rd_video");
  assert.equal((await tuber.import("https://x.com/paulg/status/1667183426455367680")).id, "rd_post");
  assert.deepEqual(library.submitted, []);
  await tuber.import("https://x.com/paulg/status/1700000000000000001");
  assert.deepEqual(library.submitted, ["https://x.com/paulg/status/1700000000000000001"]);
});
