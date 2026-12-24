// What the paid topic-only run needs before any request leaves: a fixed, priced model and the trial's reservation guard on, so the gateway
// allowance it may spend is the reviewed trial limit and nothing else.
import { reservedCost } from "../../src/trial.js";

export function assertPaidGuard(env: Record<string, string | undefined>): void {
  const spec = env.TUBER_LIVE_MODEL;
  if (!spec) throw new Error("a paid run needs TUBER_LIVE_MODEL, a fixed company/model setting");
  if (spec.endsWith("/auto") || spec === "auto") throw new Error("a paid run needs a fixed model, not Auto Router");
  if (reservedCost(spec, 1, 1) === undefined) throw new Error(`a paid run needs a priced model, and ${spec} has no price`);
  if (env.TUBER_TRIAL !== "on") throw new Error("a paid run needs TUBER_TRIAL=on so every request is reserved against the trial limit");
}

// What a failure of a protected run may leave in its log: the two kept values and anything token-shaped (a run of 20 or more letters,
// digits, dashes or underscores) replaced, whitespace folded and at most `max` characters, because a caller of a protected run must not read
// arbitrary exception text.
export const redact = (text: string, secrets: (string | undefined)[], max = 160): string => {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[removed]");
  return out.replace(/[A-Za-z0-9_-]{20,}/g, "[removed]").replace(/\s+/g, " ").slice(0, max);
};
