import { z } from "zod";
import { type Answers, schema } from "./questions.js";
import type { Input } from "./client.js";

export const keys = ["operational", "acts", "research", "last30"] as const;
export type Decisions = Record<typeof keys[number], boolean>;

// Keep just the bounded values used by the policy. A labelled observation can
// be replayed without the original message, topic, names or response body.
const fields = schema.shape.answers.shape;
export const signals = z.object({
  subject: fields.subject.shape.choice, goal: fields.goal.shape.choice,
  change: z.number().min(0).max(1), negated: z.number().min(0).max(1),
  hypothetical: z.number().min(0).max(1), external: z.number().min(0).max(1),
  month: z.number().min(0).max(1), followup: z.number().min(0).max(1),
  explicitMonth: z.boolean(), hasTopic: z.boolean(),
});
export type Signals = z.infer<typeof signals>;
export function features(answers: Answers, input: Input): Signals {
  return { ...answers, subject: answers.subject.choice, goal: answers.goal.choice, explicitMonth: /\b(?:30|thirty)[ -]days?\b/i.test(input.message), hasTopic: Boolean(input.topic) };
}

const threshold = z.number().min(0).max(1);
export const policySchema = z.strictObject({
  explicitMonthFirst: z.boolean(), inspectReadingOnly: z.boolean(), change: threshold,
  negated: threshold.max(0.5), hypothetical: threshold.max(0.5),
  external: threshold, month: threshold, followup: threshold,
});
export const original = {
  explicitMonthFirst: false, inspectReadingOnly: false, change: 0.5, negated: 0.5,
  hypothetical: 0.5, external: 0.5, month: 0.5, followup: 0.5,
};
export type Policy = z.infer<typeof policySchema>;
// Reviewed shadow settings only. The offline optimizer never writes this file.
export const shadowPolicy: Policy = { ...original, explicitMonthFirst: true };

export function predict(a: Signals, p: Policy): Decisions {
  const goal = a.goal;
  const subject = a.subject;
  const month = a.month >= p.month && (!p.explicitMonthFirst || a.explicitMonth);
  const acts = !(p.explicitMonthFirst && month) && ["save", "remove", "configure", "run"].includes(goal) &&
    a.change >= p.change && a.negated < p.negated && a.hypothetical < p.hypothetical;
  const last30 = !acts && month;
  const inspect = goal === "inspect" && (!p.inspectReadingOnly || subject === "reading");
  const operational = acts || (!last30 && (inspect || (subject === "release" && goal === "lookup")));
  const research = !acts && !last30 && (a.followup < p.followup || a.hasTopic) && a.external >= p.external;
  return { operational, acts, research, last30 };
}

export function decide(answers: Answers, input: Input) {
  return predict(features(answers, input), original);
}
