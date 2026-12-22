// Which model writes a briefing: the active one, only when it has passed its check,
// and never in a trial; the dated list goes out instead. Tuber tries no other model.
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import type { Model, ModelSpec } from "../model/providers.js";
import { chatScope } from "../chat/scope.js";
import { parseSpec } from "../model/providers.js";
import { activeModel, usableModel } from "../status.js";
import type { BriefDeps } from "./run.js";
import { modelWriter } from "./writer.js";
import { existsSync } from "node:fs";
import { choose } from "../research/chooser.js";
import { braveSearch, type Search } from "../research/brave.js";
import { browserFetch } from "../repair/browser.js";
import { resolveAll, type ProbeDeps } from "./probe.js";
import { modelAsk } from "../last30/model.js";
import { engineClient, type RunEngine } from "../last30/engine.js";
import { googleAuth } from "../google.js";
import { modelReader } from "../research/reader.js";
import type { Fetch } from "../repair/browser.js";
import type { GoogleCalls } from "../videos.js";
import type { RoutineWeb } from "./web.js";

export function briefingWriter(config: Config, ledger: Ledger, make: (spec: ModelSpec) => Model): BriefDeps["writer"] {
  if (config.trial) return { unavailable: "a paid trial is on, so no model was asked" };
  const spec = usableModel(config, ledger);
  if (!spec) return { unavailable: "no model is ready" };
  return { write: modelWriter(make(spec)) };
}

// The key a briefing sent to this chat is kept under: the gateway the chat talks to now,
// whether or not a model is usable, so a list sent while none was still answers a question later.
export function briefingScope(config: Config, ledger: Ledger, chatId: number): string {
  return chatScope(config, ledger, chatId);
}

// What a routine with no saved sources may reach on the web, under the typed question's own limits: never in a paid trial,
// a lookup only with search on, and the 30-day engine only when it is on and installed. Each part says why when it cannot be used.
export function briefingWeb(
  config: Config,
  ledger: Ledger,
  make: (spec: ModelSpec) => Model,
  own: { search?: Search; page?: Fetch; resolve?: ProbeDeps["resolve"]; engine?: RunEngine; installed?: () => boolean; fetch?: typeof fetch; google?: GoogleCalls | undefined; now?: () => number } = {},
): RoutineWeb {
  if (config.trial) return { searchBlocked: "a paid trial is on", last30Blocked: "a paid trial is on" };
  const spec = usableModel(config, ledger);
  if (!spec) return { searchBlocked: "no model is ready", last30Blocked: "no model is ready" };
  const model = make(spec);
  const installed = (own.installed ?? (() => existsSync(config.last30Socket)))();
  return {
    ...(config.search ? {} : { searchBlocked: "search is not on" }),
    ...(!config.last30 ? { last30Blocked: "30-day answers are off on this install" } : installed ? {} : { last30Blocked: "the 30-day engine is not installed" }),
    choose: (prompt, now, signal) => choose(model, prompt, now, undefined, undefined, signal),
    lookup: {
      search: own.search ?? (config.braveKey ? braveSearch(config.braveKey) : () => Promise.reject(new Error("there is no search key"))),
      page: own.page ?? browserFetch(config.browserPublicSocket),
      resolve: own.resolve ?? resolveAll,
      read: config.searchEvidence === "excerpts" ? modelReader(model) : undefined,
    },
    last30: {
      engine: own.engine ?? engineClient(config.last30Socket, own.now ?? Date.now),
      ask: modelAsk(model),
      fetch: own.fetch ?? fetch,
      google: "google" in own ? own.google : googleAuth(config),
    },
  };
}
