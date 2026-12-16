import assert from "node:assert/strict";
import { test } from "node:test";
import { formatImport, Importer } from "../src/importer.js";
import { NoTranscript, type Document } from "../src/sources/document.js";
import type { Sources } from "../src/sources/index.js";
import { ledger, Library } from "./fakes.js";

// Intent: the agent's spec, "staged in code under the 128,000-byte inbox cap
// with a visible truncation notice" and "dedup on URL, X status id or YouTube
// id"; and the saved-video sweep's need to remove a video only once its
// transcript is kept.

const POST = "https://x.com/naval/status/1002103360646823936";

function importer(library: Library, document: () => Promise<Document>) {
  const read: string[] = [];
  const sources: Sources = {
    handles: (link) => /^(x|youtube):/.test(link.key),
    document: (link) => {
      read.push(link.key);
      return document();
    },
  };
  return { read, tuber: new Importer(library, ledger(), { baseUrl: "https://readinglite.ai", sources, sleep: async () => {} }) };
}

const thread = async (): Promise<Document> => ({
  title: "@naval: How to Get Rich",
  markdown: "Seek wealth, not money or status.\n",
  gist: "How to Get Rich",
  notices: [],
});

test("an X post is staged in the inbox and never submitted for reading-lite to fetch", async () => {
  const library = new Library();
  const result = await importer(library, thread).tuber.import(POST);

  assert.deepEqual(library.submitted, []);
  assert.equal(library.staged.get("in_new1"), "Seek wealth, not money or status.\n");
  assert.equal(
    formatImport(result),
    "[@naval: How to Get Rich](https://readinglite.ai/inbox/in_new1) (staged in your inbox; promote it on the website)\nHow to Get Rich",
  );
});

test("a post already waiting in the inbox is not read or staged again", async () => {
  const library = new Library();
  const { tuber, read } = importer(library, thread);
  await tuber.import(POST);
  const again = await tuber.import("https://twitter.com/naval/status/1002103360646823936");

  assert.equal(read.length, 1);
  assert.equal(again.id, "in_new1");
  assert.match(formatImport(again), /\(already in your inbox\)/);
});

test("text over the inbox limit is cut to fit, and says so in the item and the reply", async () => {
  const library = new Library();
  // Quotes and newlines cost two bytes each in the request reading-lite measures.
  const long = 'She said "no".\n'.repeat(10_000);
  const result = await importer(library, async () => ({ title: "Long", markdown: long, notices: [] })).tuber.import(POST);

  const markdown = library.staged.get("in_new1")!;
  const sent = JSON.stringify({ source_url: POST, title: "Long", markdown });
  assert.ok(Buffer.byteLength(sent) <= 126_976, `${Buffer.byteLength(sent)} bytes`);
  assert.ok(Buffer.byteLength(sent) > 124_000, "no more is cut than must be");
  assert.match(markdown, /^> Cut short to fit reading-lite's 128,000-byte inbox limit: [\d,]+ of 150,000 bytes kept\./);
  assert.match(markdown, /She said "no"\.\n\n> Cut short[^\n]*The rest is missing\.\n$/);
  assert.match(formatImport(result), /Cut short to fit reading-lite's 128,000-byte inbox limit\./);
});

test("only a kept transcript lets a saved video go", async () => {
  const transcript = await importer(new Library(), thread).tuber.importYouTube("jNQXAC9IVRw");
  assert.equal(transcript.outcome, "saved");

  const saved = new Library();
  saved.add({ id: "rd_old", status: "ready", url: "https://youtu.be/jNQXAC9IVRw" });
  assert.equal((await importer(saved, thread).tuber.importYouTube("jNQXAC9IVRw")).outcome, "saved");

  const without = importer(new Library(), async () => {
    throw new NoTranscript("this video has no captions, so there is no transcript");
  });
  assert.deepEqual(await without.tuber.importYouTube("jNQXAC9IVRw"), {
    outcome: "no-transcript",
    reason: "this video has no captions, so there is no transcript",
  });

  const down = importer(new Library(), async () => {
    throw new Error("yt-dlp failed: HTTP Error 429");
  });
  assert.equal((await down.tuber.importYouTube("jNQXAC9IVRw")).outcome, "temporary-failure");

  const processing = new Library();
  processing.add({ id: "rd_busy", status: "pending", url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" });
  const waited = new Importer(processing, ledger(), { baseUrl: "https://readinglite.ai", timeoutMs: 0, sleep: async () => {} });
  assert.equal((await waited.importYouTube("jNQXAC9IVRw")).outcome, "temporary-failure");
});
