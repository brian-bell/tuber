#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "./bot.js";
import { loadConfig, type Config } from "./config.js";
import { DeleteGate } from "./gate.js";
import { formatImport, Importer } from "./importer.js";
import { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { runChecks } from "./model/checks.js";
import { createModel, parseSpec } from "./model/providers.js";
import { parseCommand } from "./command.js";
import { ReadingLiteClient, type ReadingLite } from "./readinglite.js";
import { browserFetch } from "./repair/browser.js";
import { modelPick } from "./repair/model-pick.js";
import { Repairer } from "./repair/repairer.js";
import { Fetchers } from "./sources/index.js";
import { captionModel } from "./sources/model.js";
import { activeModel, statusReport, usableModel } from "./status.js";
import { TelegramClient } from "./telegram.js";
import { trialFetch } from "./trial.js";
import { COMMIT } from "./version.js";

const USAGE = `usage: tuber <command>
  import <url>            add a link to reading-lite
  repair <reading link>   stage the text of a failed reading
  status                  show how the agent is set up
  check [provider:model]  run the check set a model must pass
  bot                     answer the Telegram chat (run by the service)`;

function readingLite(config: Config): ReadingLiteClient {
  if (!config.readingLiteToken) throw new Error("TUBER_READINGLITE_TOKEN is not set");
  return new ReadingLiteClient(config.readingLiteUrl, config.readingLiteToken);
}

// Run by a person or a crew, so it needs no chat.
function repairer(config: Config, client: ReadingLite, importer: Importer, ledger: Ledger): Repairer {
  return new Repairer({
    client,
    importer,
    baseUrl: config.readingLiteUrl,
    fetchPage: browserFetch(config.browserSocket),
    pickUnknown: async (failure) => {
      const spec = usableModel(config, ledger);
      if (!spec) throw new Error(`${failure.code} has no rule, and the model is unavailable`);
      return modelPick(createModel(config, spec, trialFetch(ledger, config.trial, spec.id)), failure);
    },
  });
}

async function main(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [command, argument, ...rest] = args;
  const takesArgument = command === "import" || command === "repair" || command === "check";
  const known = takesArgument || command === "status" || command === "bot";
  if (!known || rest.length > 0 || ((command === "import" || command === "repair") && !argument) || (argument && !takesArgument)) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig(env);
  const ledger = Ledger.open(config.stateDir);
  try {
    // A trial's count lasts until root switches the trial off.
    if (!config.trial) ledger.endTrial();

    if (command === "check") {
      const spec = parseSpec(argument ?? activeModel(config, ledger));
      if (!spec) throw new Error(`not a provider:model setting: ${argument}`);
      const { passed, results, usage } = await runChecks(config, createModel(config, spec, trialFetch(ledger, config.trial, spec.id)), spec, ledger);
      for (const result of results) console.log(`${result.passed ? "pass" : "FAIL"}  ${result.message}  ->  ${result.detail}`);
      console.log(`${spec.id}: ${passed ? "passed" : "failed"} (${usage.input} tokens in, ${usage.output} out)`);
      return passed ? 0 : 1;
    }

    if (command === "status") {
      const client = new ReadingLiteClient(config.readingLiteUrl, config.readingLiteToken ?? "");
      console.log(await statusReport(config, ledger, client));
      return 0;
    }
    const client = readingLite(config);
    const sources = new Fetchers({
      toolsDir: config.toolsDir,
      invidiousUrls: config.invidiousUrls,
      captionModel: () => captionModel(config, ledger),
    });
    const importer = new Importer(client, ledger, { baseUrl: config.readingLiteUrl, sources });
    if (command === "import") {
      const result = await importer.import(argument!);
      console.log(formatImport(result));
      return result.status === "ready" || result.status === "staged" ? 0 : 1;
    }

    if (command === "repair") {
      const target = parseCommand(`repair ${argument}`);
      if (target.kind !== "repair") throw new Error(`not a reading link or id: ${argument}`);
      const result = await repairer(config, client, importer, ledger).repair(target.id);
      console.log(result.reply);
      return result.repaired ? 0 : 1;
    }

    if (!config.telegramToken || !config.telegramOwnerId) {
      throw new Error("TUBER_TELEGRAM_TOKEN and TUBER_TELEGRAM_OWNER_ID must both be set");
    }
    // The service's own folder, gone whenever it stops. An update waits for this
    // file to name the version it switched to.
    const runtime = env.RUNTIME_DIRECTORY;
    const bot = new Bot({
      ...(runtime ? { ready: () => writeFileSync(join(runtime, "ready"), COMMIT) } : {}),
      config,
      chat: new TelegramClient(config.telegramUrl, config.telegramToken),
      client,
      importer,
      gate: new DeleteGate(client, ledger, config.readingLiteUrl),
      ledger,
      ownerId: config.telegramOwnerId,
    });
    const stop = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
    log("tuber is listening");
    await bot.listen(stop.signal);
    return 0;
  } finally {
    ledger.close();
  }
}

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (err) => {
    log(errorText(err));
    process.exit(1);
  },
);
