import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPaidGuard, failureLines, redact, sourceLines } from "./live/paid-guard.js";

// Intent: TUBE-188 review, "make the paid proof fail closed before network access unless its fixed model is priced and trial mode is on".
test("the paid topic-only run refuses to start without a priced fixed model and the trial guard", () => {
  assert.doesNotThrow(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_CLOUDFLARE_GATEWAY: "default", TUBER_TRIAL: "on" }));
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_CLOUDFLARE_GATEWAY: "default" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_CLOUDFLARE_GATEWAY: "default", TUBER_TRIAL: "off" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "nobody/unpriced", TUBER_CLOUDFLARE_GATEWAY: "default", TUBER_TRIAL: "on" }), /no price/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/auto", TUBER_CLOUDFLARE_GATEWAY: "default", TUBER_TRIAL: "on" }), /not Auto Router/);
  assert.throws(() => assertPaidGuard({ TUBER_CLOUDFLARE_GATEWAY: "default", TUBER_TRIAL: "on" }), /TUBER_LIVE_MODEL/);
});

// Intent: TUBE-188 review, "keep bounded, redacted failure details instead of forwarding arbitrary exception messages from a protected run".
test("a protected run's failure text drops the kept values and token-shaped words and stays short", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const out = redact(`401 for account ${account} bearer tok_ABCDEFGHIJKLMNOPQRSTUVWX and kept-short ${"x ".repeat(300)}`, [account, "kept-short"]);
  assert.equal(out.includes(account), false);
  assert.equal(out.includes("tok_ABC"), false);
  assert.match(out, /^401 for account \[removed\] bearer \[removed\] and \[removed\] x x/);
  assert.equal(out.length, 160);
});

// Intent: TUBE-188 review, "write only the checked source summary, keep fixed failure diagnostics, reject any raw reply at either sink".
test("a failed run with a gateway-error reply keeps no raw reply, and a success keeps only checked source lines", () => {
  const token = "cfut_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
  const reply = `Model unavailable: 401 {"errors":[{"message":"bad ${token}"}]}`;
  const error = Object.assign(new Error(`request failed with ${token}`), { name: `Err ${token}` });
  const lines = failureLines(error, [token], { finder: 0, route: 1, refused: ["HTTP 401"], botMessages: 1 });
  assert.deepEqual(lines, [
    "FAILED: Err [removed]: request failed with [removed]",
    "gateway requests seen: 0 finder, 1 tool route; gateway answers: HTTP 401",
    "the bot sent 1 messages; none are kept here",
  ]);
  assert.equal(lines.join("\n").includes("Model unavailable"), false);
  assert.equal(reply.length > 0 && lines.some((line) => line.includes("errors")), false);
  assert.deepEqual(sourceLines(`Model unavailable: 401 ${token}\nProjects: a/b releases\nSearches: x\nReply yes to do it`), ["Projects: a/b releases", "Searches: x"]);
});
