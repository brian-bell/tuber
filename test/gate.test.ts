import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteGate } from "../src/gate.js";
import { ledger, Library } from "./fakes.js";

// Intent: the spec, "Code, not the model, holds the gate: the bot asks
// you to confirm the reading by name, and only your yes deletes it."

function setup(now: () => number = () => 0) {
  const library = new Library();
  library.add({ id: "rd_essay", status: "ready", title: "How to do great work" });
  return { library, gate: new DeleteGate(library, ledger(), "https://readinglite.ai", now) };
}

test("asking names the reading and deletes nothing", async () => {
  const { library, gate } = setup();
  assert.equal(
    await gate.ask("rd_essay", true),
    "Delete [How to do great work](https://readinglite.ai/readings/rd_essay)? Reply yes to delete it; anything else keeps it.",
  );
  assert.deepEqual(library.deleted, []);
});

test("a yes after the question deletes that reading", async () => {
  const { library, gate } = setup();
  await gate.ask("rd_essay", true);
  gate.asked(10);

  assert.match((await gate.answer("Yes.", 11, true))!, /^Deleted /);
  assert.deepEqual(library.deleted, ["rd_essay"]);
});

test("any other message keeps the reading, and a later yes does nothing", async () => {
  const { library, gate } = setup();
  await gate.ask("rd_essay", true);
  gate.asked(10);

  assert.equal(await gate.answer("yes but which one was it?", 11, true), null);
  assert.equal(await gate.answer("yes", 12, true), null);
  assert.deepEqual(library.deleted, []);
});

test("a yes typed before the question was shown deletes nothing", async () => {
  const { library, gate } = setup();
  await gate.ask("rd_essay", true);
  gate.asked(10);

  assert.match((await gate.answer("yes", 9, true))!, /Nothing was deleted/);
  assert.deepEqual(library.deleted, []);
});

test("a yes long after the question deletes nothing", async () => {
  let now = 0;
  const { library, gate } = setup(() => now);
  await gate.ask("rd_essay", true);
  gate.asked(10);
  now = 11 * 60_000;

  assert.match((await gate.answer("yes", 11, true))!, /expired/);
  assert.deepEqual(library.deleted, []);
});
