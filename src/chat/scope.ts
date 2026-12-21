import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { parseSpec } from "../model/providers.js";
import { activeModel } from "../status.js";

// Who a conversation is held with: the model's company and the gateway that carries it. A
// change of either starts a new conversation; a change of model within one company does not.
export const chatIdentity = (config: Config, provider: string): string =>
  `${provider}@${config.cloudflare.accountId ?? ""}/${config.cloudflare.gatewayId}`;

// Moves the stored conversation to the identity in use now, forgetting the old one for
// good. Run wherever the model can change or a run starts, not only at a chat message.
export function reconcileChat(config: Config, ledger: Ledger): void {
  ledger.reconcileChat(chatIdentity(config, parseSpec(activeModel(config, ledger))?.provider ?? ""));
}

// What a remembered turn or a delivered briefing belongs to: this bot, this chat
// and the provider identity that was talking, in the settings epoch the identity
// was last changed in. Both stores use this one key.
export function chatScope(config: Config, ledger: Ledger, chatId: number, provider: string): string {
  ledger.reconcileChat(chatIdentity(config, provider));
  const bot = config.telegramToken?.split(":")[0] ?? "";
  return `${bot}/${chatId}/${chatIdentity(config, provider)}/${ledger.setting("chat_epoch") ?? "0"}`;
}
