import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { runTurn, type AgentDeps } from "../src/model/agent.js";
import { ledger, Library } from "./fakes.js";
import { callsThenSays } from "./models.js";

// Intent: the approved plan, the model gets "fixed tools only" (no shell, no
// send, no promote), "text never passes through the model", and Tuber's rule
// "never invent body text".

function deps(library: Library): AgentDeps {
  const store = ledger();
  return {
    client: library,
    importer: new Importer(library, store, { baseUrl: "https://readinglite.ai", sleep: async () => {} }),
    gate: new DeleteGate(library, store, "https://readinglite.ai"),
    baseUrl: "https://readinglite.ai",
    status: async () => "ok",
  };
}

test("the model is offered these tools and no others", async () => {
  const model = callsThenSays("status", {}, "All good.");

  await runTurn({ model, reasoning: "low" }, deps(new Library()), [], "how are you?");

  assert.deepEqual(
    model.doGenerateCalls[0]!.tools!.map((tool) => tool.name),
    ["import_url", "get_reading", "list_inbox", "get_inbox_item", "get_diagnostics", "ask_to_delete_reading", "status"],
  );
  assert.equal(model.doGenerateCalls[0]!.reasoning, "low");
});

test("an inbox item reaches the model without its text", async () => {
  const model = callsThenSays("get_inbox_item", { item_id: "in_letter" }, "It is The Sunday letter.");

  await runTurn({ model, reasoning: "low" }, deps(new Library()), [], "what is in_letter?");

  const sent = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  assert.match(sent, /The Sunday letter/);
  assert.doesNotMatch(sent, /Dear reader/);
});

test("an import the model asked for is answered with the link the code built", async () => {
  const url = "https://paulgraham.com/greatwork.html";
  const model = callsThenSays("import_url", { url }, "Saved to https://example.com/made-up");

  const reply = await runTurn({ model, reasoning: "low" }, deps(new Library()), [], `keep ${url} for me`);

  assert.equal(reply, "[How to do great work](https://readinglite.ai/readings/rd_new1)\nPick work you are curious about.");
});
