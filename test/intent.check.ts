import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { original, policySchema, shadowPolicy } from "../src/intent/policy.js";
import { version } from "../src/intent/shadow.js";
import { blockers, EvaluationError, climb, compare, evaluate, replay, review } from "./intent-eval.js";

function main() {
  const { values } = parseArgs({ options: {
    results: { type: "string", default: "jev2-results.json" }, shadow: { type: "string" }, labels: { type: "string" },
    check: { type: "boolean" }, start: { type: "string" }, frozen: { type: "boolean" }, json: { type: "boolean" },
  } });
  const read = (path: string) => {
    try { return readFileSync(path, "utf8"); }
    catch { throw new EvaluationError("Cannot read an input. Supply a full Jev 2 report with --results and check any optional file paths."); }
  };
  const { development, holdout } = replay(read(values.results));
  const feedback = review(values.shadow ? read(values.shadow) : "", values.labels ? JSON.parse(read(values.labels)) : []);
  const prior = values.start ? JSON.parse(read(values.start)) : undefined;
  if (values.start && prior?.version !== version) throw new EvaluationError("Incompatible prior report.");
  const start = prior ? policySchema.parse(prior.policy) : original;
  const training = [...development, ...feedback.training];
  const { policy, steps, trials } = values.frozen
    ? { policy: start, steps: [{ policy: start, loss: evaluate(training, start).loss }], trials: 0 }
    : climb(training, start);
  const sets = { development: compare(development, policy), holdout: compare(holdout, policy) };
  const shadow = feedback.compare(policy);
  const reviewed = [feedback.training, feedback.validation].map((rows, i) => ({
    split: i ? "validation" : "train", total: rows.length,
    current: evaluate(rows, shadowPolicy), candidate: evaluate(rows, policy),
  })).filter(s => s.total);
  const warnings = [
    ...Object.entries(sets).flatMap(([name, set]) => blockers(set.shadow, set.candidate).map(w => name + " " + w)),
    ...reviewed.flatMap(s => blockers(s.current, s.candidate).map(w => s.split + " " + w)),
  ];
  if (values.check && warnings.length) process.exitCode = 1;
  const report = { version, policy, steps, trials, sets, shadow, reviewed, warnings };
  if (values.json) return console.log(JSON.stringify(report, null, 2));

  console.log("Offline Jev experiment 2 replay. No deployment or API calls.");
  console.log("Trials", trials, "Training steps", steps.length - 1, "Candidate", policy);
  for (const [name, scores] of Object.entries(sets)) {
    console.log(name);
    console.table(scores.candidate.counts.map(({ key, total, fp, fn }, i) => {
      const correct = (row: typeof scores.candidate) => total - row.counts[i]!.fp - row.counts[i]!.fn;
      return { key, total, rules: correct(scores.rules), original: correct(scores.original),
        shadow: correct(scores.shadow), candidate: total - fp - fn, fp, fn };
    }));
    console.log("Fixed", scores.fixed.length, "Regressions", scores.regressions);
    console.log("Regressions vs shadow", scores.shadowRegressions);
    console.log("Remaining errors", scores.candidate.errors);
  }
  if (warnings.length) console.log("Regressions against the default shadow policy", warnings);
  if (values.shadow) {
    const { differences, ...counts } = shadow;
    console.log("Shadow comparisons", counts);
    console.table(differences);
    for (const split of reviewed) {
      console.log("Reviewed", split.split, split.total, "Candidate errors", split.candidate.errors);
      console.table(split.candidate.counts);
    }
  }
}

try { main(); } catch (error) {
  console.error(error instanceof EvaluationError ? error.message : "Evaluation failed. Check the Jev 2 report, options, shadow log and label file against the README.");
  process.exitCode = 1;
}
