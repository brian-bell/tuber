#!/usr/bin/env node
import { resolveAll } from "./briefings/public.js";
import { publicFetch } from "./briefings/transport.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "./bot.js";
import { plan, runDue, runNow, compose, type BriefDeps } from "./briefings/run.js";
import { etParts, WEEKDAYS } from "./briefings/time.js";
import { briefingWriter, briefingScope, briefingWeb } from "./briefings/model.js";
import { setupBuild } from "./build/setup.js";
import { shadowFromEnv } from "./intent/shadow.js";
import { loadConfig, type Config } from "./config.js";
import { DeleteGate } from "./gate.js";
import { GmailClient } from "./gmail.js";
import { googleAuth, signIn } from "./google.js";
import { formatImport, Importer } from "./importer.js";
import { Ledger } from "./ledger.js";
import { errorText, log } from "./log.js";
import { runChecks, runPoolChecks } from "./model/checks.js";
import { makeModel } from "./model/make.js";
import { parseSpec } from "./model/providers.js";
import { parseCommand } from "./command.js";
import { editSenders, judgeWith } from "./newsletters.js";
import { ReadingLiteClient, type ReadingLite } from "./readinglite.js";
import { recover } from "./recover.js";
import { recordRun, SetupFault, type Job, type SweepResult, type Tally } from "./record.js";
import { browserFetch } from "./repair/browser.js";
import { unknownPicker } from "./repair/model-pick.js";
import { Repairer } from "./repair/repairer.js";
import { searchSmoke } from "./research/smoke.js";
import { loadSkills, SKILLS_DIR } from "./skills/registry.js";
import { socketTransform } from "./skills/sandbox.js";
import { Fetchers } from "./sources/index.js";
import { captionModel } from "./sources/model.js";
import { activeModel, statusReport, usableModel } from "./status.js";
import { listSweep, sweep } from "./sweep.js";
import { TelegramClient } from "./telegram.js";
import { traceChat } from "./receipt.js";
import { AlreadyRunning, exclusive, listFailed, sweepFailed } from "./repairs.js";
import { sweepVideos } from "./videos.js";
import { COMMIT } from "./version.js";

const USAGE = `usage: tuber <command>
  import <url>            add a link to reading-lite
  repair <reading link>   stage the text of a failed reading
  repair <inbox link>     read a staged X post or YouTube video again
  status                  show how the agent is set up
  check [company/model] run the check set a model must pass
  search-check            try the search key and the public browser service,
                          whether or not search is on
  sweep newsletters       import the newsletters in your Gmail inbox
      [--list]            only say what it would do, changing nothing
      [--notify]          also send what changed to the Telegram chat
  sweep failed            repair the failed readings in reading-lite: stage a
      [--list]            fix or resubmit; --list only says what it would do
      [--notify]          and --notify also sends what changed to the chat
  sweep videos            import the videos in your YouTube playlist and
      [--notify]          remove those saved; --notify also tells the chat
  brief due [--notify]    send the routines whose time has come
  brief run <name>        run one routine now; --print shows it, sending nothing
  brief list              the routines, their times and when each last went
  skip [add|remove <sender>]
                          whose mail sweeps leave in your inbox
  keep [add|remove <sender>]
                          whose mail sweeps always import
  google sign-in          sign in to Google and print the token (run by setup)
  bot                     answer the Telegram chat (run by the service)`;

const NO_GMAIL = "Gmail is not set up: run the setup script to sign in to Google";

// A setup fault is recorded as a failed run but never sent to the chat, which is
// how it always behaved.
function beforeSweep<T>(prepare: () => T): T {
  try {
    return prepare();
  } catch (err) {
    throw err instanceof SetupFault ? err : new SetupFault(errorText(err));
  }
}

function readingLite(config: Config): ReadingLiteClient {
  if (!config.readingLiteToken) throw new SetupFault("TUBER_READINGLITE_TOKEN is not set");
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
      (spec) => makeModel(config, ledger, spec),
    ),
  });
}

function known(command: string | undefined, args: string[]): boolean {
  switch (command) {
    case "status":
    case "search-check":
    case "bot":
      return args.length === 0;
    case "import":
    case "repair":
      return args.length === 1;
    case "check":
      return args.length <= 1;
    case "sweep":
      if (args[0] === "failed") return args.length === 1 || (args.length === 2 && ["--list", "--notify"].includes(args[1]!));
      if (args[0] === "videos") return args.length === 1 || (args.length === 2 && args[1] === "--notify");
      return args[0] === "newsletters" && (args.length === 1 || (args.length === 2 && ["--list", "--notify"].includes(args[1]!)));
    case "skip":
    case "keep":
      return args.length === 0 || (args.length > 1 && (args[0] === "add" || args[0] === "remove"));
    case "brief":
      if (args[0] === "due") return args.length === 1 || (args.length === 2 && args[1] === "--notify");
      if (args[0] === "run") return (args.length === 2 || (args.length === 3 && args[2] === "--print")) && !args[1]!.startsWith("-");
      return args[0] === "list" && args.length === 1;
    case "google":
      return args.length === 1 && args[0] === "sign-in";
    default:
      return false;
  }
}

function judgeFor(config: Config, ledger: Ledger) {
  const id = activeModel(config, ledger);
  return judgeWith(config, ledger, id, (spec) => makeModel(config, ledger, spec));
}

// A sweep run by the timer: nobody is watching its log, so what changed, and what
// stops it, go to the chat. The same trouble is told once a day.
async function sweepAndTell(
  config: Config,
  ledger: Ledger,
  kind: "newsletter" | "video" | "repair",
  job: Job,
  run: (tally: Tally) => Promise<SweepResult>,
): Promise<number> {
  // Each kind keeps its own, so one sweep's success does not hide the other's trouble.
  const key = { newsletter: "sweep_trouble", video: "video_sweep_trouble", repair: "repair_sweep_trouble" }[kind];
  const { telegramToken, telegramOwnerId } = config;
  const chat = telegramToken && telegramOwnerId ? new TelegramClient(config.telegramUrl, telegramToken) : undefined;
  try {
    const { lines } = await recordRun(config.statusDir, job, async (tally) => {
      if (!chat) throw new SetupFault("--notify needs the Telegram token and account");
      return run(tally);
    });
    ledger.setSetting(key, "");
    if (lines.length === 0) return 0;
    console.log(lines.join("\n"));
    await chat!.sendMessage(telegramOwnerId!, lines.join("\n"));
    return 0;
  } catch (err) {
    if (err instanceof SetupFault || !chat) throw err;
    // First, so the log keeps the cause when the message cannot be sent either.
    log(`the sweep failed: ${errorText(err)}`);
    const trouble = `${new Date().toISOString().slice(0, 10)} ${errorText(err)}`;
    if (ledger.setting(key) !== trouble) {
      await chat.sendMessage(telegramOwnerId!, `The ${kind} sweep failed: ${errorText(err)}`);
      ledger.setSetting(key, trouble);
    }
    throw err;
  }
}

async function brief(config: Config, ledger: Ledger, args: string[]): Promise<number> {
  const now = () => new Date();
  const defs = ledger.briefings();
  const [action, name, flag] = args;
  if (action === "list") {
    for (const def of defs) {
      const days = def.date ?? def.days.map((day) => WEEKDAYS[day]).join(",");
      console.log(`${def.name}  ${def.enabled ? "on" : "off"}  ${days} ${def.time} ET  last sent ${ledger.lastBriefingSent(def.name) ?? "never"}  ${def.title}`);
    }
    return 0;
  }
  const { telegramToken, telegramOwnerId } = config;
  const chat = telegramToken && telegramOwnerId ? new TelegramClient(config.telegramUrl, telegramToken) : undefined;
  const read = { fetch, transport: publicFetch, resolve: resolveAll, page: browserFetch(config.browserSocket) };
  const deps = (send: boolean): BriefDeps => ({
    ledger,
    chat: send ? chat : undefined,
    ownerId: telegramOwnerId,
    read,
    writer: briefingWriter(config, ledger, (spec) => makeModel(config, ledger, spec)),
    google: googleAuth(config),
    // A preview sends nothing, so it spends no search either.
    ...(send ? { web: briefingWeb(config, ledger, (spec) => makeModel(config, ledger, spec)) } : {}),
    now,
    ...(telegramOwnerId !== undefined ? { scope: briefingScope(config, ledger, telegramOwnerId) } : {}),
  });
  const needChat = () => {
    if (!chat) throw new SetupFault("TUBER_TELEGRAM_TOKEN and TUBER_TELEGRAM_OWNER_ID must both be set");
  };
  if (action === "due") {
    const work = plan(ledger, now());
    // A poll with nothing due leaves no record and no trace.
    if (work.due.length === 0 && work.missed.length === 0) return 0;
    if (name !== "--notify") {
      for (const { def, day } of work.due) console.log(`due: ${def.name} for ${day}`);
      for (const { def, day } of work.missed) console.log(`missed: ${def.name} for ${day}`);
      return 0;
    }
    await recordRun(config.statusDir, "briefings", async (tally) => {
      needChat();
      return runDue(deps(true), work, tally);
    });
    return 0;
  }
  const def = defs.find((entry) => entry.name === name?.toLowerCase());
  if (!def) throw new Error(`no routine named ${name}; the routines are ${defs.map((entry) => entry.name).join(", ")}`);
  if (flag === "--print") {
    console.log((await compose(deps(false), def)).html);
    return 0;
  }
  await recordRun(config.statusDir, "briefings", async (tally) => {
    needChat();
    return runNow(deps(true), def, tally);
  });
  console.log(`Sent the ${def.title} briefing.`);
  return 0;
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
      if (!spec) throw new Error(`not a company/model setting: ${argument}`);
      if (spec.auto && config.trial) throw new Error("Auto Router is not used in a paid trial");
      const { passed, results, usage } = spec.auto
        ? await runPoolChecks(config, ledger, spec, (member) => runChecks(config, makeModel(config, ledger, member), member, ledger), true)
        : await runChecks(config, makeModel(config, ledger, spec), spec, ledger);
      for (const result of results) console.log(`${result.passed ? "pass" : "FAIL"}  ${result.message}  ->  ${result.detail}`);
      console.log(`${spec.id}: ${passed ? "passed" : "failed"} (${usage.input} tokens in, ${usage.output} out)`);
      return passed ? 0 : 1;
    }

    if (command === "search-check") return (await searchSmoke(config, ledger, console.log)) ? 0 : 1;

    if (command === "brief") return await brief(config, ledger, rest);

    const auth = googleAuth(config);
    const mailbox = auth ? new GmailClient(auth) : undefined;
    if (command === "status") {
      const client = new ReadingLiteClient(config.readingLiteUrl, config.readingLiteToken ?? "");
      console.log(await statusReport(config, ledger, client, Date.now(), mailbox, auth ? () => auth.grantedScopes() : undefined));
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
      const run = async (tally: Tally) => {
        const deps = beforeSweep(() => {
          if (!mailbox) throw new SetupFault(NO_GMAIL);
          return { mailbox, client: readingLite(config), ledger, baseUrl, judge: judgeFor(config, ledger) };
        });
        return sweep(deps, tally);
      };
      if (rest[1] === "--notify") return await sweepAndTell(config, ledger, "newsletter", "newsletters", run);
      console.log((await recordRun(config.statusDir, "newsletters", run)).lines.join("\n") || "Nothing changed.");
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
    if (command === "sweep" && rest[0] === "failed") {
      if (rest[1] === "--list") {
        for (const line of await listFailed({ client: readingLite(config), ledger })) console.log(line);
        return 0;
      }
      const run = async (tally: Tally) => {
        const deps = beforeSweep(() => {
          const { client, importer } = importerFor();
          return { client, repairer: repairer(config, client, importer, ledger), ledger, baseUrl: config.readingLiteUrl };
        });
        return sweepFailed(deps, tally);
      };
      try {
        // Held outside the record, so a second start leaves the first run's record alone.
        return await exclusive(config.stateDir, async () => {
          if (rest[1] === "--notify") return await sweepAndTell(config, ledger, "repair", "repairs", run);
          console.log((await recordRun(config.statusDir, "repairs", run)).lines.join("\n") || "Nothing changed.");
          return 0;
        });
      } catch (err) {
        if (!(err instanceof AlreadyRunning)) throw err;
        console.log(err.message);
        return 0;
      }
    }
    if (command === "sweep") {
      const run = async (tally: Tally) => {
        const deps = beforeSweep(() => {
          if (!auth) throw new SetupFault("Google is not set up: run the setup script to sign in to Google");
          return { google: auth, importer: importerFor().importer, ledger, playlistTitle: config.youtubePlaylist };
        });
        return sweepVideos(deps, tally);
      };
      if (rest[1] === "--notify") return await sweepAndTell(config, ledger, "video", "videos", run);
      console.log((await recordRun(config.statusDir, "videos", run)).lines.join("\n") || "Nothing changed.");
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
    const chat = traceChat(new TelegramClient(config.telegramUrl, config.telegramToken));
    // Only when the owner has turned the route on, with the launcher and the
    // offline check installed beside it; see setupBuild.
    const { build, stop: stopExpiry } = setupBuild(config, ledger, chat);
    const bot = new Bot({
      shadow: shadowFromEnv(env),
      ...(build ? { build } : {}),
      ...(runtime ? { ready: () => writeFileSync(join(runtime, "ready"), COMMIT) } : {}),
      config,
      chat,
      client,
      importer,
      mailbox,
      skills: loadSkills(socketTransform(config.skillSocket)),
      gate: new DeleteGate(client, ledger, config.readingLiteUrl),
      ledger,
      ownerId: config.telegramOwnerId,
      kernelDir: config.stateDir,
      // pi durable ends its harness on a storage error; the service ends with it and systemd starts it again.
      fatal: (err) => {
        log(`the kernel's storage failed: ${errorText(err)}`);
        process.exit(1);
      },
    });
    // Before anything is read or built: a second bot on this state folder stops here, without touching session.sqlite.
    await bot.openKernel();
    const stop = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
    log("tuber is listening");
    const building = build?.drain(stop.signal).catch((err) => log(`build route stopped: ${errorText(err)}`));
    await bot.listen(stop.signal);
    await building;
    stopExpiry();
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
