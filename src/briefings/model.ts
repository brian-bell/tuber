// Which model writes a briefing: the active one, only when it has passed its check,
// and never in a trial; the dated list goes out instead. No other provider is tried.
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import type { Model, ModelSpec } from "../model/providers.js";
import { chatScope } from "../chat/scope.js";
import { parseSpec } from "../model/providers.js";
import { activeModel, usableModel } from "../status.js";
import type { BriefDeps } from "./run.js";
import { modelWriter } from "./writer.js";

export function briefingWriter(config: Config, ledger: Ledger, make: (spec: ModelSpec) => Model): BriefDeps["writer"] {
  if (config.trial) return { unavailable: "a paid trial is on, so no model was asked" };
  const spec = usableModel(config, ledger);
  if (!spec) return { unavailable: "no model is ready" };
  return { write: modelWriter(make(spec)) };
}

// The key a briefing sent to this chat is kept under: the provider the chat talks to now,
// whether or not a model is usable, so a list sent while none was still answers a question later.
export function briefingScope(config: Config, ledger: Ledger, chatId: number): string {
  return chatScope(config, ledger, chatId, parseSpec(activeModel(config, ledger))?.provider ?? "");
}
