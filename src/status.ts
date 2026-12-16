import type { Config } from "./config.js";
import { daysLeft } from "./expiry.js";
import type { Mailbox } from "./gmail.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { checkResult } from "./model/checks.js";
import { hasKey, parseSpec, PROVIDERS, type ModelSpec } from "./model/providers.js";
import type { ReadingLite } from "./readinglite.js";
import { trialLine } from "./trial.js";
import { COMMIT, VERSION } from "./version.js";

export function activeModel(config: Config, ledger: Ledger): string {
  return ledger.setting("model") ?? config.defaultModel;
}

// The active model, when it has a key and has passed its check.
export function usableModel(config: Config, ledger: Ledger): ModelSpec | null {
  const spec = parseSpec(activeModel(config, ledger));
  return spec && hasKey(config, spec.provider) && checkResult(config, ledger, spec) ? spec : null;
}

export function modelLine(config: Config, ledger: Ledger): string {
  const id = activeModel(config, ledger);
  const spec = parseSpec(id);
  if (!spec) return `${id} (not a model setting)`;
  if (!hasKey(config, spec.provider)) return `${spec.id} (no key)`;
  const passed = checkResult(config, ledger, spec);
  return `${spec.id} (${passed === undefined ? "not checked" : passed ? "checked" : "failed its check"})`;
}

export function providerLine(config: Config): string {
  const keyed = PROVIDERS.filter((provider) => hasKey(config, provider));
  return keyed.length ? keyed.join(", ") : "none";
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
    `providers with a key: ${providerLine(config)}`,
    `telegram: ${config.telegramToken && config.telegramOwnerId ? "configured" : "not configured"}`,
    `gmail: ${gmail}`,
    `links remembered: ${ledger.readingCount()}`,
    ...(config.trial ? [trialLine(ledger)] : []),
  ].join("\n");
}
