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

  // Takes the hold, or renews the one already owned (a renewal is a new token for a new length). A failed write is logged and keeps
  // whatever hold is owned already; false means the question holds nothing, so it must not start beside a routine.
  take(ttlMs: number): boolean {
    try {
      const next = this.ledger.holdWeb(this.service, "chat", this.clock(), ttlMs).token;
      this.drop();
      this.token = next;
    } catch (err) {
      log(`could not hold the ${this.service} for a question: ${errorText(err)}`);
    }
    return this.token !== undefined;
  }

  // Waits, beside the command queue, while a routine's run holds the service. False when the question was cancelled meanwhile: the
  // caller then reserves and requests nothing. A routine's own hold lapses by itself if its process died.
  async waitForRoutine(cancel: AbortSignal): Promise<boolean> {
    while (this.ledger.routineHolding(this.service, this.clock()) && !cancel.aborted) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    return !cancel.aborted;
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
    ledger.releaseWeb(service, "routine", held.token);
  }
}
