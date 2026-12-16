import assert from "node:assert/strict";
import { test } from "node:test";
import { extractUrls, parseLink } from "../src/links.js";

// Intent: the Tuber agent's remit, "always dedup on source URL, X status id,
// YouTube id".

test("every spelling of one video is one source", () => {
  const spellings = [
    "https://youtu.be/dQw4w9WgXcQ?si=share",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/shorts/dQw4w9WgXcQ",
  ];
  for (const spelling of spellings) {
    assert.equal(parseLink(spelling)?.key, "youtube:dQw4w9WgXcQ", spelling);
    assert.equal(parseLink(spelling)?.submitUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ", spelling);
  }
});

test("a post shared from x.com or twitter.com is one source", () => {
  const shared = parseLink("https://twitter.com/paulg/status/1667183426455367680?s=20");
  assert.equal(shared?.key, "x:1667183426455367680");
  assert.equal(shared?.submitUrl, "https://x.com/paulg/status/1667183426455367680");
  assert.equal(parseLink("https://x.com/i/status/1667183426455367680")?.key, "x:1667183426455367680");
});

test("tracking parameters and a trailing slash do not make a new source", () => {
  const plain = parseLink("https://paulgraham.com/greatwork.html");
  const tracked = parseLink("https://www.paulgraham.com/greatwork.html/?utm_source=newsletter#top");
  assert.equal(tracked?.key, plain?.key);
});

test("parameters that choose the page keep sources apart", () => {
  assert.notEqual(
    parseLink("https://news.ycombinator.com/item?id=36312961")?.key,
    parseLink("https://news.ycombinator.com/item?id=36312962")?.key,
  );
});

test("a link is read out of the sentence around it", () => {
  assert.deepEqual(extractUrls("Read this (https://en.wikipedia.org/wiki/Tuber_(botany)), then https://example.com/a."), [
    "https://en.wikipedia.org/wiki/Tuber_(botany)",
    "https://example.com/a",
  ]);
});

test("another scheme or port is another source", () => {
  const plain = parseLink("https://reports.example.com/q3")!.key;
  assert.notEqual(parseLink("http://reports.example.com/q3")!.key, plain);
  assert.notEqual(parseLink("https://reports.example.com:8443/q3")!.key, plain);
  assert.equal(parseLink("https://reports.example.com:443/q3")!.key, plain);
});
