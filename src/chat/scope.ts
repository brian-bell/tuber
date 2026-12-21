import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";

// Who a conversation is held with: the gateway that carries it. A change of gateway starts a new
// conversation; a change of model, even to another company's, does not, because Cloudflare
// carries every message and Auto Router may pick any checked company's model for a reply.
export const chatIdentity = (config: Config): string => `${config.cloudflare.accountId ?? ""}/${config.cloudflare.gatewayId}`;

// Moves the stored conversation to the identity in use now, forgetting the old one for
// good. Run wherever the model can change or a run starts, not only at a chat message.
export function reconcileChat(config: Config, ledger: Ledger): void {
  ledger.reconcileChat(chatIdentity(config));
}

// What a remembered turn or a delivered briefing belongs to: this bot, this chat
// and the gateway that was talking, in the settings epoch the identity
// was last changed in. Both stores use this one key.
export function chatScope(config: Config, ledger: Ledger, chatId: number): string {
  ledger.reconcileChat(chatIdentity(config));
  const bot = config.telegramToken?.split(":")[0] ?? "";
  return `${bot}/${chatId}/${chatIdentity(config)}/${ledger.setting("chat_epoch") ?? "0"}`;
}
