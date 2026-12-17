#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "./bot.js";
import { loadConfig, type Config } from "./config.js";
import { DeleteGate } from "./gate.js";
import { GmailClient } from "./gmail.js";
import { googleAuth, signIn } from "./google.js";
import { formatImport, Importer } from "./importer.js";
import { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { runChecks } from "./model/checks.js";
import { createModel, parseSpec } from "./model/providers.js";
import { parseCommand } from "./command.js";
import { editSenders, judgeWith } from "./newsletters.js";
import { ReadingLiteClient, type ReadingLite } from "./readinglite.js";
import { recover } from "./recover.js";
import { recordRun, type SweepResult } from "./record.js";
import { browserFetch } from "./repair/browser.js";
import { unknownPicker } from "./repair/model-pick.js";
import { Repairer } from "./repair/repairer.js";
import { Fetchers } from "./sources/index.js";
import { captionModel } from "./sources/model.js";
import { activeModel, statusReport, usableModel } from "./status.js";
import { listSweep, sweep } from "./sweep.js";
import { TelegramClient } from "./telegram.js";
import { trialFetch } from "./trial.js";
import { sweepVideos } from "./videos.js";
import { COMMIT } from "./version.js";

const USAGE = `usage: tuber <command>
  import <url>            add a link to reading-lite
  repair <reading link>   stage the text of a failed reading
  repair <inbox link>     read a staged X post or YouTube video again
  status                  show how the agent is set up
  check [provider:model]  run the check set a model must pass
  sweep newsletters       import the newsletters in your Gmail inbox
      [--list]            only say what it would do, changing nothing
      [--notify]          also send what changed to the Telegram chat
  sweep videos            import the videos in your YouTube playlist and
      [--notify]          remove those saved; --notify also tells the chat
  skip [add|remove <sender>]
                          whose mail sweeps leave in your inbox
  keep [add|remove <sender>]
                          whose mail sweeps always import
  google sign-in          sign in to Google and print the token (run by setup)
  bot                     answer the Telegram chat (run by the service)`;

const NO_GMAIL = "Gmail is not set up: run the setup script to sign in to Google";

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
    pickUnknown: unknownPicker(
      () => usableModel(config, ledger),
      (spec) => createModel(config, spec, trialFetch(ledger, config.trial, spec.id)),
    ),
  });
}

function known(command: string | undefined, args: string[]): boolean {
  switch (command) {
    case "status":
    case "bot":
      return args.length === 0;
    case "import":
    case "repair":
      return args.length === 1;
    case "check":
      return args.length <= 1;
    case "sweep":
      if (args[0] === "videos") return args.length === 1 || (args.length === 2 && args[1] === "--notify");
      return args[0] === "newsletters" && (args.length === 1 || (args.length === 2 && ["--list", "--notify"].includes(args[1]!)));
    case "skip":
    case "keep":
      return args.length === 0 || (args.length > 1 && (args[0] === "add" || args[0] === "remove"));
    case "google":
      return args.length === 1 && args[0] === "sign-in";
    default:
      return false;
  }
}

function judgeFor(config: Config, ledger: Ledger) {
  const id = activeModel(config, ledger);
  return judgeWith(config, ledger, id, (spec) => createModel(config, spec, trialFetch(ledger, config.trial, spec.id)));
}

// A sweep run by the timer: nobody is watching its log, so what changed, and what
// stops it, go to the chat. The same trouble is told once a day.
async function sweepAndTell(config: Config, ledger: Ledger, kind: "newsletter" | "video", run: () => Promise<SweepResult>): Promise<number> {
  // Each kind keeps its own, so one sweep's success does not hide the other's trouble.
  const key = kind === "video" ? "video_sweep_trouble" : "sweep_trouble";
  const { telegramToken, telegramOwnerId } = config;
  if (!telegramToken || !telegramOwnerId) throw new Error("--notify needs the Telegram token and account");
  const chat = new TelegramClient(config.telegramUrl, telegramToken);
  try {
    const { lines } = await run();
    ledger.setSetting(key, "");
    if (lines.length === 0) return 0;
    console.log(lines.join("\n"));
    await chat.sendMessage(telegramOwnerId, lines.join("\n"));
    return 0;
  } catch (err) {
    // First, so the log keeps the cause when the message cannot be sent either.
    log(`the sweep failed: ${errorText(err)}`);
    const trouble = `${new Date().toISOString().slice(0, 10)} ${errorText(err)}`;
    if (ledger.setting(key) !== trouble) {
      await chat.sendMessage(telegramOwnerId, `The ${kind} sweep failed: ${errorText(err)}`);
      ledger.setSetting(key, trouble);
    }
    throw err;
  }
}

async function main(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [command, ...rest] = args;
  const [argument] = rest;
  if (!known(command, rest)) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig(env);
  if (command === "google") {
    const { clientId, clientSecret } = config.google;
    if (!clientId || !clientSecret) throw new Error("TUBER_GOOGLE_CLIENT_ID and TUBER_GOOGLE_CLIENT_SECRET must be set");
    // Only the token goes to stdout: setup reads it from there.
    process.stdout.write(`${await signIn({ clientId, clientSecret }, { input: process.stdin, prompt: process.stderr })}\n`);
    return 0;
  }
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

    const auth = googleAuth(config);
    const mailbox = auth ? new GmailClient(auth) : undefined;
    if (command === "status") {
      const client = new ReadingLiteClient(config.readingLiteUrl, config.readingLiteToken ?? "");
      console.log(await statusReport(config, ledger, client, Date.now(), mailbox));
      return 0;
    }
    if (command === "skip" || command === "keep") {
      const [action, ...name] = rest as ["add" | "remove" | undefined, ...string[]];
      console.log(editSenders(ledger, command, action, name.join(" ")));
      return 0;
    }
    if (command === "sweep" && rest[0] === "newsletters") {
      const baseUrl = config.readingLiteUrl;
      // Listing changes nothing and needs no reading-lite token, so it leaves no record.
      if (rest[1] === "--list") {
        if (!mailbox) throw new Error(NO_GMAIL);
        for (const line of await listSweep({ mailbox, ledger, baseUrl, judge: judgeFor(config, ledger) })) console.log(line);
        return 0;
      }
      // Recorded from the first check, so a setup fault shows as a failed run.
      const run = () =>
        recordRun(config.statusDir, "newsletters", async (tally) => {
          if (!mailbox) throw new Error(NO_GMAIL);
          return sweep({ mailbox, client: readingLite(config), ledger, baseUrl, judge: judgeFor(config, ledger) }, tally);
        });
      if (rest[1] === "--notify") return await sweepAndTell(config, ledger, "newsletter", run);
      console.log((await run()).lines.join("\n") || "Nothing changed.");
      return 0;
    }
    const importerFor = () => {
      const client = readingLite(config);
      const sources = new Fetchers({
        toolsDir: config.toolsDir,
        invidiousUrls: config.invidiousUrls,
        captionModel: () => captionModel(config, ledger),
      });
      const baseUrl = config.readingLiteUrl;
      const importer = new Importer(client, ledger, {
        baseUrl,
        sources,
        recover: mailbox && ((raw, result) => recover({ mailbox, client, ledger, baseUrl }, raw, result)),
      });
      return { client, importer };
    };
    if (command === "sweep") {
      const run = () =>
        recordRun(config.statusDir, "videos", async (tally) => {
          if (!auth) throw new Error("Google is not set up: run the setup script to sign in to Google");
          return sweepVideos({ google: auth, importer: importerFor().importer, ledger, playlistTitle: config.youtubePlaylist }, tally);
        });
      if (rest[1] === "--notify") return await sweepAndTell(config, ledger, "video", run);
      console.log((await run()).lines.join("\n") || "Nothing changed.");
      return 0;
    }
    const { client, importer } = importerFor();
    if (command === "import") {
      const result = await importer.import(argument!);
      console.log(formatImport(result));
      return result.status === "ready" || result.status === "staged" ? 0 : 1;
    }

    if (command === "repair") {
      const target = parseCommand(`repair ${argument}`);
      if (target.kind !== "repair") throw new Error(`not a reading or inbox link or id: ${argument}`);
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
      mailbox,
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
