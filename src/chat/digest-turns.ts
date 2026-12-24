// The exchanges about a morning digest, kept apart from the living conversation. The digest holds the owner's calendar, and the living
// conversation reaches the model whole on every later message, so an exchange about a digest is never written there. It is kept here, in the
// ledger, and comes back only to a message that names that digest or replies to one of these exchanges (chat/context.ts decides which).
// With TUBER_CHAT_MEMORY=ram nothing is written to disk, as for the living conversation. It goes when the living conversation does: on /new and on a change of gateway. Each exchange also stops being recalled 24 hours after its own time, whatever the living conversation did meanwhile, and its words are deleted at the next idle sweep (expire) or digest exchange, and only the 12 newest exchanges are kept, so a 13th pushes the oldest out.
import type { Ledger } from "../ledger.js";
import { LIVING_LIMITS, type Turn } from "./living.js";

const KEY = "chat_digest_turns";
const KEPT = 12;

interface Held {
  scope: string;
  turns: Turn[];
}

export class DigestTurns {
  private inRam: Held | undefined;

  constructor(
    private readonly ledger: Ledger,
    private readonly ram: boolean,
  ) {
    // Words an earlier run in disk mode left are gone before the first message, whichever mode holds the next conversation.
    if (ram) this.clear();
  }

  private read(): Held | undefined {
    if (this.ram) return this.inRam;
    const raw = this.ledger.setting(KEY);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as Held;
    } catch {
      return undefined;
    }
  }

  private held(scope: string, now: number): Turn[] {
    const held = this.read();
    return held && held.scope === scope ? held.turns.filter((turn) => now - turn.at < LIVING_LIMITS.quietMs) : [];
  }

  // Oldest first, only the exchanges whose question came before `before`, each marked as a digest exchange whatever became of its briefing.
  turns(scope: string, now: number, before = Number.MAX_SAFE_INTEGER): Turn[] {
    return this.held(scope, now)
      .filter((turn) => turn.userMessage < before)
      // An answer sent after the question that would recall it is not yet visible to that question, as in the living conversation.
      .map((turn) => ({ ...turn, reply: turn.replyMessage < before ? turn.reply : "", digest: true as const }));
  }

  record(scope: string, now: number, turn: Omit<Turn, "id" | "subject" | "digest">): void {
    const turns = [...this.held(scope, now), { ...turn, id: 0, subject: null, digest: true as const }].slice(-KEPT);
    this.write(scope, turns);
  }

  private write(scope: string, turns: Turn[]): void {
    if (this.ram) this.inRam = { scope, turns };
    else this.ledger.setSetting(KEY, JSON.stringify({ scope, turns } satisfies Held));
  }

  // An exchange's words leave the ledger once it is 24 hours old, not only when every exchange is.
  expire(now: number): void {
    const held = this.read();
    if (!held) return;
    const turns = held.turns.filter((turn) => now - turn.at < LIVING_LIMITS.quietMs);
    if (turns.length === 0) this.clear();
    else if (turns.length < held.turns.length) this.write(held.scope, turns);
  }

  clear(): void {
    this.inRam = undefined;
    this.ledger.database.prepare("DELETE FROM settings WHERE name = ?").run(KEY);
  }
}
