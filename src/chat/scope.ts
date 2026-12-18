import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";

// What a remembered turn or a delivered briefing belongs to: this bot, this chat
// and the provider (and, for an owner's own server, which server) that was
// talking, in the settings epoch the model was last changed in. Both stores use
// this one key, so a provider change, even one made back again, leaves the old
// ones unreachable.
export function chatScope(config: Config, ledger: Ledger, chatId: number, provider: string): string {
  const bot = config.telegramToken?.split(":")[0] ?? "";
  const server = provider === "compatible" ? `@${config.compatibleBaseUrl ?? ""}` : "";
  return `${bot}/${chatId}/${provider}${server}/${ledger.setting("chat_epoch") ?? "0"}`;
}
