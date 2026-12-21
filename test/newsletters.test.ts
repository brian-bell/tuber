import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { mailHeaders } from "../src/email.js";
import { checkKey } from "../src/model/checks.js";
import { parseSpec } from "../src/model/providers.js";
import { classify, editSenders, judgeWith, senders } from "../src/newsletters.js";
import { config, ledger } from "./fakes.js";
import { mail, newsletter, PARAGRAPH } from "./mail.js";
import { says } from "./models.js";

// Intent: the owner's rule that named senders stay in the inbox and another is
// always imported, and the agent's spec, "Newsletter rules first; the model sees
// only sender and subject, and with no model an unclear email stays in your
// inbox. Tuber's skip list, editable by chat or command." The names are data on
// the owner's machine, so none is in the code.

const verdict = (options: Parameters<typeof mail>[0], kept: string[] = []) => classify(mailHeaders(mail(options)), [], kept);
const bulk = { "List-Unsubscribe": "<https://shop.example/u>" };

test("a skipped sender is left alone, matched by sender name or address only", () => {
  const skipped = ["The Weekly Ledger", "Nora Penrose"];
  for (const from of [
    "The Weekly Ledger <weeklyledger+deepdives@substack.com>",
    "Sam <weeklyledger@substack.com>",
    "Nora Penrose's Newsletter <norapenrose@substack.com>",
  ]) {
    assert.equal(classify(mailHeaders(newsletter({ from })), skipped), "skipped", from);
  }
  assert.equal(classify(mailHeaders(newsletter({ subject: "Replying to Nora Penrose" })), skipped), "newsletter");
});

test("rules settle what they can and leave the rest unclear", () => {
  assert.equal(classify(mailHeaders(newsletter()), []), "newsletter");
  assert.equal(verdict({ from: "Garden Notes <post@garden.example>", html: "" }, ["Garden Notes"]), "newsletter");
  assert.equal(verdict({ from: "Morning Notes <notes@mail.beehiiv.com>", headers: bulk, html: "" }), "newsletter");
  // A service's own mail that cannot be unsubscribed from: a confirmation or a sign-in code.
  assert.equal(verdict({ from: "Morning Notes <notes@mail.beehiiv.com>", subject: "Confirm your subscription", html: "" }), "other");
  assert.equal(verdict({ from: "Morning Notes <hello@morningnotes.example>", headers: { "X-Beehiiv-Type": "automation" }, html: "" }), "other");
  // Substack's own mail that is no post: a sign-in code.
  assert.equal(verdict({ from: "Substack <no-reply@substack.com>", html: "" }), "other");
  assert.equal(verdict({ from: "A Friend <friend@example.com>", html: "" }), "other");
  assert.equal(verdict({ from: "Shop <hello@shop.example>", headers: bulk, html: "" }), "unclear");
});

test("both lists start empty, are kept, edited by name and refuse an entry that would match anyone", () => {
  const kept = ledger();
  assert.equal(editSenders(kept, "skip"), "The skip list is empty.");
  assert.equal(editSenders(kept, "keep"), "The keep list is empty.");

  editSenders(kept, "skip", "add", "The Weekly Ledger");
  editSenders(kept, "skip", "add", "Nora Penrose");
  editSenders(kept, "skip", "add", "Ada Writes");
  editSenders(kept, "skip", "remove", "nora penrose");

  assert.deepEqual(senders(kept, "skip"), ["The Weekly Ledger", "Ada Writes"]);
  assert.equal(classify(mailHeaders(newsletter()), senders(kept, "skip")), "skipped");
  assert.equal(editSenders(kept, "keep", "add", "Garden Notes"), "Always imported: Garden Notes.");
  assert.equal(senders(kept, "skip").length, 2);
  assert.match(editSenders(kept, "skip", "add", "a"), /too short/);
  assert.equal(editSenders(kept, "keep", "remove", "Nobody Here"), "Nobody Here is not on the keep list.");
});

test("the model is told the sender and subject and nothing of the text", async () => {
  const kept = ledger();
  kept.recordCheck("anthropic/claude-opus-5.5", checkKey(config(), parseSpec("anthropic/claude-opus-5.5")!), true, "2026-12-15T00:00:00Z");
  const model = new MockLanguageModelV4({ doGenerate: says("Newsletter.") });
  const judge = judgeWith(config(), kept, "anthropic/claude-opus-5.5", () => ({ model, reasoning: "low" }));

  assert.equal(await judge!(mailHeaders(newsletter({ subject: "Spring sale" }))), "newsletter");

  const sent = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  assert.match(sent, /Ada Writes <adawrites@substack\.com>/);
  assert.match(sent, /Spring sale/);
  assert.equal(sent.includes(PARAGRAPH.slice(0, 40)), false);
  assert.equal(sent.includes("adawrites.substack.com/p/"), false);
});

test("there is no judge without a key or a passed check", () => {
  const make = () => ({ model: new MockLanguageModelV4(), reasoning: "low" as const });

  assert.equal(judgeWith(config(), ledger(), "anthropic/claude-opus-5.5", make), undefined);
  assert.equal(judgeWith(config({ ANTHROPIC_API_KEY: "" }), ledger(), "anthropic/claude-opus-5.5", make), undefined);
});
