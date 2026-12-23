import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../src/command.js";

// Intent: the remit, '"repair: <reading link>" means repair that failed reading'.
// For an inbox link, the plan that "repair <inbox link>" reads a staged item again.

test("repair names one reading by link or id, with or without the colon", () => {
  for (const text of ["repair: https://readinglite.ai/readings/rd_QSY7FCFSZ3", "Repair https://readinglite.ai/readings/rd_QSY7FCFSZ3", "/repair rd_QSY7FCFSZ3"]) {
    assert.deepEqual(parseCommand(text), { kind: "repair", id: "rd_QSY7FCFSZ3" }, text);
  }
});

test("repair names one inbox item by link or id", () => {
  for (const text of ["repair https://readinglite.app/inbox/in_rd_PJ84883PQB", "repair: <https://readinglite.ai/inbox/in_rd_PJ84883PQB>", "/repair in_rd_PJ84883PQB."]) {
    assert.deepEqual(parseCommand(text), { kind: "repair", id: "in_rd_PJ84883PQB" }, text);
  }
});

test("words around it go to the model instead", () => {
  for (const text of ["don't repair rd_QSY7FCFSZ3", "repair rd_QSY7FCFSZ3 tomorrow, not now"]) {
    assert.equal(parseCommand(text).kind, "free", text);
  }
});

// Intent: the TUBE-40 plan, "invoke them with /skill run <slug>": skills run only
// from the explicit /skill command, and a link inside it is the skill's input.
test("only /skill list and /skill run <name> <text> name a skill", () => {
  assert.deepEqual(parseCommand("/skill list"), { kind: "skill", action: "list" });
  assert.deepEqual(parseCommand("/skill run Numbered-Links https://a.com/x\nhttps://b.com/y"), {
    kind: "skill",
    action: "run",
    slug: "numbered-links",
    text: "https://a.com/x\nhttps://b.com/y",
  });
  assert.deepEqual(parseCommand("/skill run numbered-links"), { kind: "skill", action: "run", slug: "numbered-links", text: "" });
  assert.deepEqual(parseCommand("/skill"), { kind: "skill", action: "usage" });
  assert.deepEqual(parseCommand("/skill remove numbered-links"), { kind: "skill", action: "usage" });
  for (const text of ["skill list", "run the numbered-links skill", "please /skill list"]) {
    assert.equal(parseCommand(text).kind, "free", text);
  }
});

test("a bare link still imports", () => {
  assert.deepEqual(parseCommand("https://paulgraham.com/greatwork.html"), { kind: "import", urls: ["https://paulgraham.com/greatwork.html"] });
});

// Intent: TUBE-130, "sweep failed" is a fixed command, and words around it go to the model.
test("sweep failed is its own fixed command, with or without the slash", () => {
  for (const text of ["sweep failed", "/sweep failed", "Sweep Failed"]) assert.deepEqual(parseCommand(text), { kind: "sweep-failed" }, text);
  assert.equal(parseCommand("sweep failed readings please").kind, "free");
  assert.deepEqual(parseCommand("sweep"), { kind: "sweep" });
});
