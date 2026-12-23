// The one place a change to the briefings waits for the owner's word. A change,
// or a one-off briefing, is put as a question with what it would do; only the
// owner's next message, typed by them, can say yes. A forwarded or inline-bot
// message carries their id but not their words, so it never confirms.
//
// Part durable-questions of TUBE-139: the question and what a yes does are data in a ledger row, with a kernel task that sleeps on the answer for
// ten minutes, so a restart in between neither forgets the question nor needs a function held in memory.
import type { Ledger } from "../ledger.js";
import { errorText, log } from "../log.js";
import { ANSWER_WINDOW_MS, newRef, questionScope, unguarded, type Guarded, type QuestionLink } from "../questions.js";
import { currentTrace } from "../receipt.js";
import { ChangeError, type Change } from "./edit.js";

// What a yes does: apply one change, or run one routine.
export type Action = { kind: "change"; change: Change } | { kind: "run"; name: string };

interface Details {
  action?: Action;
}

export class ChangeGate {
  private link: QuestionLink | undefined;
  // What a yes does, given by the briefing chat that knows how to apply a change and run a routine.
  execute: ((action: Action) => Promise<string>) | undefined;
  // Called before a yes changes a routine, so the update that answers is marked as having reached an effect that must not run twice. A run marks
  // its own start, where the routine is resolved.
  beforeEffect: ((label: string) => void) | undefined;
  // Set by the bot: its bot and owner, the scope a question is put in.
  scope = questionScope("", 0);
  guarded: Guarded = unguarded;

  constructor(private readonly ledger: Ledger, private readonly now: () => number = Date.now) {}

  attach(link: QuestionLink): void {
    this.link = link;
  }

  // The question to put to the owner; `action` is what a yes does.
  async ask(title: string, lines: string[], action: Action): Promise<string> {
    currentTrace()?.question();
    const asked = this.guarded(() => this.ledger.askQuestion({ kind: "change", scope: this.scope, ref: newRef("change"), details: JSON.stringify({ action } satisfies Details), expires: this.now() + ANSWER_WINDOW_MS, askedBy: currentTrace()?.update }));
    if (!asked.kept) await this.link?.open("change", asked.ref, asked.expires);
    return [title, ...lines, "Reply yes to do it; anything else leaves things as they are."].join("\n");
  }

  asked(messageId: number): void {
    this.guarded(() => this.ledger.setQuestionMessage("change", this.scope, messageId));
  }

  drop(): void {
    const ref = this.guarded(() => this.ledger.dropQuestion("change", this.scope));
    if (ref) void this.link?.settle(ref, "other").catch((err) => log(errorText(err)));
  }

  // The reply when this message answered the question, else null. Any message
  // closes the question. `claimant` is the update that handles the message: its replay finds its own claim again.
  async answer(text: string, messageId: number, typed: boolean, claimant: number = messageId): Promise<string | null> {
    const pending = this.guarded(() => this.ledger.claimQuestion("change", this.scope, claimant));
    if (!pending) return null;
    const details = JSON.parse(pending.details) as Details;
    // What the question held is read; nothing of it stays in the row while the reply waits to be sent.
    const spent = () => this.guarded(() => this.ledger.scrubClaimed("change", this.scope, claimant));
    const settled = (reply: string | null) => {
      spent();
      return reply;
    };
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    await this.link?.settle(pending.ref, word === "yes" ? "yes" : word === "no" ? "no" : "other").catch((err) => log(errorText(err)));
    if (word === "no") return settled("Left as it was.");
    if (word !== "yes") return settled(null);
    if (!typed) return settled("Nothing changed: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.");
    if (pending.message === undefined || messageId <= pending.message) return settled("Nothing changed: that yes came before the question. Ask again.");
    if (this.now() >= pending.expires || !details.action) return settled("Nothing changed: the question expired. Ask again.");
    if (!this.execute) throw new Error("no briefing chat is attached to carry out a yes");
    // A change is read and marked before it is applied. A run keeps its action until it marks its own start, where the routine is resolved; the
    // mark takes the claimed words with it in one write (Ledger.markEffect), so a restart before that point still carries it out and none after it
    // does. A run that never reaches its start is scrubbed when it ends.
    if (details.action.kind === "change") {
      this.beforeEffect?.("a routine change");
      spent();
    }
    try {
      return await this.execute(details.action);
    } catch (err) {
      return err instanceof ChangeError ? `Nothing changed. ${err.message}` : `That failed: ${errorText(err)}`;
    } finally {
      if (details.action.kind === "run") spent();
    }
  }
}
