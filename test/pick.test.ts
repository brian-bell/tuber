import assert from "node:assert/strict";
import { test } from "node:test";
import { pickFix, type Failure } from "../src/repair/pick.js";
import { DISCOURSE, FAILURES, HN, NPM, X_POST } from "./recorded.js";

// Intent: the repair spec, "picks headless Chromium for CDN blocks, raw
// Discourse, FixTweet for old X posts, yt-dlp for captions, or Algolia then
// Firebase for HN 419. A known failure reason picks its fix in code; the model
// loop picks for an unknown one"; and the remit's "Never bypass a paywall".

function recorded(id: string, change: Partial<Failure> = {}): Failure {
  const { url, error } = FAILURES[id]!.manifest;
  return {
    url,
    code: error.code as string,
    message: error.message as string,
    stage: error.stage as string,
    httpStatus: error.http_status as number | undefined,
    retryable: error.retryable === true,
    ...change,
  };
}

test("a CDN's refusal is repaired in the browser", () => {
  assert.deepEqual(pickFix(recorded(NPM)), { fix: "browser" });
});

test("a source with a way of its own takes it, whatever the reason", () => {
  assert.deepEqual(pickFix(recorded(HN)), { fix: "hn" });
  assert.deepEqual(pickFix(recorded(X_POST)), { fix: "x" });
  assert.deepEqual(pickFix(recorded(NPM, { url: "https://youtu.be/dQw4w9WgXcQ" })), { fix: "youtube" });
});

test("a forum topic reading-lite could not read is taken raw", () => {
  const rejected = { url: "https://discuss.python.org/t/pep-703/22606", code: "SourceRejectedError", stage: "summarize" };
  assert.deepEqual(pickFix(recorded(NPM, rejected)), { fix: "discourse" });
});

test("a site that asks for a login or payment, or has no page, is left alone", () => {
  for (const httpStatus of [401, 402, 404, 410]) {
    assert.ok("refuse" in pickFix(recorded(NPM, { httpStatus })), String(httpStatus));
  }
});

test("an address reading-lite called unsafe is never fetched from here", () => {
  assert.ok("refuse" in pickFix(recorded(NPM, { code: "BlockedHostError" })));
});

// reading-lite's own provider refused it, with a 401 that is not the site's.
test("a failure of reading-lite's own is not blamed on the site", () => {
  assert.deepEqual(pickFix(recorded(DISCOURSE)), { unknown: true });
  assert.deepEqual(pickFix(recorded(DISCOURSE, { retryable: true })), { fix: "retry" });
});

// TUBE-130: stale_pending is resubmitted, Gemini's rejection of a page opens the
// browser as OpenAI's does, and reading-lite's own account, key and Reddit
// errors are left with the reason. The codes are as reading-lite records them: a
// provider account or key error under its code, SummarizerConfigError under its class name.
test("a reading stuck pending is resubmitted", () => {
  assert.deepEqual(pickFix(recorded(NPM, { code: "stale_pending", message: "pending > 300s", stage: undefined, httpStatus: undefined })), { fix: "retry" });
});

test("a page Gemini rejected is opened in the browser like one OpenAI rejected", () => {
  for (const code of ["OpenAISourceRejectedError", "GeminiSourceRejectedError"]) {
    assert.deepEqual(pickFix(recorded(NPM, { code, stage: "summarize", httpStatus: undefined })), { fix: "browser" }, code);
  }
});

test("reading-lite's own account and key errors, and a Reddit thread, are left with their reason", () => {
  for (const code of ["provider_key_invalid", "provider_model_access", "provider_insufficient_quota", "hosted_provider_quota", "provider_key_required", "provider_key_undecryptable", "SummarizerConfigError"]) {
    const picked = pickFix(recorded(NPM, { code, retryable: true }));
    assert.ok("refuse" in picked && picked.refuse.includes(code), code);
  }
  const reddit = pickFix(recorded(NPM, { code: "RedditManualImportError", url: "https://www.reddit.com/r/a/comments/1/x" }));
  assert.ok("refuse" in reddit && /reddit-import/.test(reddit.refuse));
});
