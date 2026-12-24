import { markdownLink, publicReadingUrl } from "./importer.js";
import { currentTrace } from "./receipt.js";
import type { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { ANSWER_WINDOW_MS, newRef, questionScope, unguarded, type Guarded, type QuestionLink } from "./questions.js";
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
  // Set by the bot: its bot and owner. The library this gate deletes from completes the scope, so a question belongs to one library too.
  base = questionScope("", 0);
  guarded: Guarded = unguarded;

  constructor(
    private readonly client: ReadingLite,
    private readonly ledger: Ledger,
    private readonly baseUrl: string,
    private readonly now: () => number = Date.now,
  ) {}

  attach(link: QuestionLink): void {
    this.link = link;
  }

  private get scope(): string {
    return this.base + (this.client.libraryId?.() ?? this.baseUrl);
  }

  async ask(id: string, typed: boolean): Promise<string> {
    if (!typed) return NOT_TYPED;
    const reading = await this.client.getReading(id);
    if (!reading) return `There is no reading ${id}.`;
    const link = markdownLink(reading.title, publicReadingUrl(this.baseUrl, id));
    currentTrace()?.question();
    const asked = this.guarded(() => this.ledger.askQuestion({ kind: "delete", scope: this.scope, ref: newRef("delete"), details: JSON.stringify({ id, link } satisfies Details), expires: this.now() + ANSWER_WINDOW_MS, askedBy: currentTrace()?.update }));
    if (!asked.kept) await this.link?.open("delete", asked.ref, asked.expires);
    return `Delete ${link}? Reply yes to delete it; anything else keeps it.`;
  }

  // Telegram numbers a chat's messages in order, so an earlier number means the yes was typed before the question.
  asked(messageId: number): void {
    this.guarded(() => this.ledger.setQuestionMessage("delete", this.scope, messageId));
  }

  drop(): void {
    const ref = this.guarded(() => this.ledger.dropQuestion("delete", this.scope));
    if (ref) void this.link?.settle(ref, "other").catch((err) => log(errorText(err)));
  }

  // The reply when this message answered the question, else null. Any message
  // closes the question. `claimant` is the update that handles the message: its replay finds its own claim again.
  async answer(text: string, messageId: number, typed: boolean, claimant: number = messageId): Promise<string | null> {
    const pending = this.guarded(() => this.ledger.claimQuestion("delete", this.scope, claimant));
    if (!pending) return null;
    const details = JSON.parse(pending.details) as Details;
    // What the question held is read; nothing of it stays in the row while the reply waits to be sent.
    const spent = () => this.guarded(() => this.ledger.scrubClaimed("delete", this.scope, claimant));
    const word = text.trim().toLowerCase().replace(/[.!]+$/, "");
    const decision = word === "yes" ? "yes" : word === "no" ? "no" : "other";
    await this.link?.settle(pending.ref, decision).catch((err) => log(errorText(err)));
    const settled = (reply: string | null) => {
      spent();
      return reply;
    };
    if (word === "no") return settled(details.link ? `Kept ${details.link}.` : "Kept that reading.");
    if (word !== "yes") return settled(null);
    if (!typed) return settled("Nothing was deleted: a forwarded or inline-bot yes does not count. Ask again and type yes yourself.");
    if (pending.message === undefined || messageId <= pending.message) {
      return settled("Nothing was deleted: that yes came before the question. Ask again.");
    }
    if (this.now() >= pending.expires || details.id === undefined) return settled("Nothing was deleted: the question expired. Ask again.");
    // Marked before the words leave the row: a restart after this point is told the result is unknown and never deletes again.
    this.beforeEffect?.("a deletion");
    spent();
    try {
      await this.client.deleteReading(details.id);
    } catch (err) {
      return `Could not delete ${details.link}: ${errorText(err)}`;
    }
    this.ledger.forgetReading(details.id);
    return `Deleted ${details.link}.`;
  }
}
