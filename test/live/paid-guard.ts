// What the paid topic-only run needs before any request leaves: a fixed, priced model and the trial's reservation guard on, so the gateway
// allowance it may spend is the reviewed trial limit and nothing else.
import { reservedCost } from "../../src/trial.js";

export function assertPaidGuard(env: Record<string, string | undefined>): void {
  const spec = env.TUBER_LIVE_MODEL;
  if (!spec) throw new Error("a paid run needs TUBER_LIVE_MODEL, a fixed company/model setting");
  if (spec.endsWith("/auto") || spec === "auto") throw new Error("a paid run needs a fixed model, not Auto Router");
  if (reservedCost(spec, 1, 1) === undefined) throw new Error(`a paid run needs a priced model, and ${spec} has no price`);
  if (!env.TUBER_CLOUDFLARE_GATEWAY?.trim()) throw new Error("a paid run needs TUBER_CLOUDFLARE_GATEWAY named, because the repository default gateway name is refused for the kept token");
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

// The only lines a failed protected run keeps: the error's name and message redacted and bounded, and counts. Nothing the bot or the
// gateway said is kept.
export function failureLines(error: unknown, kept: (string | undefined)[], seen: { finder: number; route: number; refused: string[]; botMessages: number }): string[] {
  const failed = error instanceof Error ? `${redact(error.name, kept, 40)}: ${redact(error.message, kept)}` : redact(String(error), kept);
  return [
    `FAILED: ${failed}`,
    `gateway requests seen: ${seen.finder} finder, ${seen.route} tool route; gateway answers: ${seen.refused.join("; ") || "none refused"}`,
    `the bot sent ${seen.botMessages} messages; none are kept here`,
  ];
}

// The checked source lines of the owner's question, at most 20 and 300 characters each; the rest of the reply is never logged.
export const sourceLines = (question: string): string[] =>
  question.split("\n").filter((line) => /^(?:Projects|Advisories|Feeds and pages|arXiv|Searches): /.test(line)).slice(0, 20).map((line) => line.slice(0, 300));
