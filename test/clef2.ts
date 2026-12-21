import { baseline, ClefError, keys, type Decisions, type Example } from "./clef.js";
import type { Model } from "../src/intent/client.js";
import type { Answers } from "../src/intent/questions.js";
import { decide } from "../src/intent/policy.js";
export { decide } from "../src/intent/policy.js";
export { schema, prompts, experiment2, type Answers } from "../src/intent/questions.js";

export type TimedAnswers = { answers: Answers; ms: number };
type Predictor = (input: Example["input"]) => Promise<Answers | TimedAnswers>;

export async function runSet(cases: Example[], predict?: Predictor, model: Model = "clef") {
  const rows: (Example & { rules: Decisions; answers?: Answers; ms?: number; clef?: Decisions; jev?: Decisions })[] = [];
  for (const example of cases) {
    const rules = baseline(example.input);
    if (!predict) {
      rows.push({ ...example, rules });
      continue;
    }
    const start = performance.now();
    try {
      const result = await predict(example.input);
      const { answers, ms } = "answers" in result ? result : { answers: result, ms: Math.round(performance.now() - start) };
      rows.push({ ...example, rules, answers, ms, [model]: decide(answers, example.input) });
    } catch (error) {
      if (error instanceof ClefError) throw new ClefError(`Example ${rows.length + 1}/${cases.length}. ${error.message}`);
      throw error;
    }
  }

  const models = predict ? ["rules", model] as const : ["rules"] as const;
  const scores = models.flatMap(model => keys.map(key => {
    let total = 0, falsePositive = 0, falseNegative = 0;
    const errors: number[] = [];
    for (const [index, row] of rows.entries()) {
      const expected = row.expected[key];
      if (expected === undefined) continue;
      total++;
      const actual = row[model]![key];
      if (actual === expected) continue;
      errors.push(index);
      if (actual) falsePositive++;
      else falseNegative++;
    }
    return { model, key, total, correct: total - errors.length, falsePositive, falseNegative, errors };
  }));
  const times = rows.flatMap(row => row.ms === undefined ? [] : [row.ms]).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
  const latencyMs = times.length ? { median: percentile(0.5), p95: percentile(0.95) } : undefined;
  return { scores, latencyMs, rows };
}
