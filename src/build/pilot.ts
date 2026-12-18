import type { DatabaseSync } from "node:sqlite";
import type { Provider } from "./claude.js";
import type { Checker } from "./check.js";
import type { Launcher } from "./clients.js";
import { BUILD_LIMITS } from "./limits.js";

// The one build a rollout's pilot may make, before the route is ever turned on.
// deploy/rollout.sh pilot writes the ticket into a runtime drop-in of the bot's
// unit, which a reboot removes; it names one pilot, when the owner's /build must
// have arrived by, and what is left of the coding time after the pilot's own
// launcher request. The ledger gives each pilot one job, so a bot that restarts
// with the ticket still there has nothing more to start.

// The limits the pilot was approved with. They are its own and not the route's, so
// that a later change of the route's cannot widen what the owner agrees to here.
export const PILOT_LIMITS = {
  // The launcher request and the build's calls together.
  calls: 6,
  codingMs: 15 * 60_000,
  // How long the owner has to type the one /build.
  windowMs: 30 * 60_000,
} as const;

// The build's share of the calls: one was the pilot's own request.
export const PILOT_BUILD_CALLS = Math.min(BUILD_LIMITS.calls, PILOT_LIMITS.calls - 1);

export interface Pilot {
  id: string;
  until: number;
  codingMs: number;
}

// "<id>:<until, in ms>:<coding time left, in ms>". A ticket for longer than a
// pilot's own limits is not one. One whose time has passed still is: a bot that
// restarts then has the job it left to close, and takes no new one.
export function parsePilot(text: string | undefined, now: number): Pilot | undefined {
  const fields = /^(pl_[0-9a-f]{12}):([0-9]{13}):([0-9]{1,6})$/.exec(text ?? "");
  if (!fields) return undefined;
  const pilot = { id: fields[1]!, until: Number(fields[2]), codingMs: Number(fields[3]) };
  return pilot.until <= now + PILOT_LIMITS.windowMs && pilot.codingMs > 0 && pilot.codingMs <= PILOT_LIMITS.codingMs ? pilot : undefined;
}

// What the pilot keeps of each call and each check: when, how long, how it ended and
// the provider's own fields. No prompt, answer, file or check text is in it. A row is
// written before the call is sent, so a call whose end was never seen stays "sent".
export class PilotTrace {
  constructor(
    private readonly db: DatabaseSync,
    private readonly pilot: string,
    private readonly now: () => number = Date.now,
  ) {}

  private begin(kind: "call" | "check"): (outcome: string, provider?: Provider) => void {
    const at = this.now();
    const row = this.db.prepare("INSERT INTO build_pilot_steps (pilot, kind, at, outcome) VALUES (?, ?, ?, 'sent')").run(this.pilot, kind, at).lastInsertRowid;
    return (outcome, provider) => {
      this.db
        .prepare("UPDATE build_pilot_steps SET ms = ?, outcome = ?, provider = ? WHERE id = ?")
        .run(this.now() - at, outcome, provider ? JSON.stringify(provider) : null, row);
    };
  }

  launcher(call: Launcher): Launcher {
    return async (request, signal) => {
      const end = this.begin("call");
      const reply = await call(request, signal);
      end(reply.ok ? "answer" : reply.stop, reply.provider);
      return reply;
    };
  }

  checker(check: Checker): Checker {
    return async (edits, signal) => {
      const end = this.begin("check");
      const reply = await check(edits, signal);
      end(reply.ok ? (reply.passed ? "passed" : "refused") : "unmade");
      return reply;
    };
  }
}
