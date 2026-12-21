import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { trialFetch } from "../trial.js";
import { checkedPool } from "./checks.js";
import { createModel, type Model, type ModelSpec } from "./providers.js";

// The model every caller builds: through the trial's spending limit, and for Auto Router with
// the pool that passed, this conversation's session id, and a note of which model answered.
export function makeModel(config: Config, ledger: Ledger, spec: ModelSpec): Model {
  return createModel(
    config,
    spec,
    trialFetch(ledger, config.trial, spec.id),
    spec.auto
      ? {
          checked: () => checkedPool(config, ledger, spec),
          session: () => ledger.chatSession(),
          answered: (model) => ledger.setSetting("routed_model", model ?? ""),
        }
      : undefined,
  );
}
