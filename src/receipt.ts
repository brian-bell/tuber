import { AsyncLocalStorage } from "node:async_hooks";
import { log } from "./log.js";
import type { Chat } from "./telegram.js";

// One line in the service journal per step of a Telegram update, so a missing
// reply can be traced with `journalctl -u tuber --grep '^tuber_chat '`. A line holds
// a fixed event, the update's number and fixed words, never anything the owner or a
// page wrote, an id of a person or chat, or a provider's own error text.
export const RECEIPT_PREFIX = "tuber_chat";

// Admission of a /build command, as the build service decided it.
export type Admission = "queued" | "replayed" | "replayed_ended" | "pilot_expired" | "pilot_used" | "queue_full" | "cancelled" | "cancel_unknown" | "cancel_ended" | "error";

const SAFE = /^[a-z0-9_]{1,40}$/;

export function receipt(event: string, update: number, fields: Record<string, string | number> = {}): void {
  // A word outside the fixed alphabet is a bug of the caller; it must not reach the journal as it is.
  const word = (value: string | number): string => (typeof value === "number" ? String(Math.trunc(value)) : SAFE.test(value) ? value : "invalid");
  const parts = [RECEIPT_PREFIX, `event=${word(event)}`, `update=${word(update)}`, ...Object.entries(fields).map(([key, value]) => `${word(key)}=${word(value)}`)];
  log(parts.join(" "));
}

// A reply Telegram did not accept, as it was sent.
export interface Unsent {
  chatId: number;
  text: string;
  options?: Parameters<Chat["sendMessage"]>[2];
}

// What became of the replies to one update, from its arrival until its handling and any slow answer it started have ended.
export class Trace {
  private accepted = 0;
  private failed = 0;
  private held = 0;
  private settled = false;
  private ended = false;
  private readonly lost: Unsent[] = [];
  private asked = false;
  private continues = false;
  private outcome: boolean | undefined;
  private over!: () => void;
  // Resolves once the update's own handling and any slow answer it started have ended.
  readonly finished = new Promise<void>((resolve) => (this.over = resolve));

  constructor(readonly update: number) {}

  // Every send of the update failed and none was accepted: the owner has heard nothing of it.
  get unsent(): boolean {
    return this.failed > 0 && this.accepted === 0;
  }

  // The replies none of which Telegram accepted, to send again without running the command that made them.
  get replies(): Unsent[] {
    return this.unsent ? [...this.lost] : [];
  }

  // The update put a confirmation question to the owner: a reply that carried it must never be sent again as plain text, because a yes would
  // then answer whichever question is open when it arrives.
  get questioned(): boolean {
    return this.asked;
  }

  // The update started work that goes on after its reply: that reply is an acknowledgement, and sent again alone it would promise work that may never run.
  get continued(): boolean {
    return this.continues;
  }

  // A routine's own result: whether its briefing or the notice that it failed reached the owner. Unknown until the routine ends, and never set by an update with no routine.
  get resultDelivered(): boolean | undefined {
    return this.outcome;
  }

  result(delivered: boolean): void {
    this.outcome = delivered;
  }

  // Work that goes on after the reply is about to be promised: called before the reply is sent, so a refused send still counts, since then the work never starts.
  continuing(): void {
    this.continues = true;
  }

  question(): void {
    this.asked = true;
  }

  get late(): boolean {
    return this.settled;
  }

  sent(ok: boolean, reply?: Unsent): void {
    if (ok) this.accepted++;
    else {
      this.failed++;
      // Only the first: a send that fails after it is the handler reporting that failure, not another answer.
      if (reply && this.lost.length === 0) this.lost.push(reply);
    }
  }

  // Work the update started that may still send; its end is the end of the update's replies.
  hold(): () => void {
    this.held++;
    this.continues = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held--;
      this.finish();
    };
  }

  // The update's own handling is over.
  settle(): void {
    this.settled = true;
    this.finish();
  }

  private finish(): void {
    if (!this.settled || this.held > 0 || this.ended) return;
    this.ended = true;
    this.over();
    receipt("end", this.update, { result: this.accepted > 0 ? "replied" : this.failed > 0 ? "send_failed" : "no_reply", replies: this.accepted, failed: this.failed });
  }
}

const current = new AsyncLocalStorage<Trace>();

export const currentTrace = (): Trace | undefined => current.getStore();
export const withTrace = <T>(trace: Trace, fn: () => T): T => current.run(trace, fn);

const traced = new WeakSet<object>();

// The chat, with a receipt for each send an update's handling makes, whether in its turn or later.
// A send outside any update's handling, such as a build's end or an expiry warning, is not an answer to an update and leaves none.
export function traceChat(chat: Chat): Chat {
  if (traced.has(chat)) return chat;
  const wrapped: Chat = {
    getUpdates: (offset, signal, wait) => chat.getUpdates(offset, signal, wait),
    sendTyping: (chatId) => chat.sendTyping(chatId),
    async sendMessage(chatId, text, options) {
      const trace = currentTrace();
      if (!trace) return chat.sendMessage(chatId, text, options);
      const timing = trace.late ? "late" : "immediate";
      try {
        const id = await chat.sendMessage(chatId, text, options);
        trace.sent(true);
        receipt("send", trace.update, { result: "accepted", timing });
        return id;
      } catch (err) {
        trace.sent(false, { chatId, text, ...(options ? { options } : {}) });
        receipt("send", trace.update, { result: "failed", timing });
        throw err;
      }
    },
  };
  traced.add(wrapped);
  return wrapped;
}
