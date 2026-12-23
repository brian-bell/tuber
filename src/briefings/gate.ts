// The one place a change to the briefings waits for the owner's word. A change,
// or a one-off briefing, is put as a question with what it would do; only the
// owner's next message, typed by them, can say yes. A forwarded or inline-bot
// message carries their id but not their words, so it never confirms.
import { errorText } from "../log.js";
import { currentTrace } from "../receipt.js";
import { ChangeError } from "./edit.js";

const ANSWER_WINDOW_MS = 10 * 60_000;

interface Pending {
  run: () => Promise<string>;
  expires: number;
  // Set once the question is in the chat. Telegram numbers a chat's messages in
  // order, so an earlier number means the yes was typed before the question.
  questionMessage: number | undefined;
}

export class ChangeGate {
  private pending: Pending | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  // The question to put to the owner; `run` is what a yes does.
  ask(title: string, lines: string[], run: () => Promise<string>): string {
    currentTrace()?.question();
    this.pending = { run, expires: this.now() + ANSWER_WINDOW_MS, questionMessage: undefined };
    return [title, ...lines, "Reply yes to do it; anything else leaves things as they are."].join("\n");
  }

  asked(messageId: number): void {
    if (this.pending) this.pending.questionMessage = messageId;
  }

  drop(): void {
    this.pending = undefined;
  }

  // The reply when this message answered the question, else null. Any message
  // closes the question.
  async answer(text: string, messageId: number, typed: boolean): Promise<string | null> {
    const pending = this.pending;
    if (!pending) return null;
    this.pending = undefined;
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    if (word === "no") return "Left as it was.";
    if (word !== "yes") return null;
    if (!typed) return "Nothing changed: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.";
    if (pending.questionMessage === undefined || messageId <= pending.questionMessage) return "Nothing changed: that yes came before the question. Ask again.";
    if (this.now() > pending.expires) return "Nothing changed: the question expired. Ask again.";
    try {
      return await pending.run();
    } catch (err) {
      return err instanceof ChangeError ? `Nothing changed. ${err.message}` : `That failed: ${errorText(err)}`;
    }
  }
}
