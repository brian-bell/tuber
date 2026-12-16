import type { Config } from "./config.js";
import { daysLeft } from "./expiry.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { hasPassed } from "./model/checks.js";
import { hasKey, parseSpec, PROVIDERS } from "./model/providers.js";
import type { ReadingLite } from "./readinglite.js";
import { COMMIT, VERSION } from "./version.js";

export function activeModel(config: Config, ledger: Ledger): string {
  return ledger.setting("model") ?? config.defaultModel;
}

export function modelLine(config: Config, ledger: Ledger): string {
  const id = activeModel(config, ledger);
  const spec = parseSpec(id);
  if (!spec) return `${id} (not a model setting)`;
  if (!hasKey(config, spec.provider)) return `${spec.id} (no key)`;
  if (hasPassed(ledger, spec)) return `${spec.id} (checked)`;
  return `${spec.id} (${ledger.check(spec.id)?.passed === false ? "failed its check" : "not checked"})`;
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
  const expires = config.readingLiteTokenExpires;
  return [
    `tuber ${VERSION} (${COMMIT})`,
    `reading-lite: ${readingLite}`,
    `token expires: ${expires ? `${expires} (${daysLeft(expires, now)} days)` : "not recorded"}`,
    `model: ${modelLine(config, ledger)}`,
    `providers with a key: ${providerLine(config)}`,
    `telegram: ${config.telegramToken && config.telegramOwnerId ? "configured" : "not configured"}`,
    `links remembered: ${ledger.readingCount()}`,
  ].join("\n");
}
