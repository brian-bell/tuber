import type { Ledger } from "./ledger.js";
import { parseLink } from "./links.js";

// A spending limit for a paid trial run. Each paid call is reserved at its
// highest price before it is sent, and one that would pass the limit is not
// sent. It does nothing until `trial <article url>` switches it on.

// Microdollars. Held under 2 dollars so that what reading-lite adds to a new
// reading later fits in the rest.
export const TRIAL_LIMIT = 1_950_000;
// reading-lite tries a summary at most three times in a row, each at most
// 30,000 tokens in at $2.50 and 8,192 out at $10 a million.
const ARTICLE_COST = 480_000;
// Holds the article's share of those 30,000 tokens: a token is at least a byte.
export const ARTICLE_BYTES = 20_000;
// Dollars per million tokens, in and out. A model missing here is not sent to.
const PRICES: Record<string, [number, number]> = {
  "anthropic:claude-opus-5-5": [4, 20],
  // The price from January 2027, the higher of the two.
  "google:gemini-3.8-flash": [1.5, 7.5],
};
// What a provider puts in front of the model beyond the bytes sent.
const PROVIDER_TOKENS = 1_000;

const dollars = (microdollars: number) => `$${(microdollars / 1_000_000).toFixed(2)}`;

export function startTrial(ledger: Ledger, article: string): void {
  if (!parseLink(article)) throw new Error(`not a web link: ${article}`);
  // What is already reserved stays: switching on again adds no money.
  ledger.setSetting("trial_article", article);
}

export function trialLine(ledger: Ledger): string | null {
  const article = ledger.setting("trial_article");
  if (article === undefined) return null;
  const reserved = Number(ledger.setting("trial_reserved") ?? 0);
  return `trial limit: ${dollars(reserved)} of ${dollars(TRIAL_LIMIT)} reserved; the one article is ${article}`;
}

function reserve(ledger: Ledger, microdollars: number): void {
  if (ledger.reserve(microdollars, TRIAL_LIMIT)) return;
  throw new Error("not sent: it could pass the trial's spending limit");
}

// The fetch a model is built with.
export function trialFetch(ledger: Ledger, model: string, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    if (ledger.setting("trial_article") !== undefined) {
      const price = PRICES[model];
      if (!price) throw new Error(`not sent: the trial has no price for ${model}`);
      const body = typeof init?.body === "string" ? init.body : "";
      const request = body ? (JSON.parse(body) as { max_tokens?: unknown; generationConfig?: { maxOutputTokens?: unknown } }) : {};
      const output = request.max_tokens ?? request.generationConfig?.maxOutputTokens;
      if (typeof output !== "number") throw new Error("not sent: the request names no output limit");
      reserve(ledger, Math.ceil((Buffer.byteLength(body) + PROVIDER_TOKENS) * price[0] + output * price[1]));
    }
    return send(input, init);
  };
}

// Before reading-lite is asked to import something, which it pays a model for.
export async function reserveImport(ledger: Ledger, url: string): Promise<void> {
  const article = ledger.setting("trial_article");
  if (article === undefined) return;
  if (parseLink(url)?.key !== parseLink(article)!.key) throw new Error("not sent: the trial imports only its one article");
  const page = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!page.ok || (await page.arrayBuffer()).byteLength > ARTICLE_BYTES) {
    throw new Error(`not sent: the trial's article must load and be at most ${ARTICLE_BYTES} bytes`);
  }
  if (!ledger.claim("trial_imported")) throw new Error("not sent: the trial's one import is used");
  reserve(ledger, ARTICLE_COST);
}
