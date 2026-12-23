import { markdownLink, publicReadingUrl } from "./importer.js";
import { currentTrace } from "./receipt.js";
import type { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { ANSWER_WINDOW_MS, newRef, type QuestionLink } from "./questions.js";
import type { ReadingLite } from "./readinglite.js";

const NOT_TYPED = "A deletion starts only from words you type yourself, not from a forwarded or inline-bot message.";

// What the question holds, as the ledger row keeps it: data, so a restart can still take the answer.
interface Details {
  id?: string;
  link?: string;
}

// The only caller of deleteReading. Neither the model nor a command can reach
// it except by asking here, and only the owner's next message, typed by them, can
// say yes. A forwarded or inline-bot message carries their id but not their words,
// so it neither asks nor confirms.
//
// Part durable-questions of TUBE-139: the question is a ledger row and a kernel task, not a field, so it outlives a restart for its ten minutes.
export class DeleteGate {
  private link: QuestionLink | undefined;
  // Called before the deletion, so the update that answers is marked as having reached an effect that must not run twice.
  beforeEffect: ((label: string) => void) | undefined;

  constructor(
    private readonly client: ReadingLite,
    private readonly ledger: Ledger,
    private readonly baseUrl: string,
    private readonly now: () => number = Date.now,
  ) {}

  attach(link: QuestionLink): void {
    this.link = link;
  }

  async ask(id: string, typed: boolean): Promise<string> {
    if (!typed) return NOT_TYPED;
    const reading = await this.client.getReading(id);
    if (!reading) return `There is no reading ${id}.`;
    const link = markdownLink(reading.title, publicReadingUrl(this.baseUrl, id));
    currentTrace()?.question();
    const ref = newRef("delete");
    const expires = this.now() + ANSWER_WINDOW_MS;
    this.ledger.putQuestion({ kind: "delete", ref, details: JSON.stringify({ id, link } satisfies Details), expires });
    await this.link?.open("delete", ref, ANSWER_WINDOW_MS);
    return `Delete ${link}? Reply yes to delete it; anything else keeps it.`;
  }

  // Telegram numbers a chat's messages in order, so an earlier number means the yes was typed before the question.
  asked(messageId: number): void {
    this.ledger.setQuestionMessage("delete", messageId);
  }

  drop(): void {
    const ref = this.ledger.dropQuestion("delete");
    if (ref) void this.link?.settle(ref, "other").catch((err) => log(errorText(err)));
  }

  // The reply when this message answered the question, else null. Any message
  // closes the question. `claimant` is the update that handles the message: its replay finds its own claim again.
  async answer(text: string, messageId: number, typed: boolean, claimant: number = messageId): Promise<string | null> {
    const pending = this.ledger.claimQuestion("delete", claimant);
    if (!pending) return null;
    const details = JSON.parse(pending.details) as Details;
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    const decision = word === "yes" ? "yes" : word === "no" ? "no" : "other";
    await this.link?.settle(pending.ref, decision).catch((err) => log(errorText(err)));
    if (word === "no") return details.link ? `Kept ${details.link}.` : "Kept that reading.";
    if (word !== "yes") return null;
    if (!typed) return "Nothing was deleted: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.";
    if (pending.message === undefined || messageId <= pending.message) {
      return "Nothing was deleted: that yes came before the question. Ask again.";
    }
    if (this.now() > pending.expires || details.id === undefined) return "Nothing was deleted: the question expired. Ask again.";
    this.beforeEffect?.("a deletion");
    try {
      await this.client.deleteReading(details.id);
    } catch (err) {
      return `Could not delete ${details.link}: ${errorText(err)}`;
    }
    this.ledger.forgetReading(details.id);
    return `Deleted ${details.link}.`;
  }
}
