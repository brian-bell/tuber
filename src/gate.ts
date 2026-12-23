import { markdownLink, publicReadingUrl } from "./importer.js";
import { currentTrace } from "./receipt.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import type { ReadingLite } from "./readinglite.js";

const ANSWER_WINDOW_MS = 10 * 60_000;

const NOT_TYPED = "A deletion starts only from words you type yourself, not from a forwarded or inline-bot message.";

interface Pending {
  id: string;
  link: string;
  expires: number;
  // Set once the question is in the chat. Telegram numbers a chat's messages in
  // order, so an earlier number means the yes was typed before the question.
  questionMessage: number | undefined;
}

// The only caller of deleteReading. Neither the model nor a command can reach
// it except by asking here, and only the owner's next message, typed by them, can
// say yes. A forwarded or inline-bot message carries their id but not their words,
// so it neither asks nor confirms.
export class DeleteGate {
  private pending: Pending | undefined;

  constructor(
    private readonly client: ReadingLite,
    private readonly ledger: Ledger,
    private readonly baseUrl: string,
    private readonly now: () => number = Date.now,
  ) {}

  async ask(id: string, typed: boolean): Promise<string> {
    if (!typed) return NOT_TYPED;
    const reading = await this.client.getReading(id);
    if (!reading) return `There is no reading ${id}.`;
    const link = markdownLink(reading.title, publicReadingUrl(this.baseUrl, id));
    currentTrace()?.question();
    this.pending = { id, link, expires: this.now() + ANSWER_WINDOW_MS, questionMessage: undefined };
    return `Delete ${link}? Reply yes to delete it; anything else keeps it.`;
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
    if (word === "no") return `Kept ${pending.link}.`;
    if (word !== "yes") return null;
    if (!typed) return "Nothing was deleted: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.";
    if (pending.questionMessage === undefined || messageId <= pending.questionMessage) {
      return "Nothing was deleted: that yes came before the question. Ask again.";
    }
    if (this.now() > pending.expires) return "Nothing was deleted: the question expired. Ask again.";
    try {
      await this.client.deleteReading(pending.id);
    } catch (err) {
      return `Could not delete ${pending.link}: ${errorText(err)}`;
    }
    this.ledger.forgetReading(pending.id);
    return `Deleted ${pending.link}.`;
  }
}
