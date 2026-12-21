import { z } from "zod";
import { registerSecret } from "../log.js";

export interface Input { message: string; names?: string[]; topic?: string; replying?: boolean }

// Workers AI documents numbers. Clef Flash's SystemOne implementation wraps them in typed answers.
export const numeric = z.number().min(0).max(1);
export const probability = z.union([
  numeric,
  z.object({ type: z.literal("noul"), noul: numeric }).transform(answer => answer.noul),
]);
// Only messages constructed here may reach stderr. Provider errors can contain request data.
export class ClefError extends Error {}
export class RateLimitError extends ClefError {
  constructor(readonly retryAfter: string | null) { super("HTTP 429"); }
}

// Only descend through recognized response envelopes. Never search arbitrary
// provider fields or print their keys, messages, or values in diagnostics.
function parseResponse<T>(body: unknown, schema: z.ZodType<{ answers: T }>, model: Model) {
  const pathParts: string[] = [];
  let result = body;
  const wrappers = model === "jev" ? ["result", "output", "response", "data"] : ["result"];
  for (let depth = 0; depth < 5; depth++) {
    if (typeof result === "string" && model === "jev" && pathParts.length) {
      try { result = JSON.parse(result); } catch { throw new ClefError("Jev returned non-JSON text inside the response envelope."); }
    }
    if (Array.isArray(result) && model === "jev" && result.length === 1) {
      result = result[0];
      pathParts.push("0");
      continue;
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new ClefError(`Expected one response object at ${pathParts.join(".") || "root"}.`);
    }
    const fields = result as Record<string, unknown>;
    if (("success" in fields && fields.success !== true) || fields.error ||
        (Array.isArray(fields.errors) && fields.errors.length)) {
      throw new ClefError(`Workers AI returned an unsuccessful response at ${pathParts.join(".") || "root"}.`);
    }
    if ("answers" in fields) break;
    const nested = wrappers.filter(key => Object.hasOwn(fields, key));
    if (nested.length !== 1 || depth === 4) {
      const known = ["model", "usage", "status", "code", "message", "errors", "success", "choices", ...wrappers]
        .filter(key => Object.hasOwn(fields, key));
      throw new ClefError(`Missing answers at ${pathParts.join(".") || "root"}. Recognized fields [${known.join(", ")}], other fields ${Object.keys(fields).length - known.length}.`);
    }
    const key = nested[0]!;
    pathParts.push(key);
    result = fields[key];
  }
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = [...pathParts, ...issue.path.slice(0, 3)].filter(Boolean).join(".");
    // These are fixed diagnostics from the choice schema. Never print a Zod
    // message that contains input supplied by the provider.
    if (issue.code === "custom") {
      const reason = issue.path.at(-1) === "probabilities"
        ? "Option probabilities do not sum to one." : "Selected option does not have the highest probability.";
      throw new ClefError(`Invalid Workers AI response at ${path}. ${reason}`);
    }
    let value: unknown = result;
    for (const part of issue.path) {
      value = value && typeof value === "object" ? Reflect.get(value, part) : undefined;
    }
    const shape = value === null ? "null" : Array.isArray(value) ? "array" :
      typeof value === "object" ? "object" : typeof value;
    throw new ClefError(`Invalid Workers AI response at ${path} (${shape}). Check the answer type and probabilities.`);
  }
  return parsed.data.answers;
}

function networkError(error: unknown): ClefError {
  if (error instanceof Error && error.name === "TimeoutError") return new ClefError("Workers AI timed out after 30 seconds.");
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const known = ["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "CERT_HAS_EXPIRED"];
  const detail = typeof code === "string" && known.includes(code) ? ` (${code})` : "";
  return new ClefError(`Connection to api.cloudflare.com failed${detail}. Check DNS, proxy and TLS settings.`);
}

export const modelIds = { clef: "clef-flash", jev: "typesafe/jev-1.14.0" } as const;
export type Model = keyof typeof modelIds;

export function decisionClient<T>(account: string, token: string, prompts: object, schema: z.ZodType<{ answers: T }>, send: typeof fetch, model: Model) {
  registerSecret(token);
  account = account.trim();
  token = token.trim();
  if (!/^[a-f0-9]{32}$/i.test(account)) throw new ClefError("CLOUDFLARE_ACCOUNT_ID must be the 32 hexadecimal characters of the account ID.");
  if (!/^[!-~]+$/.test(token)) throw new ClefError("CLOUDFLARE_API_TOKEN must contain only the token, without a Bearer prefix or spaces.");
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run`;
  const endpoint = model === "jev" ? base : `${base}/@cf/cloudflare/clef-flash`;
  return async ({ message, names = [], topic, replying = false }: Input) => {
    const input = { state: { message, briefingNames: names, priorTopic: topic ?? null, replying }, questions: prompts };
    // Third-party models use Cloudflare's unified endpoint and a nested input.
    const payload = model === "jev" ? { model: modelIds.jev, input } : { model: modelIds.clef, ...input };
    const response = await send(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(error => { throw networkError(error); });
    if (model === "jev" && response.status === 402) {
      // Interpret only known billing indicators. Never print the provider body or balance.
      const body = await response.json().catch(() => null);
      const errors = Array.isArray(body?.errors) ? body.errors : [body?.error ?? body];
      const insufficient = errors.some((e: unknown) => {
        if (!e || typeof e !== "object") return false;
        return ("code" in e && e.code === 2052) ||
          ("extra" in e && e.extra && typeof e.extra === "object" &&
            "reason" in e.extra && e.extra.reason === "insufficient_balance") ||
          ("code" in e && e.code === 2021 && "message" in e && typeof e.message === "string" &&
            e.message.startsWith("Insufficient balance"));
      });
      throw new ClefError(insufficient
        ? "HTTP 402. Insufficient Cloudflare AI Gateway credits for Jev. Check the Unified Billing balance."
        : "HTTP 402. Jev payment failed. Check Cloudflare AI Gateway Unified Billing or the configured provider key's billing.");
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new RateLimitError(response.headers.get("retry-after"));
    }
    if (!response.ok) throw new ClefError(`HTTP ${response.status}`);
    const body: unknown = await response.json().catch(error => {
      if (error instanceof SyntaxError) throw new ClefError("Workers AI response was not valid JSON.");
      throw networkError(error);
    });
    return parseResponse(body, schema, model);
  };
}
