// Jev 2 paces attempts across splits and resumes valid results after throttling.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { examples } from "./clef.js";
import { heldOut } from "./clef2-cases.js";
import { experiment2, runSet } from "./clef2.js";
import { jevSession } from "./jev2-session.js";

const answers = {
  subject: { choice: "reading", confidence: 1, probabilities: { reading: 1, briefing: 0, release: 0, public: 0, other: 0 } },
  goal: { choice: "save", confidence: 1, probabilities: { save: 1, remove: 0, configure: 0, run: 0, inspect: 0, lookup: 0, discuss: 0 } },
  change: 1, negated: 0, hypothetical: 0, external: 0, month: 0, followup: 0,
};
// The development set is the route cases and grows with them; the 429 lands on the 90th held-out example whatever its size.
const BEFORE_HOLDOUT = examples.length;
function simulate(fail: (attempt: number) => Response | undefined, file = ":memory:") {
  let now = 0;
  const starts: number[] = [];
  const predict = experiment2("a".repeat(32), "test-token", async () => {
    starts.push(now);
    now += 103;
    return fail(starts.length) ?? Response.json({ answers });
  }, "jev");
  return { starts, ...jevSession(predict, file, {
    now: () => now, wait: async ms => { now += ms; }, log: () => {},
  }) };
}

test("429 on holdout 90 honors Retry-After, excludes waiting from latency and scores every example", async t => {
  const session = simulate(n => n === BEFORE_HOLDOUT + 90 ? new Response(null, { status: 429, headers: { "Retry-After": "45" } }) : undefined);
  t.after(session.close);
  const dev = await runSet(examples, session.predict, "jev");
  const result = await runSet(heldOut, session.predict, "jev");
  assert.equal(dev.rows.length + result.rows.length, BEFORE_HOLDOUT + 240);
  assert.equal(session.starts.length, BEFORE_HOLDOUT + 241);
  assert.equal(session.stats.retries, 1);
  for (const [i, start] of session.starts.entries()) {
    if (i) assert.ok(start - session.starts[i - 1]! >= 334);
  }
  assert.equal(session.starts[BEFORE_HOLDOUT + 90]! - session.starts[BEFORE_HOLDOUT + 89]!, 45_103);
  assert.equal(result.rows[89]!.ms, 103);
});

test("retry exhaustion preserves the responses before the 90th held-out example across a restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "jev2-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "checkpoint.sqlite");
  const first = simulate(n => n >= BEFORE_HOLDOUT + 90 ? new Response(null, { status: 429 }) : undefined, file);
  try {
    await runSet(examples, first.predict, "jev");
    await assert.rejects(runSet(heldOut, first.predict, "jev"), /Example 90\/240.*429/);
    assert.deepEqual(first.stats, { saved: BEFORE_HOLDOUT + 89, resumed: 0, retries: 3 });
    assert.deepEqual(first.starts.slice(-3).map((start, i) => start - first.starts[BEFORE_HOLDOUT + 89 + i]!), [15103, 30103, 60103]);
  } finally {
    first.close();
  }
  const second = simulate(() => undefined, file);
  try {
    await runSet(examples, second.predict, "jev");
    const result = await runSet(heldOut, second.predict, "jev");
    assert.equal(result.rows.length, 240);
    assert.deepEqual(second.stats, { saved: 151, resumed: BEFORE_HOLDOUT + 89, retries: 0 });
    assert.equal(second.starts.length, 151);
    assert.equal(result.rows[0]!.ms, 103);
    await second.predict({ ...examples[0]!.input, topic: "different context" });
    assert.equal(second.starts.length, 152);
  } finally {
    second.close();
  }
});

test("Jev 2 does not replay unsuccessful non-429 requests", async t => {
  const session = simulate(() => new Response(null, { status: 403 }));
  t.after(session.close);
  await assert.rejects(session.predict({ message: "example" }), /403/);
  assert.equal(session.starts.length, 1);
  assert.equal(session.stats.saved, 0);
});
