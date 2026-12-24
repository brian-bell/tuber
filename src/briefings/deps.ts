// What the installed timer's `brief` command runs a routine with. A feed is read through the public-only transport here exactly as the bot reads it,
// and this is the one place the command builds its reads, so a test can see it.
import type { Config } from "../config.js";
import { googleAuth } from "../google.js";
import type { Ledger } from "../ledger.js";
import { makeModel } from "../model/make.js";
import { browserFetch } from "../repair/browser.js";
import type { TelegramClient } from "../telegram.js";
import { briefingScope, briefingWeb, briefingWriter } from "./model.js";
import { resolveAll } from "./public.js";
import type { BriefDeps } from "./run.js";
import { publicFetch } from "./transport.js";

export function briefDeps(config: Config, ledger: Ledger, chat: TelegramClient | undefined, send: boolean, now: () => Date): BriefDeps {
  const { telegramOwnerId } = config;
  return {
    ledger,
    chat: send ? chat : undefined,
    ownerId: telegramOwnerId,
    read: { fetch, transport: publicFetch, resolve: resolveAll, page: browserFetch(config.browserSocket) },
    writer: briefingWriter(config, ledger, (spec) => makeModel(config, ledger, spec)),
    google: googleAuth(config),
    // A preview sends nothing, so it spends no search either.
    ...(send ? { web: briefingWeb(config, ledger, (spec) => makeModel(config, ledger, spec)) } : {}),
    now,
    ...(telegramOwnerId !== undefined ? { scope: briefingScope(config, ledger, telegramOwnerId) } : {}),
  };
}
