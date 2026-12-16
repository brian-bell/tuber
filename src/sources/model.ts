import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { checkResult } from "../model/checks.js";
import { createModel, hasKey, parseSpec, type Model } from "../model/providers.js";
import { activeModel, modelLine } from "../status.js";
import { trialFetch } from "../trial.js";

// The model that reads frames, or why there is none. It is the model chat uses,
// by the same rule: chosen, with its key, and past its check.
export function captionModel(config: Config, ledger: Ledger): Model | string {
  // The limit prices a request by its bytes, so a video's frames always pass it,
  // and failing each time would keep the post itself out of the inbox.
  if (config.trial) return "captions are not read while a paid trial's spending limit is on";
  const spec = parseSpec(activeModel(config, ledger));
  if (!spec || !hasKey(config, spec.provider) || !checkResult(config, ledger, spec)) {
    return `no model is ready to read frames (${modelLine(config, ledger)})`;
  }
  return createModel(config, spec, trialFetch(ledger, config.trial, spec.id));
}
