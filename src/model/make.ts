import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { trialFetch } from "../trial.js";
import { chatIdentity } from "../chat/scope.js";
import { checkedPool } from "./checks.js";
import { createModel, type Model, type ModelSpec } from "./providers.js";

// The model every caller builds: through the trial's spending limit, and for Auto Router with
// the pool that passed, a session id and a note of which model answered. The id is fixed when the
// model is built: a chat passes the id of its conversation, so a call that outlives /new keeps the id it
// began under, and a job (a briefing, a newsletter, a caption, the command line) gets an id of its own.
export function makeModel(config: Config, ledger: Ledger, spec: ModelSpec, session: string = randomUUID()): Model {
  return createModel(
    config,
    spec,
    trialFetch(ledger, config.trial, spec.id),
    spec.auto
      ? {
          checked: () => checkedPool(config, ledger, spec),
          session: () => session,
          answered: (model) => ledger.setRoutedModel(chatIdentity(config), model),
        }
      : undefined,
  );
}
