// Which model writes a briefing: the active one, only when it has passed its check,
// and never in a trial; the dated list goes out instead. No other provider is tried.
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import type { Model, ModelSpec } from "../model/providers.js";
import { usableModel } from "../status.js";
import type { BriefDeps } from "./run.js";
import { modelWriter } from "./writer.js";

export function briefingWriter(config: Config, ledger: Ledger, make: (spec: ModelSpec) => Model): BriefDeps["writer"] {
  if (config.trial) return { unavailable: "a paid trial is on, so no model was asked" };
  const spec = usableModel(config, ledger);
  if (!spec) return { unavailable: "no model is ready" };
  return { write: modelWriter(make(spec)) };
}

// The provider whose model would write a briefing now, empty when none would.
export function writerProvider(config: Config, ledger: Ledger): string {
  return config.trial ? "" : (usableModel(config, ledger)?.provider ?? "");
}
