import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPaidGuard, redact } from "./live/paid-guard.js";

// Intent: TUBE-188 review, "make the paid proof fail closed before network access unless its fixed model is priced and trial mode is on".
test("the paid topic-only run refuses to start without a priced fixed model and the trial guard", () => {
  assert.doesNotThrow(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_TRIAL: "on" }));
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_TRIAL: "off" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "nobody/unpriced", TUBER_TRIAL: "on" }), /no price/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/auto", TUBER_TRIAL: "on" }), /not Auto Router/);
  assert.throws(() => assertPaidGuard({ TUBER_TRIAL: "on" }), /TUBER_LIVE_MODEL/);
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
