import { z } from "zod";
import { exchange, type TeardownHold, type Wire } from "../build/wire.js";
import { SERVICE_HOLD_MS } from "../build/limits.js";
import { PUBLISH_HOLD_MS, PUBLISH_WAIT_MS } from "./limits.js";
import { CHECK_NOT_MADE, type PublishReply, type PublishRequest } from "./publisher.js";

// Tuber's side of the publisher's socket. The publisher is not trusted to answer
// well: its line is parsed, and anything else is an unknown result, which is
// asked about again and never taken as a failure that may be repeated blindly.

const BRANCH = z.string().regex(/^tuber-auto\/[A-Za-z0-9_.-]{1,80}$/);

const REPLY = z.union([
  z.strictObject({ ok: z.literal(true), url: z.string().url().max(300), number: z.number().int(), branch: z.string().max(100), created: z.boolean() }),
  z.strictObject({ ok: z.literal(false), kind: z.literal("refused"), reason: z.string().max(300) }),
  z.strictObject({ ok: z.literal(false), kind: z.literal("unknown"), reason: z.string().max(300), branch: BRANCH.optional() }),
  z.strictObject({ ok: z.literal(false), kind: z.literal("branch"), branch: BRANCH, reason: z.string().max(300) }),
]);

function parse(line: string): PublishReply | undefined {
  try {
    const reply = REPLY.safeParse(JSON.parse(line));
    if (reply.success) return reply.data;
  } catch {
    /* not a reply */
  }
  return undefined;
}

export type PublisherClient = (request: PublishRequest, signal: AbortSignal) => Promise<PublishReply>;

// With a hold, the checker the publisher uses is counted as occupied until the publisher is seen to have ended, or its time passes, even across a restart.
export function socketPublisher(socketPath: string, hold?: TeardownHold): PublisherClient {
  const unknown = (reason: string): PublishReply => ({ ok: false, kind: "unknown", reason });
  return async (request, signal) => {
    // Only a valid answer that is not about an unanswered check shows the publisher's own check is over. The publisher closing without one, or being left, says nothing of its
    // separate checker unit, which may still be stopping its guest: that stays occupied for its own teardown time, set in the same
    // write that ends the call's hold. A publisher that was never reached is the one case with nothing running.
    // A valid refusal that says the check gave no answer is no proof of it either: the publisher saw no teardown of the checker.
    const keep = (w: Wire) => {
      if (w.kind === "line") {
        const reply = parse(w.line);
        // A branch already public is reported with the same reason, and keeps it.
        return reply && !(reply.ok === false && (reply.kind === "refused" || reply.kind === "branch") && reply.reason.startsWith(CHECK_NOT_MADE)) ? 0 : SERVICE_HOLD_MS.check;
      }
      return w.kind === "failed" && w.reason === "missing" ? 0 : SERVICE_HOLD_MS.check;
    };
    const wire = await exchange(socketPath, JSON.stringify(request), { limit: 8 * 1024, timeoutMs: PUBLISH_WAIT_MS, signal, ...(hold ? { hold: { on: hold, ms: PUBLISH_HOLD_MS, keep } } : {}) });
    if (wire.kind === "cancelled") return unknown("cancelled before the publisher answered");
    if (wire.kind === "timeout") return unknown("the publisher did not answer, so a branch may already be public");
    if (wire.kind === "failed") {
      return wire.reason === "missing" ? { ok: false, kind: "refused", reason: "the publisher is not installed" } : unknown("the publisher ended without an answer, so a branch may already be public");
    }
    const reply = parse(wire.line);
    if (reply) return reply;
    return unknown("the publisher gave an answer that is not a reply");
  };
}
