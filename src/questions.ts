import { randomUUID } from "node:crypto";

// Part durable-questions of TUBE-139's approved plan. A question the owner may answer is a ledger row (src/ledger.ts, `questions`) and a kernel task that
// sleeps on one answer signal until the question's deadline. Only the task's kind, ref and that absolute deadline reach the kernel's file.
export const ANSWER_WINDOW_MS = 10 * 60_000;

export type QuestionKind = "delete" | "change" | "which" | "briefing";

// Where a question was put: the bot, the owner and, for a deletion, the library it was shown for. A question is answered only in its own scope.
export const questionScope = (bot: string, owner: number, library = ""): string => `${bot}:${owner}:${library}`;

// A ledger call whose failure is a storage error: the bot ends the process and keeps the unfinished update, instead of answering as if it were a reply.
export type Guarded = <T>(call: () => T) => T;
export const unguarded: Guarded = (call) => call();

// What the kernel does for a question; the bot attaches it once the kernel is open.
export interface QuestionLink {
  // Starts the task that sleeps on the question's answer until the absolute deadline `until`, the same one the ledger row holds.
  open(kind: QuestionKind, ref: string, until: number): Promise<void>;
  // Delivers the one answer, which ends the task. Never throws: a task that is gone has nothing to end.
  settle(ref: string, decision: "yes" | "no" | "other"): Promise<void>;
}

export const newRef = (kind: QuestionKind): string => `${kind}:${randomUUID()}`;
