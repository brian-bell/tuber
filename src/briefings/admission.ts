// Who may use the public browser and the 30-day engine connection, each held on its own so a run that needs one never waits for the
// other. A question typed in chat comes first on the service it uses; a routine's run takes a service only when no question and no
// other routine holds it, and otherwise waits for the next poll. The holds live in the ledger, shared by the bot and the timer.
import { errorText, log } from "../log.js";
import type { Ledger, WebService } from "../ledger.js";

// A routine's run that found its service held: it keeps its attempts and tries again at the next poll.
export class Deferred extends Error {
  readonly blocker: "chat" | "routine";
  constructor(blocker: "chat" | "routine") {
    super(blocker === "chat" ? "a lookup of the owner's is in progress" : "another routine's lookup is in progress");
    this.blocker = blocker;
  }
}

export const HOLD_MS = 4 * 60_000;
const POLL_MS = 250;

// A question's place on one service, from its start to the end of its answer.
export class QuestionHold {
  private token: string | undefined;

  constructor(
    private readonly ledger: Ledger,
    private readonly service: WebService,
    private readonly clock: () => number,
  ) {}

  // Takes the hold, or replaces the one already owned with a new token for a new length (the old token no longer names the row). A
  // failed write is logged and keeps whatever hold is owned already; true means this write succeeded.
  take(ttlMs: number): boolean {
    try {
      this.token = this.ledger.holdWeb(this.service, "chat", this.clock(), ttlMs).token;
      return true;
    } catch (err) {
      log(`could not hold the ${this.service} for a question: ${errorText(err)}`);
      return false;
    }
  }

  // The move from waiting to using the service, beside the command queue. While a routine's run holds the service this only reads. Once
  // it is free the hold is written for the whole active window, and occupancy is read again because a routine on another connection
  // may have taken the service between the read and the write. "unreserved" means no write for that window succeeded, so nothing may
  // start; "cancelled" means the question ended meanwhile. A routine's own hold lapses by itself if its process died.
  async activate(ttlMs: number, cancel: AbortSignal): Promise<"ready" | "unreserved" | "cancelled"> {
    for (;;) {
      while (this.ledger.routineHolding(this.service, this.clock()) && !cancel.aborted) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (cancel.aborted) return "cancelled";
      if (!this.take(ttlMs)) return "unreserved";
      if (!this.ledger.routineHolding(this.service, this.clock())) return "ready";
    }
  }

  // Lets go of the hold this question owns, and only that one: a newer question's hold is never cleared by an older one ending.
  drop(): void {
    if (this.token === undefined) return;
    const token = this.token;
    this.token = undefined;
    try {
      this.ledger.releaseWeb(this.service, "chat", token);
    } catch (err) {
      log(`could not let go of the ${this.service} hold: ${errorText(err)}`);
    }
  }
}

// A routine's run on one service: Deferred when a question or another routine holds it, and the hold is let go when the run ends.
export async function holdingService<T>(ledger: Ledger, service: WebService, clock: () => number, run: () => Promise<T>): Promise<T> {
  const held = ledger.holdWeb(service, "routine", clock(), HOLD_MS);
  if ("blocker" in held) throw new Deferred(held.blocker);
  try {
    return await run();
  } finally {
    // A hold that cannot be let go lapses by itself; it must not replace the answer the run finished.
    try {
      ledger.releaseWeb(service, "routine", held.token);
    } catch (err) {
      log(`could not let go of the ${service} hold of a routine: ${errorText(err)}`);
    }
  }
}
