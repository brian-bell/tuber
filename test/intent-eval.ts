import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { modelIds } from "../src/intent/client.js";
import { features, keys, original, policySchema, predict, shadowPolicy, type Decisions, type Policy, type Signals } from "../src/intent/policy.js";
import { prompts, schema } from "../src/intent/questions.js";
import { observation, prefix, route, version } from "../src/intent/shadow.js";
import { baseline, examples, type Example } from "./clef.js";
import { heldOut } from "./clef2-cases.js";

export class EvaluationError extends Error {}

export type Case = { id: string; signals: Signals; expected: Partial<Decisions>; rules?: Decisions };
export function replay(raw: string) {
  // Some earlier runs used npm without --silent.
  const report = JSON.parse(raw.slice(raw.indexOf("{")));
  if (report.experiment !== 2 || report.model !== modelIds.jev || !isDeepStrictEqual(report.prompts, prompts))
    throw new EvaluationError("Expected a Jev experiment 2 report with current prompts.");
  function load(name: string, cases: Example[]): Case[] {
    const rows = report.sets?.[name]?.rows;
    if (!Array.isArray(rows) || rows.length !== cases.length) throw new EvaluationError(`Incomplete ${name} set.`);
    return cases.map(({ input, expected, group }, index) => {
      const row = rows[index];
      if (!isDeepStrictEqual(row?.input, JSON.parse(JSON.stringify(input))) || row.group !== group ||
          !isDeepStrictEqual(row.expected, JSON.parse(JSON.stringify(expected)))) throw new EvaluationError(`Fixture mismatch in ${name} row ${index}.`);
      return { id: `${name}/${index}/${group}`, signals: features(schema.parse(row).answers, input), expected, rules: baseline(input) };
    });
  }
  return { development: load("development", examples), holdout: load("holdout", heldOut) };
}

const labels = z.array(z.strictObject({
  update: z.number().int(), split: z.enum(["train", "validation"]).default("validation"), expected: z.strictObject({
    operational: z.boolean().optional(), acts: z.boolean().optional(),
    research: z.boolean().optional(), last30: z.boolean().optional(),
  }).refine(x => Object.keys(x).length > 0),
}));

// Agreement measures routing differences only. Human labels are the sole
// source of ground truth for observations, and never enter the holdout.
export function review(journal: string, annotations: unknown = []) {
  const observations = new Map<number, z.infer<typeof observation>>();
  let failed = 0, incompatible = 0;
  for (const line of journal.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const event = JSON.parse(line.slice(prefix.length));
    if (event.version !== version) { incompatible++; continue; }
    if (event.error) { failed++; continue; }
    const row = observation.parse(event);
    if (observations.has(row.update)) throw new EvaluationError("Repeated shadow update. Supply one bot's journal without duplicates.");
    observations.set(row.update, row);
  }
  const training: Case[] = [], validation: Case[] = [];
  const seen = new Set<number>();
  for (const { update, expected, split } of labels.parse(annotations)) {
    const sample = observations.get(update);
    if (!sample || seen.has(update)) throw new EvaluationError(`Missing or duplicate observation for label ${update}.`);
    seen.add(update);
    const target = split === "train" ? training : validation;
    target.push({ id: `shadow/${update}`, expected, signals: sample.signals });
  }
  const compare = (candidate: Policy) => {
    const differences = [];
    let routeMismatch = 0, actionMismatch = 0;
    for (const x of observations.values()) {
      const d = predict(x.signals, candidate);
      if (route(d) !== x.actual) routeMismatch++;
      if (d.acts !== x.rulesAct) actionMismatch++;
      if (route(d) !== x.actual || d.acts !== x.rulesAct || x.predicted !== x.actual || x.acts !== x.rulesAct) {
        differences.push({ update: x.update, actual: x.actual, observed: x.predicted, candidate: route(d),
          rulesAct: x.rulesAct, observedAct: x.acts, candidateAct: d.acts, labelled: seen.has(x.update) });
      }
    }
    return { observed: observations.size, failed, incompatible, routeMismatch, actionMismatch, training: training.length, validation: validation.length, differences };
  };
  return { training, validation, compare };
}

export function evaluate(rows: Case[], policy: Policy | "rules") {
  const counts = keys.map(key => ({ key, total: 0, fp: 0, fn: 0 }));
  const errors: string[] = [];
  for (const row of rows) {
    const result = policy === "rules" ? row.rules : predict(row.signals, policy);
    if (!result) throw new EvaluationError("No rule baseline for a shadow observation.");
    for (const count of counts) {
      const key = count.key;
      if (row.expected[key] === undefined) continue;
      count.total++;
      if (row.expected[key] === result[key]) continue;
      const kind = result[key] ? "fp" : "fn";
      count[kind]++;
      errors.push(`${row.id}/${key}/${kind}`);
    }
  }
  // Equal weight per decision. A new action false positive also vetoes a step.
  const labelled = counts.filter(c => c.total > 0);
  const loss = labelled.reduce((sum, c) => sum + (c.fp + c.fn) / c.total, 0) / Math.max(1, labelled.length);
  return { counts, loss, errors };
}

export function climb(training: Case[], start: Policy = original) {
  let policy = policySchema.parse(start);
  let current = evaluate(training, policy);
  const steps = [{ policy, loss: current.loss }];
  let trials = 0;
  for (;;) {
    let best = current, next = policy;
    for (const key of Object.keys(policy) as (keyof Policy)[]) {
      const grid = typeof policy[key] === "boolean" ? [!policy[key]] : [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9];
      for (const value of grid) {
        if (value === policy[key]) continue;
        const candidate = { ...policy, [key]: value };
        if (!policySchema.safeParse(candidate).success) continue;
        trials++;
        const score = evaluate(training, candidate);
        if (score.loss >= best.loss - 1e-12) continue;
        if (score.errors.some(e => e.endsWith("/acts/fp") && !current.errors.includes(e))) continue;
        best = score;
        next = candidate;
      }
    }
    if (best === current) break;
    policy = next;
    current = best;
    steps.push({ policy, loss: current.loss });
  }
  return { policy, steps, trials };
}

export function compare(rows: Case[], candidate: Policy) {
  const before = evaluate(rows, original);
  const after = evaluate(rows, candidate);
  const shadow = evaluate(rows, shadowPolicy);
  return {
    rules: evaluate(rows, "rules"), original: before, shadow, candidate: after,
    shadowRegressions: after.errors.filter(e => !shadow.errors.includes(e)),
    fixed: before.errors.filter(e => !after.errors.includes(e)),
    regressions: after.errors.filter(e => !before.errors.includes(e)),
  };
}

// For screening only. A passing candidate never deploys itself.
export function blockers(current: ReturnType<typeof evaluate>, candidate: ReturnType<typeof evaluate>) {
  const added = candidate.errors.filter(e => e.endsWith("/acts/fp") && !current.errors.includes(e));
  const worse = candidate.counts.filter(({ fp, fn }, i) => {
    const prior = current.counts[i]!;
    return fp + fn > prior.fp + prior.fn;
  });
  return [...added, ...worse.map(c => "more errors in " + c.key)];
}
