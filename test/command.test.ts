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
