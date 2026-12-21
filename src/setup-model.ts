// Run by deploy/setup.sh as tuber, with the agent's settings, after its questions:
//   setup-model.js check   exits 3 when the chosen model cannot be used for want of a gateway token or a catalog id
//   setup-model.js ask     asks for a catalog id, and keeps the answer
// The bot never moves to another company by itself, so a setting that is no catalog id
// is put to the owner here. With no answer the choice stays as it is.
import { reconcileChat } from "./chat/scope.js";
import { createInterface } from "node:readline";
import { loadConfig, type Config } from "./config.js";
import { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { hasKey, parseSpec, PROVIDERS, type ModelSpec } from "./model/providers.js";
import { activeModel } from "./status.js";

const NEEDS_CHOICE = 3;

function usable(config: Config, wanted: string): ModelSpec | null {
  const spec = parseSpec(wanted);
  return spec && hasKey(config) && !(spec.auto && config.trial) ? spec : null;
}

// The configured default, then each company's own default, in the order status lists them.
function offer(config: Config): ModelSpec | undefined {
  for (const wanted of [config.defaultModel, ...PROVIDERS]) {
    const spec = parseSpec(wanted);
    if (spec && !(spec.auto && config.trial)) return spec;
  }
  return undefined;
}

async function ask(config: Config, ledger: Ledger): Promise<void> {
  const current = activeModel(config, ledger);
  if (usable(config, current)) return;
  const say = (text: string) => process.stdout.write(text);
  if (!hasKey(config)) {
    say("There is no Cloudflare account ID and gateway token, so the chat has no model until both are entered.\n");
    return;
  }
  const asked = parseSpec(current);
  say(asked?.auto && config.trial ? `The chat model ${current} is Auto Router, which a paid trial does not use.\n` : `The chat model ${current} is not a company/model catalog id.\n`);
  const suggested = offer(config);
  const prompt = suggested ? `Model to use [Enter for ${suggested.id}, s keeps ${current}]: ` : `Model to use, as company/model (s keeps ${current}): `;
  // Not a terminal interface: setup's own questions read lines the same way.
  const lines = createInterface({ input: process.stdin, terminal: false });
  say(prompt);
  for await (const line of lines) {
    const answer = line.trim();
    if (answer === "s") {
      say(`The chat model stays ${current}.\n`);
      return;
    }
    const chosen = answer ? parseSpec(answer) : suggested;
    if (chosen?.auto && config.trial) say("Auto Router is not used in a paid trial.\n");
    else if (!chosen) say(`${answer || "That"} is not a company/model catalog id.\n`);
    else {
      ledger.setSetting("model", chosen.id);
      reconcileChat(config, ledger);
      say(`The chat model is now ${chosen.id}. The bot checks it as it starts.\n`);
      lines.close();
      return;
    }
    say(prompt);
  }
  say(`\nNo answer, so the chat model stays ${current}.\n`);
}

async function main(mode: string | undefined): Promise<number> {
  if (mode !== "check" && mode !== "ask") {
    console.error("usage: setup-model.js check | ask");
    return 2;
  }
  const config = loadConfig(process.env);
  const ledger = Ledger.open(config.stateDir);
  try {
    if (mode === "check") return usable(config, activeModel(config, ledger)) ? 0 : NEEDS_CHOICE;
    await ask(config, ledger);
    return 0;
  } finally {
    ledger.close();
  }
}

process.exitCode = await main(process.argv[2]).catch((err: unknown) => {
  console.error(`setup-model: ${errorText(err)}`);
  return 1;
});
