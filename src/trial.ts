import type { Ledger } from "./ledger.js";

// A spending limit for a paid trial run, on while TUBER_TRIAL=on. Each model
// request is reserved at its highest price before it is sent, and one that
// would pass the limit is not sent. What reading-lite pays to import is outside
// it: reading-lite caps that by the day, with no total over days.

// Microdollars.
export const TRIAL_LIMIT = 1_500_000;
// Dollars per million tokens, in and out. A model missing here is not sent to.
const PRICES: Record<string, [number, number]> = {
  // A tenth over the list price, which also covers Cloudflare's 5 percent fee on credits.
  "anthropic/claude-opus-5.5": [4.4, 22],
  // The price from January 2027, the higher of the two. Out is doubled because
  // this model has been reported to pass its documented output limit. The count
  // is therefore no proven maximum: only a key from a project with billing off
  // bounds what Google charges. A twentieth over for Cloudflare's 5 percent fee on credits.
  "google/gemini-3.8-flash": [1.575, 15.75],
};
// What a provider puts in front of the model beyond the bytes sent, its tool-use
// instructions included.
const PROVIDER_TOKENS = 1_024;

// What a request is reserved at before it is sent, in microdollars; undefined for a
// model with no price.
export function reservedCost(model: string, bodyBytes: number, outputTokens: number): number | undefined {
  const price = PRICES[model];
  return price && Math.ceil((bodyBytes + PROVIDER_TOKENS) * price[0] + outputTokens * price[1]);
}

const dollars = (microdollars: number) => `$${(microdollars / 1_000_000).toFixed(2)}`;

export function trialLine(ledger: Ledger): string {
  const reserved = Number(ledger.setting("trial_reserved") ?? 0);
  return `trial limit: ${dollars(reserved)} of ${dollars(TRIAL_LIMIT)} reserved for model requests`;
}

// The fetch a model is built with.
export function trialFetch(ledger: Ledger, trial: boolean, model: string, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    if (trial) {
      const body = typeof init?.body === "string" ? init.body : "";
      const request = body ? (JSON.parse(body) as { max_tokens?: unknown; generationConfig?: { maxOutputTokens?: unknown } }) : {};
      const output = request.max_tokens ?? request.generationConfig?.maxOutputTokens;
      if (typeof output !== "number") throw new Error("not sent: the request names no output limit");
      const cost = reservedCost(model, Buffer.byteLength(body), output);
      if (cost === undefined) throw new Error(`not sent: the trial has no price for ${model}`);
      if (!ledger.reserve(cost, TRIAL_LIMIT)) throw new Error("not sent: it could pass the trial's spending limit");
    }
    return send(input, init);
  };
}
