import { randomUUID } from "node:crypto";

// Part durable-questions of TUBE-139's approved plan. A question the owner may answer is a ledger row (src/ledger.ts, `questions`) and a kernel task that
// sleeps on one answer signal until the question's deadline. Only the task's kind and ref reach the kernel's file.
export const ANSWER_WINDOW_MS = 10 * 60_000;

export type QuestionKind = "delete" | "change" | "which";

// What the kernel does for a question; the bot attaches it once the kernel is open.
export interface QuestionLink {
  // Starts the task that sleeps for `ms` on the question's answer.
  open(kind: QuestionKind, ref: string, ms: number): Promise<void>;
  // Delivers the one answer, which ends the task. Never throws: a task that is gone has nothing to end.
  settle(ref: string, decision: "yes" | "no" | "other"): Promise<void>;
}

export const newRef = (kind: QuestionKind): string => `${kind}:${randomUUID()}`;
