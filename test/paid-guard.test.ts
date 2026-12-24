import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPaidGuard } from "./live/paid-guard.js";

// Intent: TUBE-188 review, "make the paid proof fail closed before network access unless its fixed model is priced and trial mode is on".
test("the paid topic-only run refuses to start without a priced fixed model and the trial guard", () => {
  assert.doesNotThrow(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_TRIAL: "on" }));
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_TRIAL: "off" }), /TUBER_TRIAL=on/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "nobody/unpriced", TUBER_TRIAL: "on" }), /no price/);
  assert.throws(() => assertPaidGuard({ TUBER_LIVE_MODEL: "anthropic/auto", TUBER_TRIAL: "on" }), /not Auto Router/);
  assert.throws(() => assertPaidGuard({ TUBER_TRIAL: "on" }), /TUBER_LIVE_MODEL/);
});
