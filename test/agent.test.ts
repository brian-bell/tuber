import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { runTurn, type AgentDeps } from "../src/model/agent.js";
import { BriefingChat } from "../src/briefings/chat.js";
import { ChangeGate } from "../src/briefings/gate.js";
import { ledger, Library } from "./fakes.js";
import { MockLanguageModelV4 } from "ai/test";
import { advisoryFacts, diagnosisFacts, inboxFacts, notesFacts, savedFacts, versionFacts } from "../src/chat/facts.js";
import { callsThenSays, says } from "./models.js";

// Intent: the spec, the model gets "fixed tools only" (no shell, no
// send, no promote), "text never passes through the model", and the remit's rule
// "never invent body text".

function deps(library: Library): AgentDeps {
  const store = ledger();
  return {
    client: library,
    importer: new Importer(library, store, { baseUrl: "https://readinglite.ai", sleep: async () => {} }),
    gate: new DeleteGate(library, store, "https://readinglite.ai"),
    baseUrl: "https://readinglite.ai",
    status: async () => "ok",
    briefings: new BriefingChat({
      ledger: store,
      chat: { sendMessage: async () => 0 },
      ownerId: 1,
      statusDir: "/nonexistent",
      read: { fetch, page: undefined },
      writer: () => ({ unavailable: "test" }),
      fetch,
      now: () => new Date("2026-12-23T12:05:00Z"),
      gate: new ChangeGate(),
      scope: () => "",
    }),
  };
}

test("the model is offered these tools and no others", async () => {
  const model = callsThenSays("status", {}, "All good.");

  await runTurn({ model, reasoning: "low" }, deps(new Library()), "how are you?");

  assert.deepEqual(
    model.doGenerateCalls[0]!.tools!.map((tool) => tool.name),
    ["import_url", "get_reading", "list_inbox", "get_inbox_item", "get_diagnostics", "ask_to_delete_reading", "status", "propose_briefing_change", "run_briefing", "latest_version", "release_notes", "advisories"],
  );
  assert.equal(model.doGenerateCalls[0]!.reasoning, "low");
});

test("an inbox item reaches the model without its text", async () => {
  const model = callsThenSays("get_inbox_item", { item_id: "in_letter" }, "It is The Sunday letter.");

  await runTurn({ model, reasoning: "low" }, deps(new Library()), "what is in_letter?");

  const sent = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  assert.match(sent, /The Sunday letter/);
  assert.doesNotMatch(sent, /Dear reader/);
});

test("an import the model asked for is answered with the link the code built", async () => {
  const url = "https://paulgraham.com/greatwork.html";
  const model = callsThenSays("import_url", { url }, "Saved to https://example.com/made-up");

  const reply = await runTurn({ model, reasoning: "low" }, deps(new Library()), `keep ${url} for me`);

  assert.equal(reply, "[How to do great work](https://readinglite.ai/readings/rd_new1)\nPick work you are curious about.");
});

// Intent: the captain's answer "Pass it to the chat; let more messages try tools first": a turn in which the model calls no tool has no answer of its own.
test("a turn with no tool call has no answer, so the caller can hand the message to the chat", async () => {
  const model = new MockLanguageModelV4({ doGenerate: async () => says("I have no tool for that.") });

  assert.equal(await runTurn({ model, reasoning: "low" }, deps(new Library()), "latest cobol?"), undefined);
});

// Intent: the captain's answer "Remember titles, versions, dates, advisory numbers and links for a day": only code-written facts are collected, never an excerpt.
test("a saved link leaves its title, status and link as facts and none of its excerpt", async () => {
  const url = "https://paulgraham.com/greatwork.html";
  const facts: string[] = [];

  await runTurn({ model: callsThenSays("import_url", { url }, "Saved."), reasoning: "low" }, deps(new Library()), `keep ${url} for me`, facts);

  assert.equal(facts.length, 1);
  assert.match(facts[0]!, /^Saved "How to do great work" \(\w+\) https:\/\/readinglite\.ai\/readings\/rd_new1$/);
  assert.doesNotMatch(facts.join("\n"), /curious/);
});

// Intent: the same choice: a link that did not save is not remembered as saved, and inbox and diagnostic answers leave a title and a link.
test("a link that failed or was only staged is not remembered as saved, and the inbox and diagnostics leave titles and links", () => {
  const link = "https://readinglite.ai/readings/rd_1";
  assert.deepEqual(savedFacts({ title: "An essay", status: "ready", publicUrl: link }), [`Saved "An essay" (ready) ${link}`]);
  assert.deepEqual(savedFacts({ title: "An essay", status: "failed", publicUrl: link }), [`Link "An essay" (failed) ${link}`]);
  assert.deepEqual(savedFacts({ status: "staged", publicUrl: link }), [`Link (staged) ${link}`]);
  assert.deepEqual(inboxFacts("https://readinglite.ai", [{ id: "in_1", title: "A newsletter", text: "Body text that must not be kept." }]), ["Inbox item \"A newsletter\" https://readinglite.ai/inbox/in_1"]);
  assert.deepEqual(diagnosisFacts("https://readinglite.ai", "rd_1", { status: "failed", error: "long detail" }), [`Reading rd_1 import status: failed ${link}`]);
});

test("lookup results become facts of version, date and link, or advisory numbers, never a summary", () => {
  assert.deepEqual(versionFacts([{ label: "Spring Boot", value: "4.2.0", date: "2026-11-19T22:00:24.000Z", url: "https://github.com/spring-projects/spring-boot/releases/tag/v4.2.0" }]), ["Spring Boot 4.2.0 (2026-11-19) https://github.com/spring-projects/spring-boot/releases/tag/v4.2.0"]);
  assert.deepEqual(notesFacts({ label: "Claude Code", version: "2.1.0", title: "v2.1.0", date: "2026-12-01T00:00:00Z", link: "https://github.com/anthropics/claude-code/releases/tag/v2.1.0", text: "Breaking: the old flag is gone." }), ["Claude Code 2.1.0: v2.1.0 (2026-12-01) https://github.com/anthropics/claude-code/releases/tag/v2.1.0"]);
  assert.deepEqual(advisoryFacts({ advisories: [{ ids: ["RUSTSEC-2021-0072", "GHSA-xxxx"], title: "Task dropped in wrong thread", date: "2021-07-07", link: "https://rustsec.org/advisories/RUSTSEC-2021-0072.html" }], notReached: [] }), ["RUSTSEC-2021-0072, GHSA-xxxx: Task dropped in wrong thread (2021-07-07) https://rustsec.org/advisories/RUSTSEC-2021-0072.html"]);
});

// Intent: the captain's answer "Remember titles, versions, dates, advisory numbers and links for a day": an inbox item looked up by id leaves its title and link, and body text never.
test("an inbox item looked up by its id leaves its title and link as facts, and none of its text", async () => {
  const facts: string[] = [];

  await runTurn({ model: callsThenSays("get_inbox_item", { item_id: "in_9" }, "It is a letter."), reasoning: "low" }, deps(new Library()), "what is inbox item in_9?", facts);

  assert.deepEqual(facts, ['Inbox item "The Sunday letter" https://readinglite.ai/inbox/in_9']);
});

// Intent: the same choice: a lookup that finds nothing is still remembered, so "and for hyper?" has a subject, and it still says when a source was not reached.
test("an advisory lookup that finds none is a fact naming the package, and says when a source was not reached", () => {
  assert.deepEqual(advisoryFacts({ advisories: [], notReached: [] }, "tokio"), ["No advisories found for tokio"]);
  assert.deepEqual(advisoryFacts({ advisories: [], reached: ["OSV"], notReached: ["GitHub advisories (not readable)"] }, "tokio"), ["No advisories found for tokio in OSV; not reached: GitHub advisories (not readable)"]);
  // Nothing answered: the lookup was not done, and it is never remembered as "none found".
  const none = advisoryFacts({ advisories: [], reached: [], notReached: ["GitHub advisories (not readable)", "OSV (timed out)"] }, "tokio");
  assert.equal(none.length, 1);
  assert.match(none[0]!, /could not be done/);
  assert.doesNotMatch(none[0]!, /No advisories found/);
  assert.match(none[0]!, /OSV \(timed out\)/);
});
