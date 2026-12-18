import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { Slot } from "../src/build/slot.js";

// Intent: the captain's choice that checks are queued one at a time (TUBE-53 decision "background-serial"),
// and that a checker a lost caller may still occupy is not used meanwhile.

const later = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("uses of the checker run one at a time, in the order they asked", async () => {
  const slot = new Slot();
  const log: string[] = [];
  const use = (name: string, ms: number) => slot.use(undefined, async () => (log.push(`${name} in`), await later(ms), log.push(`${name} out`)));
  await Promise.all([use("a", 30), use("b", 5), use("c", 5)]);
  assert.deepEqual(log, ["a in", "a out", "b in", "b out", "c in", "c out"]);
});

test("a use that is stopped while it waits never runs, and the uses behind it still wait for the one ahead", async () => {
  const slot = new Slot();
  const log: string[] = [];
  const first = slot.use(undefined, async () => (log.push("first in"), await later(60), log.push("first out")));
  const stop = new AbortController();
  const queued = slot.use(stop.signal, async () => void log.push("queued ran"));
  const third = slot.use(undefined, async () => void log.push("third in"));
  await later(5);
  stop.abort();
  // Answered at once, not when the first use is over.
  assert.equal(await queued, undefined);
  assert.deepEqual(log, ["first in"]);
  await Promise.all([first, third]);
  assert.deepEqual(log, ["first in", "first out", "third in"]);
});

test("a use waits while the checker may still be occupied by a caller that was lost", async () => {
  let occupied = true;
  const slot = new Slot(() => occupied, 5);
  let ran = false;
  const use = slot.use(undefined, async () => void (ran = true));
  await later(40);
  assert.equal(ran, false);
  occupied = false;
  await use;
  assert.equal(ran, true);
});

test("a use that has had its turn, or left, keeps no listener on the signal that outlives it", async () => {
  const slot = new Slot();
  const stop = new AbortController();
  const gone = new AbortController();
  const first = slot.use(undefined, async () => later(30));
  const done = slot.use(stop.signal, async () => undefined);
  const left = slot.use(gone.signal, async () => undefined);
  gone.abort();
  await Promise.all([first, done, left]);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  assert.equal(getEventListeners(gone.signal, "abort").length, 0);
});
