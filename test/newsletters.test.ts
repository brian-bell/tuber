import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { mailHeaders } from "../src/email.js";
import { suiteVersion } from "../src/model/checks.js";
import { classify, editSkipList, judgeWith, skipList } from "../src/newsletters.js";
import { config, ledger } from "./fakes.js";
import { mail, newsletter, PARAGRAPH } from "./mail.js";
import { says } from "./models.js";

// Intent: the remit, "Skip The Weekly Ledger and Nora Penrose ... Keep
// importing Garden Notes", and the agent's spec, "Newsletter rules first;
// the model sees only sender and subject, and with no model an unclear email
// stays in your inbox. Tuber's skip list, editable by chat or command."

const verdict = (options: Parameters<typeof mail>[0], skipped = skipList(ledger())) => classify(mailHeaders(mail(options)), skipped);
const bulk = { "List-Unsubscribe": "<https://shop.example/u>" };

test("the two named writers are left alone, by sender name or address only", () => {
  for (const from of [
    "The Weekly Ledger <weeklyledger+deepdives@substack.com>",
    "Sam <weeklyledger@substack.com>",
    "Nora Penrose's Newsletter <norapenrose@substack.com>",
  ]) {
    assert.equal(classify(mailHeaders(newsletter({ from })), skipList(ledger())), "skipped", from);
  }
  assert.equal(classify(mailHeaders(newsletter({ subject: "Replying to Nora Penrose" })), skipList(ledger())), "newsletter");
});

test("rules settle what they can and leave the rest unclear", () => {
  assert.equal(classify(mailHeaders(newsletter()), []), "newsletter");
  assert.equal(verdict({ from: "Garden Notes <post@garden.example>", html: "" }), "newsletter");
  assert.equal(verdict({ from: "Morning Notes <notes@mail.beehiiv.com>", headers: bulk, html: "" }), "newsletter");
  // A service's own mail that cannot be unsubscribed from: a confirmation or a sign-in code.
  assert.equal(verdict({ from: "Morning Notes <notes@mail.beehiiv.com>", subject: "Confirm your subscription", html: "" }), "other");
  assert.equal(verdict({ from: "Morning Notes <hello@morningnotes.example>", headers: { "X-Beehiiv-Type": "automation" }, html: "" }), "other");
  // Substack's own mail that is no post: a sign-in code.
  assert.equal(verdict({ from: "Substack <no-reply@substack.com>", html: "" }), "other");
  assert.equal(verdict({ from: "A Friend <friend@example.com>", html: "" }), "other");
  assert.equal(verdict({ from: "Shop <hello@shop.example>", headers: bulk, html: "" }), "unclear");
});

test("the skip list is kept, edited by name and refuses an entry that would match anyone", () => {
  const kept = ledger();

  assert.equal(editSkipList(kept), "Left in your inbox: The Weekly Ledger, Nora Penrose.");
  editSkipList(kept, "add", "Ada Writes");
  editSkipList(kept, "remove", "nora penrose");

  assert.deepEqual(skipList(kept), ["The Weekly Ledger", "Ada Writes"]);
  assert.equal(classify(mailHeaders(newsletter()), skipList(kept)), "skipped");
  assert.match(editSkipList(kept, "add", "a"), /too short/);
  assert.equal(skipList(kept).length, 2);
  assert.equal(editSkipList(kept, "remove", "Nobody Here"), "Nobody Here is not on the skip list.");
});

test("the model is told the sender and subject and nothing of the text", async () => {
  const kept = ledger();
  kept.recordCheck("anthropic:claude-opus-5-5", suiteVersion(), true, "2026-12-15T00:00:00Z");
  const model = new MockLanguageModelV4({ doGenerate: says("Newsletter.") });
  const judge = judgeWith(config(), kept, "anthropic:claude-opus-5-5", () => ({ model, reasoning: "low" }));

  assert.equal(await judge!(mailHeaders(newsletter({ subject: "Spring sale" }))), "newsletter");

  const sent = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  assert.match(sent, /Ada Writes <adawrites@substack\.com>/);
  assert.match(sent, /Spring sale/);
  assert.equal(sent.includes(PARAGRAPH.slice(0, 40)), false);
  assert.equal(sent.includes("adawrites.substack.com/p/"), false);
});

test("there is no judge without a key or a passed check", () => {
  const make = () => ({ model: new MockLanguageModelV4(), reasoning: "low" as const });

  assert.equal(judgeWith(config(), ledger(), "anthropic:claude-opus-5-5", make), undefined);
  assert.equal(judgeWith(config({ ANTHROPIC_API_KEY: "" }), ledger(), "anthropic:claude-opus-5-5", make), undefined);
});
