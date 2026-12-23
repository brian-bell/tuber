// The one place a change to the briefings waits for the owner's word. A change,
// or a one-off briefing, is put as a question with what it would do; only the
// owner's next message, typed by them, can say yes. A forwarded or inline-bot
// message carries their id but not their words, so it never confirms.
//
// Part durable-questions of TUBE-139: the question and what a yes does are data in a ledger row, with a kernel task that sleeps on the answer for
// ten minutes, so a restart in between neither forgets the question nor needs a function held in memory.
import type { Ledger, StoredQuestion } from "../ledger.js";
import { errorText, log } from "../log.js";
import { ANSWER_WINDOW_MS, newRef, type QuestionLink } from "../questions.js";
import { currentTrace } from "../receipt.js";
import { ChangeError, type Change } from "./edit.js";

// What a yes does: apply one change, or run one routine.
export type Action = { kind: "change"; change: Change } | { kind: "run"; name: string };

interface Details {
  action?: Action;
}

// The ledger rows of a gate that has no ledger of its own: a stand-in for tests of the briefing chat alone.
class Rows {
  private row: StoredQuestion | undefined;
  putQuestion(q: { kind: string; ref: string; details: string; expires: number }): void {
    this.row = { ...q, message: undefined, claimedBy: undefined };
  }
  setQuestionMessage(_kind: string, message: number): void {
    if (this.row && this.row.message === undefined && this.row.claimedBy === undefined) this.row.message = message;
  }
  claimQuestion(_kind: string, claimant: number): StoredQuestion | undefined {
    if (!this.row || (this.row.claimedBy !== undefined && this.row.claimedBy !== claimant)) return undefined;
    this.row.claimedBy = claimant;
    return this.row;
  }
  dropQuestion(): string | undefined {
    if (!this.row || this.row.claimedBy !== undefined) return undefined;
    const ref = this.row.ref;
    this.row = undefined;
    return ref;
  }
  scrubQuestion(): void {}
  releaseQuestions(): void {}
}

export class ChangeGate {
  private link: QuestionLink | undefined;
  // What a yes does, given by the briefing chat that knows how to apply a change and run a routine.
  execute: ((action: Action) => Promise<string>) | undefined;
  // Called before a yes does anything, so the update that answers is marked as having reached an effect that must not run twice.
  beforeEffect: ((label: string) => void) | undefined;
  private readonly rows: Pick<Ledger, "putQuestion" | "setQuestionMessage" | "claimQuestion" | "dropQuestion">;

  constructor(private readonly now: () => number = Date.now, ledger?: Ledger) {
    this.rows = ledger ?? new Rows();
  }

  attach(link: QuestionLink): void {
    this.link = link;
  }

  // The question to put to the owner; `action` is what a yes does.
  async ask(title: string, lines: string[], action: Action): Promise<string> {
    currentTrace()?.question();
    const ref = newRef("change");
    this.rows.putQuestion({ kind: "change", ref, details: JSON.stringify({ action } satisfies Details), expires: this.now() + ANSWER_WINDOW_MS });
    await this.link?.open("change", ref, ANSWER_WINDOW_MS);
    return [title, ...lines, "Reply yes to do it; anything else leaves things as they are."].join("\n");
  }

  asked(messageId: number): void {
    this.rows.setQuestionMessage("change", messageId);
  }

  drop(): void {
    const ref = this.rows.dropQuestion("change");
    if (ref) void this.link?.settle(ref, "other").catch((err) => log(errorText(err)));
  }

  // The reply when this message answered the question, else null. Any message
  // closes the question. `claimant` is the update that handles the message: its replay finds its own claim again.
  async answer(text: string, messageId: number, typed: boolean, claimant: number = messageId): Promise<string | null> {
    const pending = this.rows.claimQuestion("change", claimant);
    if (!pending) return null;
    const details = JSON.parse(pending.details) as Details;
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    await this.link?.settle(pending.ref, word === "yes" ? "yes" : word === "no" ? "no" : "other").catch((err) => log(errorText(err)));
    if (word === "no") return "Left as it was.";
    if (word !== "yes") return null;
    if (!typed) return "Nothing changed: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.";
    if (pending.message === undefined || messageId <= pending.message) return "Nothing changed: that yes came before the question. Ask again.";
    if (this.now() > pending.expires || !details.action) return "Nothing changed: the question expired. Ask again.";
    if (!this.execute) throw new Error("no briefing chat is attached to carry out a yes");
    this.beforeEffect?.(details.action.kind === "run" ? "a routine run" : "a routine change");
    try {
      return await this.execute(details.action);
    } catch (err) {
      return err instanceof ChangeError ? `Nothing changed. ${err.message}` : `That failed: ${errorText(err)}`;
    }
  }
}
