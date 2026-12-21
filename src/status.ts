import type { Config } from "./config.js";
import { daysLeft } from "./expiry.js";
import type { Mailbox } from "./gmail.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { chatIdentity } from "./chat/scope.js";
import { checkedPool, checkResult } from "./model/checks.js";
import { hasKey, parseSpec, type ModelSpec } from "./model/providers.js";
import type { ReadingLite } from "./readinglite.js";
import { trialLine } from "./trial.js";
import { COMMIT, VERSION } from "./version.js";

export function activeModel(config: Config, ledger: Ledger): string {
  return ledger.setting("model") ?? config.defaultModel;
}

// The active model, when it has a key and has passed its check.
export function usableModel(config: Config, ledger: Ledger): ModelSpec | null {
  const spec = parseSpec(activeModel(config, ledger));
  return spec && hasKey(config) && checkResult(config, ledger, spec) ? spec : null;
}

export function modelLine(config: Config, ledger: Ledger): string {
  const id = activeModel(config, ledger);
  const spec = parseSpec(id);
  if (!spec) return `${id} (not a model setting)`;
  if (!hasKey(config)) return `${spec.id} (no gateway token)`;
  if (spec.auto && config.trial) return `${spec.id} (not used in a paid trial)`;
  const passed = checkResult(config, ledger, spec);
  const state = passed === undefined ? "not checked" : passed ? "checked" : "failed its check";
  if (!spec.auto) return `${spec.id} (${state})`;
  const pool = checkedPool(config, ledger, spec).map((member) => member.id).join(", ");
  const answered = ledger.routedModel(chatIdentity(config));
  return `${spec.id} (${state}; pool: ${pool || "none checked"}; last answered by ${answered || "none yet"})`;
}

export function gatewayLine(config: Config): string {
  return hasKey(config) ? `${config.cloudflare.gatewayId} (token set)` : "none (no account ID or token set)";
}

export async function statusReport(
  config: Config,
  ledger: Ledger,
  client: ReadingLite,
  now: number = Date.now(),
  mailbox?: Mailbox,
): Promise<string> {
  let readingLite = "no token set";
  if (config.readingLiteToken) {
    try {
      await client.whoami();
      readingLite = "token accepted";
    } catch (err) {
      readingLite = errorText(err);
    }
  }
  let gmail = "not set up";
  if (mailbox) {
    try {
      gmail = await mailbox.address();
    } catch (err) {
      gmail = errorText(err);
    }
  }
  const expires = config.readingLiteTokenExpires;
  return [
    `tuber ${VERSION} (${COMMIT})`,
    `reading-lite: ${readingLite}`,
    `token expires: ${expires ? `${expires} (${daysLeft(expires, now)} days)` : "not recorded"}`,
    `model: ${modelLine(config, ledger)}`,
    `cloudflare gateway: ${gatewayLine(config)}`,
    `telegram: ${config.telegramToken && config.telegramOwnerId ? "configured" : "not configured"}`,
    `gmail: ${gmail}`,
    `links remembered: ${ledger.readingCount()}`,
    ...(config.trial ? [trialLine(ledger)] : []),
  ].join("\n");
}
