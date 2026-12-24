import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPaidGuard, failureLines, redact, sourceLines } from "./live/paid-guard.js";
import { checkProof } from "./live/proof.js";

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
const token = "cfut_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const botWorld = (reply: string, saved: { sources: never[] }[] = []) => ({
  say: async () => reply,
  chat: { texts: [reply] },
  store: { briefings: () => saved },
});

test("a failed proof run writes no raw bot reply at either sink, and a failing check's lines carry no token", async () => {
  const reply = `Model unavailable: 401 {"errors":[{"message":"bad ${token}"}]}`;
  const sink: string[] = [];
  const gateway = { finder: [], route: 0 };
  let thrown: unknown;
  await checkProof(botWorld(reply), "Every Monday at 8 send me a briefing on LLM engineering.", gateway, (line) => sink.push(line)).catch((error) => { thrown = error; });
  assert.ok(thrown instanceof Error, "the proof refuses a gateway error reply");
  const lines = [...sink, ...failureLines(Object.assign(thrown, { name: `Err ${token}` }), [token], { finder: 0, route: 0, refused: ["HTTP 401"], botMessages: 1 })];
  assert.deepEqual(sink, []);
  assert.equal(lines.join("\n").includes("Model unavailable"), false);
  assert.equal(lines.join("\n").includes(token), false);
  assert.deepEqual(lines, [
    "FAILED: Err [removed]: exactly one complete question went to the owner 0 !== 1 ",
    "gateway requests seen: 0 finder, 0 tool route; gateway answers: HTTP 401",
    "the bot sent 1 messages; none are kept here",
  ]);
});

test("the checked source summary keeps only the source lines of the question", () => {
  assert.deepEqual(sourceLines(`Model unavailable: 401 ${token}\nProjects: a/b releases\nSearches: x\nReply yes to do it`), ["Projects: a/b releases", "Searches: x"]);
});

// Intent: TUBE-188 review, "reject a blank value after trimming": production trims the gateway name to absent and sends the default that was refused.
test("a paid start refuses a missing or whitespace-only gateway name", () => {
  const base = { TUBER_LIVE_MODEL: "anthropic/claude-opus-5.5", TUBER_TRIAL: "on" };
  for (const gateway of [undefined, "", " ", "\t "]) assert.throws(() => assertPaidGuard({ ...base, TUBER_CLOUDFLARE_GATEWAY: gateway }), /TUBER_CLOUDFLARE_GATEWAY/);
});
