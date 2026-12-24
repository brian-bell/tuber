import { setTimeout as delay } from "node:timers/promises";
import type { BuildService } from "./build/service.js";
import { QuestionHold } from "./briefings/admission.js";
import { BriefingChat, NOT_TYPED } from "./briefings/chat.js";
import { briefingScope, briefingWeb, briefingWriter } from "./briefings/model.js";
import { assertPublic, resolveAll, type ProbeDeps } from "./briefings/probe.js";
import { ChangeGate } from "./briefings/gate.js";
import { parseCommand, type Command } from "./command.js";
import { BUILD_LIMITS } from "./build/limits.js";
import type { Config } from "./config.js";
import { expiryWarning } from "./expiry.js";
import type { DeleteGate } from "./gate.js";
import type { Mailbox } from "./gmail.js";
import { formatImport, type Importer } from "./importer.js";
import type { JevShadow, Route } from "./intent/shadow.js";
import type { BriefingSnapshot, Ledger, WebService } from "./ledger.js";
import { errorText, log } from "./log.js";
import { extractUrls } from "./links.js";
import { currentTrace, receipt, Trace, traceChat, withTrace, type Admission, type Unsent } from "./receipt.js";
import { chatTurn, livingTurn } from "./chat/answer.js";
import { factsReply, savedFacts } from "./chat/facts.js";
import { type Chosen, CARRY_BYTES as LIMIT, carriedTurns, earlierText, pickOffered, render, select, targetText, terms } from "./chat/context.js";
import { LIVING_LIMITS, LivingChat, type Guard, type Turn } from "./chat/living.js";
import { DigestTurns } from "./chat/digest-turns.js";
import { chatScope, reconcileChat } from "./chat/scope.js";
import { asksForLookup, asksForReplacement, BRIEFING_WORD, BROWSE_CAPABILITY, isOperational, last30Topic, mayAct } from "./chat/route.js";
import { existsSync } from "node:fs";
import { Kernel, type LookupHost, type Ref } from "./kernel/kernel.js";
import { ANSWER_WINDOW_MS, newRef, questionScope, type QuestionKind, type QuestionLink } from "./questions.js";
import { GoogleAuth, googleAuth } from "./google.js";
import { engineClient, type RunEngine } from "./last30/engine.js";
import { LAST30_LIMITS } from "./last30/limits.js";
import { modelAsk } from "./last30/model.js";
import { lastThirtyDays } from "./last30/run.js";
import { publicTopic } from "./research/query.js";
import type { GoogleCalls } from "./videos.js";
import { runTurn, type AgentDeps } from "./model/agent.js";
import { join } from "node:path";
import { Runs } from "./model/runs.js";
import { checkResult, runChecks, runPoolChecks } from "./model/checks.js";
import { makeModel } from "./model/make.js";
import { hasKey, parseSpec, type Model, type ModelSpec } from "./model/providers.js";
import { SkillError } from "./skills/runtime.js";
import { listSkills, runNamed, type Library } from "./skills/registry.js";
import { editSenders, judgeWith } from "./newsletters.js";
import { browserFetch, type Fetch } from "./repair/browser.js";
import { unknownPicker } from "./repair/model-pick.js";
import { Repairer } from "./repair/repairer.js";
import type { ReadingLite } from "./readinglite.js";
import { activeModel, modelLine, gatewayLine, statusReport, usableModel } from "./status.js";
import { recordRun, SetupFault } from "./record.js";
import { sweep } from "./sweep.js";
import { AlreadyRunning, exclusive, sweepFailed } from "./repairs.js";
import type { Chat, TelegramMessage, TelegramUpdate } from "./telegram.js";
import { braveSearch, type Search } from "./research/brave.js";
import { RESEARCH_LIMITS } from "./research/limits.js";
import { modelReader } from "./research/reader.js";
import { research, siteOf, type BrowseRequest, type Ended, type Progress } from "./research/run.js";
import { choose } from "./research/chooser.js";
import { chosenQuery, isFollowUp, notSearched, privateLinkReason, privateMessageReason, publicQuery } from "./research/query.js";

const HELP = `Send a link to import it.
delete <reading link>: delete a reading, after you confirm
repair <reading link>: fetch a failed reading's text again and stage it
repair <inbox link>: read a staged X post or YouTube video again and replace its text
status: how I am doing
sweep: take the newsletters out of your Gmail inbox now
sweep failed: repair the failed readings in reading-lite now, up to 10 at a time, newest first
skip: whose mail stays in your inbox; skip add <sender>, skip remove <sender>
keep: whose mail is always imported; keep add <sender>, keep remove <sender>
model: which model reads your messages; model <company/model> changes it; model auto, or model <company>/auto, lets Cloudflare's Auto Router pick among the models that passed their check
/last30days <topic>: what happened with a topic in the last 30 days, from Reddit, Hacker News, GitHub, Polymarket, news and YouTube, with a link for each point; or ask in words, like "what happened with Home Assistant in the last 30 days?"
/skill list: the skills installed; /skill run <name> <text> runs one and shows a preview
/build <what you want>: ask Claude Code to write a new skill, checked offline and kept as a local patch; /build status <id>, /build cancel <id>, /build diff <id>; where publishing is on, /build publish <id> <start of its digest> opens one draft pull request
/routine (or /brief): the routines, when they go out, and how to change them; or just say it, like "move Rust to 8am"
/new: start a fresh conversation; I forget what we said and drop any question waiting for a yes
Anything else is a conversation with the model; reply to a routine's message to ask about it. Where search is on, questions that public pages answer better can be looked up and answered with links.`;

// What the chat did with a message: what to send, and how to remember it once it is sent.
interface Answer {
  route?: Route;
  text: string;
  remember?: (replyMessage: number) => void | Promise<void>;
  // Run once the text is sent, for work that must not answer before its own acknowledgement.
  after?: (replyMessage: number) => void;
}

const CONFIRMATION = /^(yes|no)[.!]*$/i;

export interface BotDeps {
  shadow?: JevShadow;
  config: Config;
  chat: Chat;
  client: ReadingLite;
  importer: Importer;
  gate: DeleteGate;
  // Opens a web page for a repair; the browser service unless given.
  fetchPage?: Fetch;
  ledger: Ledger;
  ownerId: number;
  modelFor?: (spec: ModelSpec) => Model;
  // The owner's Gmail, when they have signed in to Google.
  mailbox?: Mailbox | undefined;
  // The skills installed with this version; none when absent.
  skills?: Library;
  // The build route; absent when it is off.
  build?: BuildService;
  // How the briefings reach the web: this machine's fetch and the browser service,
  // unless given. The probe's name lookup is given only by tests.
  web?: { fetch?: typeof fetch; page?: Fetch; resolve?: ProbeDeps["resolve"]; search?: Search; researchPage?: Fetch };
  // The 30-day answers' own stand-ins: the engine's client, whether it is installed, the news feeds' fetch and the Google calls.
  last30?: { engine?: RunEngine; installed?: () => boolean; fetch?: typeof fetch; google?: GoogleCalls; totalMs?: number };
  // How long a lookup may run before it is stopped; the configured limit unless a test sets it.
  deadlineMs?: number;
  // How long one page of a lookup may take; 8 seconds unless a test sets it.
  pageMs?: number;
  // Called once, when the bot first reads from the chat.
  ready?: () => void;
  now?: () => number;
  // The state folder whose session.sqlite is the kernel's; with it, every owner update is saved before the cursor passes it and, after a restart, is answered at least once: a reply Telegram did not accept is sent again.
  kernelDir?: string;
  // Called when the kernel's storage fails, which cannot be used again; the service ends so systemd starts it afresh.
  fatal?: (err: Error) => void;
  // Tests shorten how long the kernel waits to run again an update whose reply was not accepted, and the size at which an idle file starts fresh.
  kernelOptions?: { retryMs?: number; rotateBytes?: number };
}

// How long a question in chat holds the browser and the 30-day engine against a routine, if its process dies; it is released when the answer is sent.
const WEB_HOLD_MS = 4 * 60_000;
// Past its deadline a lookup still sends its answer, which a routine must not start in the middle of.
const HOLD_MARGIN_MS = 60_000;

// What "Which one do you mean?" keeps in its ledger row. Only what the next message needs: the conversation's scope and reader stand in for the
// guard, which is rebuilt, with this process's epoch, when the answer comes.
interface Which {
  chatId: number;
  text: string;
  scope: string;
  reader: string | undefined;
  options: { id: string; label: string; url: string | undefined; words: string[] }[];
}

class NotSetUp extends SetupFault {
  constructor() {
    super("Gmail is not set up. Run the setup script again to sign in to Google.");
  }
}

// A web or 30-day lookup as it is saved in the ledger for a restart to run again: the question and the choices code made for it, and the
// conversation it began in. Never an answer, a page or a model's words.
interface LookupJob {
  kind: "web" | "last30";
  chatId: number;
  messageId: number;
  // The owner's message, for the exchange kept when the answer is sent.
  user: string;
  // A web lookup's question, or a 30-day lookup's topic.
  text: string;
  topic?: string;
  failed?: { label: string; url: string | undefined };
  browse?: BrowseRequest;
  model: string;
  scope: string;
  reader?: string;
}

interface Waiting {
  chatId: number;
  scope: string;
  text: string;
  // The first message number of each briefing offered; the briefings themselves are read from the ledger when the answer comes, so one it has pruned is not brought back.
  offered: number[];
}

const sameWords = (a: string[], b: string[]): boolean => a.length > 0 && a.length === b.length && a.every((word) => b.includes(word));

// Where the model-answered message went, as a fixed receipt; the words of the message and its answer are never in it.
function routed(route: Route, answer: Answer): Answer {
  const trace = currentTrace();
  if (trace) receipt("answer", trace.update, { route });
  return { ...answer, route };
}

export class Bot {
  // The one living conversation; see chat/living.ts.
  private readonly living: LivingChat;
  // The exchanges about a morning digest, which never enter the living conversation.
  private readonly digestTurns: DigestTurns;
  // The question back "Which briefing do you mean?" waits in a ledger row for the very next message, which takes it.
  // Its scope is the conversation it was put in, so a change of gateway in between leaves it unanswered.
  private readonly asking: string;
  // Everything but plain imports runs one at a time, so the delete question a
  // "yes" answers is always the last one the owner was shown.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly running = new Set<Promise<unknown>>();
  // Set when listening starts: work that has not begun does not begin once the service is stopping.
  private stopping: AbortSignal | undefined;
  // One paid check of a model at a time, whoever asks for it.
  private readonly qualifying = new Map<string, ReturnType<typeof runChecks>>();

  // A change to the briefings waits here for the owner's own typed yes.
  private readonly changes: ChangeGate;
  private readonly briefings: BriefingChat;
  // The one lookup running outside the queue. `leftover` marks the place a start holds for the lookups the last process left, until one runs.
  private lookup: { controller: AbortController; leftover?: true } | undefined;
  // A question about which failed source is meant, waiting for the owner's next typed message to name one.
  // The question put to a message's owner, kept for the one message that follows it.
  private readonly offered = new Map<number, Which>();
  // The kernel's side of the questions, once it is open.
  private questionLink: QuestionLink | undefined;

  private readonly deps: BotDeps;
  private kernel: Kernel | undefined;
  // The files of the tool route's runs under the state folder, when there is a kernel to restart them.
  private readonly runs: Runs | undefined;
  // What the live path already knows of an update the kernel will run: its trace, and the answer the build queue gave on arrival.
  // Updates whose run met a ledger error while a model was being asked.
  private readonly stored = new Set<number>();
  // A lookup started in this process, from its saved row to the moment its task begins: its control and the hold it already took.
  private readonly started = new Map<number, { controller: AbortController; hold: QuestionHold }>();
  private readonly arrivals = new Map<number, { trace: Trace; intake: string | undefined }>();

  constructor(given: BotDeps) {
    // Every send is receipted against the update whose handling made it.
    const deps = { ...given, chat: traceChat(given.chat) };
    this.deps = deps;
    this.runs = deps.kernelDir ? new Runs(join(deps.kernelDir, "runs")) : undefined;
    const { config, ledger, chat, ownerId, web } = deps;
    this.asking = questionScope(this.botId, ownerId);
    this.changes = new ChangeGate(ledger, () => this.now);
    this.changes.scope = this.asking;
    this.changes.beforeEffect = (label) => this.effect(label);
    this.changes.guarded = (call) => this.guarded(call);
    deps.gate.base = this.asking;
    deps.gate.beforeEffect = (label) => this.effect(label);
    deps.gate.guarded = (call) => this.guarded(call);
    this.living = new LivingChat(ledger, deps.kernelDir, config.chatMemory === "ram");
    this.digestTurns = new DigestTurns(ledger, config.chatMemory === "ram");
    this.living.sweep();
    reconcileChat(config, ledger);
    this.briefings = new BriefingChat({
      ledger,
      chat,
      ownerId,
      statusDir: config.statusDir,
      read: { fetch: web?.fetch ?? fetch, page: web?.page ?? browserFetch(config.browserSocket) },
      writer: () => briefingWriter(config, ledger, (spec) => this.model(spec)),
      web: () =>
        briefingWeb(config, ledger, (spec) => this.model(spec), {
          ...(web?.search ? { search: web.search } : {}),
          ...(web?.researchPage ? { page: web.researchPage } : {}),
          ...(web?.resolve ? { resolve: web.resolve } : {}),
          ...(this.deps.last30?.engine ? { engine: this.deps.last30.engine } : {}),
          ...(this.deps.last30?.installed ? { installed: this.deps.last30.installed } : {}),
          ...(this.deps.last30?.fetch ?? web?.fetch ? { fetch: (this.deps.last30?.fetch ?? web?.fetch)! } : {}),
          ...(this.deps.last30 && "google" in this.deps.last30 ? { google: this.deps.last30.google } : {}),
          now: () => this.now,
        }),
      fetch: web?.fetch ?? fetch,
      ...(web?.resolve ? { resolve: web.resolve } : {}),
      google: () => this.deps.last30?.google ?? googleAuth(config),
      now: () => new Date(this.now),
      // A run asked for in chat goes on beside the queue, so later messages are answered meanwhile.
      background: (job) => {
        // The update's receipt, and its saved row, end with the briefing and not with the "Running" line.
        const release = currentTrace()?.hold() ?? (() => {});
        const held = job.finally(release);
        this.running.add(held);
        void held.finally(() => this.running.delete(held));
      },
      effect: () => this.effect("a routine run"),
      result: (delivered) => { const trace = currentTrace(); if (trace && (delivered !== undefined || trace.unsent)) trace.result(delivered ?? false); },
      gate: this.changes,
      scope: (chatId) => briefingScope(config, ledger, chatId),
    });
  }

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // A call made for a chat's conversation uses that conversation's session id; any other job gets one of its own.
  // A run kept in its own file marks the whole run as a model turn instead of each request, so a restart in a tool counts too.
  private model(spec: ModelSpec, chatId?: number, perRequest = true): Model {
    const given = this.deps.modelFor?.(spec);
    const { config, ledger } = this.deps;
    const made = given ?? makeModel(config, ledger, spec, chatId === undefined ? undefined : ledger.chatSession(chatScope(config, ledger, chatId)));
    const trace = currentTrace();
    if (!trace || !perRequest) return made;
    // The model is asked now: if a restart cuts this run off before it ends, the ledger row says it was in a turn. A ledger that cannot be
    // written is a storage error, not an error of the model.
    const mark = () => {
      try {
        ledger.turnBegun(this.botId, trace.update);
      } catch (err) {
        this.stored.add(trace.update);
        this.kernel?.fail(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    };
    const base = made.model;
    // The turn ends when the provider has answered or failed, before any reply is sent: a restart while Telegram is slow is no cut-off.
    const end = () => {
      try {
        ledger.turnEnded(this.botId, trace.update);
      } catch (err) {
        this.stored.add(trace.update);
        this.kernel?.fail(err instanceof Error ? err : new Error(String(err)));
      }
    };
    const marked = base.watched({ start: mark, end });
    return { ...made, model: marked };
  }

  private agentDeps(typed: boolean): AgentDeps {
    const { client, importer, gate, config } = this.deps;
    return { client, importer, gate, baseUrl: config.readingLiteUrl, status: () => this.status(), briefings: this.briefings, typed };
  }

  private status(): Promise<string> {
    const auth = this.deps.last30?.google instanceof GoogleAuth ? this.deps.last30.google : googleAuth(this.deps.config);
    return statusReport(this.deps.config, this.deps.ledger, this.deps.client, this.now, this.deps.mailbox, auth ? () => auth.grantedScopes() : undefined);
  }

  // Resolves once the message is handled; the caller need not wait.
  handle(update: TelegramUpdate, intake?: string): Promise<void> {
    const started = currentTrace();
    const trace = started ?? this.receive(update);
    return withTrace(trace, () => {
      const done = this.handleUpdate(update, intake ?? this.admit(update));
      // The update's own handling is over; a slow answer it started holds the trace open until it has ended.
      const settled = done.finally(() => trace.settle());
      // Listening ends only once the receipt that closes the update has been written.
      this.running.add(settled);
      return settled.finally(() => this.running.delete(settled));
    });
  }

  // The first journal line of an update, written before anything is admitted or any cursor moves.
  receive(update: TelegramUpdate): Trace {
    const { route, reason } = this.route(update);
    receipt("received", update.update_id, { route, ...(reason ? { reason } : {}) });
    return new Trace(update.update_id);
  }

  // What the update will be, in fixed words, from its shape alone: nothing is read for its meaning and nothing is changed.
  private route(update: TelegramUpdate): { route: string; reason?: string } {
    const message = update.message;
    if (!message) return { route: "unhandled", reason: "no_message" };
    if (message.chat.type !== "private") return { route: "ignored", reason: "not_private" };
    if (message.from?.id !== this.deps.ownerId) return { route: "ignored", reason: "not_owner" };
    const command = this.typedCommand(message);
    if (command.kind === "build") {
      const route = `build_${command.action}`;
      if (!this.deps.build) return { route, reason: "build_off" };
      if (command.action === "forwarded") return { route, reason: "forwarded" };
      if (command.action === "long") return { route, reason: "too_long" };
      if (command.action === "usage") return { route, reason: "malformed" };
      return { route };
    }
    if (command.kind === "skill") return command.action === "forwarded" ? { route: "skill", reason: "forwarded" } : { route: "skill" };
    if (command.kind === "brief") return command.brief.action === "forwarded" ? { route: "brief", reason: "forwarded" } : { route: "brief" };
    if (command.kind === "last30") return command.typed === false ? { route: "last30", reason: "forwarded" } : { route: "last30" };
    if ((command.kind === "free" || command.kind === "delete") && command.typed === false) return { route: command.kind, reason: "forwarded" };
    return { route: command.kind };
  }

  private handleUpdate(update: TelegramUpdate, intake: string | undefined): Promise<void> {
    const message = update.message;
    if (!message) return Promise.resolve();
    // A stranger, or any group, gets no answer at all.
    if (message.chat.type !== "private" || message.from?.id !== this.deps.ownerId) {
      log(`ignored a message from ${message.from?.id ?? "nobody"} in a ${message.chat.type} chat`);
      return Promise.resolve();
    }
    const command = this.typedCommand(message);
    let done: Promise<void>;
    if (command.kind === "import" || command.kind === "repair" || command.kind === "sweep-failed") {
      // These close an open delete question like any other message, in their
      // turn: a "yes" sent before one is answered first. The fetching does not wait.
      const closed = this.queue.then(() => {
        // A failed write is already fatal, and must not also reject the queue.
        try {
          this.deps.gate.drop();
          this.changes.drop();
          // A source or briefing choice typed before this link ran its turn first and took the question; one typed after it finds none.
          this.dropAsk("which");
          this.dropAsk("briefing");
        } catch { /* ended by guarded */ }
      });
      this.queue = closed;
      // The update stays saved until its close has finished too, so a crash before it replays this message and closes the question then.
      done = Promise.all([this.respond(message, command, intake, false, closed), closed]).then(() => undefined);
    } else {
      done = this.queue.then(() => this.respond(message, command, intake));
      this.queue = done;
    }
    this.running.add(done);
    return done.finally(() => this.running.delete(done));
  }

  private get botId(): string {
    return this.deps.config.telegramToken?.split(":")[0] ?? "";
  }

  // Opened before anything is read from Telegram, and before the build route runs a job: a second bot on the same state
  // folder fails here, before it touches session.sqlite.
  async openKernel(): Promise<void> {
    const { kernelDir, ledger } = this.deps;
    if (!kernelDir || this.kernel) return;
    // Only this bot opens run files: it holds the state folder's lock below before any is opened.
    const fatal = this.deps.fatal ?? ((err: Error) => log(`the kernel's storage failed: ${errorText(err)}`));
    this.kernel = await Kernel.open(
      kernelDir,
      {
        pending: (ref) => this.savedUpdate(ref) !== undefined,
        begin: (ref) => this.startRun(ref),
        run: (ref) => this.runUpdate(ref),
        giveUp: (ref) => this.giveUp(ref),
        uncertain: (ref) => this.uncertain(ref),
        done: (ref) => {
          // The questions this update answered or closed are over with it, in the same write; a replay before this point finds its own claim again.
          ledger.finishUpdate(this.botId, ref.id);
          this.runs?.remove(ref.key);
        },
        expired: (kind, ref) => {
          try {
            ledger.scrubQuestion(kind, ref);
          } catch (err) {
            this.kernel?.fail(err instanceof Error ? err : new Error(String(err)));
          }
        },
        lookups: this.lookupHost(),
      },
      { ...this.deps.kernelOptions, now: () => this.now, onFailure: fatal, onSummary: (summary) => ledger.setSetting("kernel_summary", JSON.stringify(summary)) },
    );
    // A run file whose message no pending update owns holds words nothing will ever answer from.
    this.runs?.sweep((key) => ledger.pendingUpdate(key.split(":")[1]!, Number(key.split(":")[2])) !== undefined);
    const kernel = this.kernel;
    this.questionLink = {
      open: (kind, ref, until) => kernel.question(kind, ref, until),
      settle: (ref, decision) => kernel.settle(ref, decision).catch((err) => log(`a question's task could not be ended: ${errorText(err)}`)),
    };
    this.deps.gate.attach(this.questionLink);
    this.changes.attach(this.questionLink);
  }

  // A ledger call whose failure is a storage error: the process ends and the update that met it stays saved, never answered as if it were a reply.
  private guarded<T>(call: () => T): T {
    try {
      return call();
    } catch (err) {
      const trace = currentTrace();
      if (trace) this.stored.add(trace.update);
      this.kernel?.fail(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  // A question whose ten minutes ended while the bot was down loses its words before anything is read; one saved without its task (a stop between
  // the two writes) is given one that ends at the same deadline.
  private async resumeQuestions(): Promise<void> {
    const { ledger } = this.deps;
    if (!this.kernel || !this.questionLink) return;
    const live = await this.kernel.liveQuestions();
    for (const row of ledger.questions()) {
      if (row.expires <= this.now) this.guarded(() => ledger.scrubQuestion(row.kind, row.ref));
      else if (!live.has(row.ref)) await this.questionLink.open(row.kind as QuestionKind, row.ref, row.expires);
    }
  }

  // A question of the bot's own (a source choice, a briefing choice) is a row and a task, like the others.
  private askOwn(kind: "which" | "briefing", details: object): void {
    const asked = this.guarded(() => this.deps.ledger.askQuestion({ kind, scope: this.asking, ref: newRef(kind), details: JSON.stringify(details), expires: this.now + ANSWER_WINDOW_MS, askedBy: currentTrace()?.update }));
    if (!asked.kept) void this.questionLink?.open(kind, asked.ref, asked.expires).catch((err) => this.kernel?.fail(err instanceof Error ? err : new Error(String(err))));
  }

  private dropAsk(kind: "which" | "briefing"): void {
    const ref = this.guarded(() => this.deps.ledger.dropQuestion(kind, this.asking));
    if (ref) void this.questionLink?.settle(ref, "other");
  }

  // The owner's own question, taken by this message when it is the next one after the prompt Telegram accepted and within its ten minutes.
  private takeOwn<T>(kind: "which" | "briefing", message: TelegramMessage, claimant: number): T | undefined {
    const { ledger } = this.deps;
    const held = this.guarded(() => ledger.claimQuestion(kind, this.asking, claimant));
    if (!held) return undefined;
    void this.questionLink?.settle(held.ref, "other");
    this.guarded(() => ledger.scrubClaimed(kind, this.asking, claimant));
    if (this.now >= held.expires || held.details === "{}" || held.message === undefined || message.message_id <= held.message) return undefined;
    return JSON.parse(held.details) as T;
  }

  // The saved update of a task, when it is this bot's and the owner's own private message. A row of this bot that can no longer be read or is
  // not the owner's has nothing to answer: it is dropped, so no replay reaches a chat the owner never wrote from.
  private savedUpdate(ref: Ref): TelegramUpdate | undefined {
    const { ledger } = this.deps;
    const match = /^telegram:([^:]*):(\d+)$/.exec(ref.key);
    const bot = match?.[1] ?? "";
    const body = ledger.pendingUpdate(bot, ref.id);
    if (body === undefined) return undefined;
    let update: TelegramUpdate | undefined;
    try {
      update = JSON.parse(body) as TelegramUpdate;
    } catch {
      update = undefined;
    }
    // A row of another bot token is left as it is, for that bot if it returns, and is not answered from here.
    if (bot !== this.botId) return undefined;
    if (!update || !this.kernelWorthy(update)) {
      ledger.finishUpdate(bot, ref.id);
      return undefined;
    }
    return update;
  }

  // What a run does: a command that cannot safely run twice and had reached its effect when a restart cut it off is not run again, because it
  // may already have sent or spent what it does; the owner is told the result is unknown. Otherwise two cut-off model turns end an update,
  // and everything else runs again.
  private startRun(ref: Ref): "run" | "give-up" | "uncertain" {
    const { ledger } = this.deps;
    const cuts = ledger.beginRun(this.botId, ref.id);
    // Its command already ran to its end: only its reply is sent again.
    if (ledger.unsentOf(this.botId, ref.id) !== undefined) return "run";
    const update = this.savedUpdate(ref);
    if (update && ledger.effectMarked(this.botId, ref.id) !== undefined) return "uncertain";
    return cuts >= 2 ? "give-up" : "run";
  }

  // Records that the update being handled has reached an effect that cannot safely run twice. A ledger that cannot be written is a storage
  // error: the command does not run, and the row stays for the next start whatever the owner is told.
  private effect(label: string): void {
    const trace = currentTrace();
    if (!trace) return;
    try {
      this.deps.ledger.markEffect(this.botId, trace.update, label);
    } catch (err) {
      this.stored.add(trace.update);
      this.kernel?.fail(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  // Commands whose effect is not undone by running them again. A 30-day or web lookup is not listed: it is a kernel task of its own,
  // which a restart runs once more.
  private unrepeatableCommand(command: Command): string | undefined {
    if (command.kind === "sweep") return "the newsletter sweep";
    if (command.kind === "sweep-failed") return "the sweep of failed readings";
    return undefined;
  }

  // Not async: the update must be in the queue's order before the kernel starts the next one.
  private runUpdate(ref: Ref): Promise<boolean> {
    const { ledger } = this.deps;
    const update = this.savedUpdate(ref);
    if (!update) return Promise.resolve(true);
    const kept = ledger.unsentOf(this.botId, ref.id);
    if (kept !== undefined) return this.deliver(ref, JSON.parse(kept) as Unsent[]);
    const arrival = this.arrivals.get(ref.id);
    this.arrivals.delete(ref.id);
    // An update the last process left has not yet been seen by this one.
    const trace = arrival?.trace ?? this.receive(update);
    // A routine's briefing runs on after its "Running" line: its row stays until the briefing has ended, so a restart in between finds the
    // effect marked and says the result is unknown. Waiting here holds this update's task, not the queue behind it.
    return withTrace(trace, () => this.handle(update, arrival ? arrival.intake : this.admit(update))).then(
      () => (ledger.effectMarked(this.botId, ref.id) !== undefined ? trace.finished : undefined),
    ).then(
      () => this.ended(ref, trace),
      (err) => {
        ledger.turnEnded(this.botId, ref.id);
        throw err;
      },
    );
  }

  // The run is over: if Telegram accepted none of its replies, they are kept to be sent again, and the command is not run again.
  private ended(ref: Ref, trace: Trace): boolean {
    const { ledger } = this.deps;
    // A run that met a storage error ends the process, and whatever the owner was told of it is not an answer: the row stays for the next start.
    if (this.stored.delete(ref.id)) return false;
    ledger.turnEnded(this.botId, ref.id);
    // Sent again as they were: a result. Never as they were: a question (a yes would answer whichever is open by then) or an acknowledgement of
    // work that went on after it, which a restart may have stopped.
    // Both lines are sent as a reply to the owner's own message, since they may arrive after newer ones and must say which to ask again.
    const original = this.savedUpdate(ref)?.message?.message_id;
    const aside = (chatId: number, text: string): Unsent => ({ chatId, text, options: { plain: true, ...(original !== undefined ? { replyTo: original } : {}) } });
    const neutral = (reply: Unsent): Unsent => aside(reply.chatId, ASK_AGAIN);
    // A routine's result is told apart from its "Running" line: its briefing is never sent again as it was (it would skip the routine's own record
    // of what it sent), so a lost result is replaced by a line that says so.
    const chatId = this.savedUpdate(ref)?.message?.chat.id;
    const lost =
      trace.resultDelivered !== undefined
        ? trace.resultDelivered || chatId === undefined ? [] : [aside(chatId, RESULT_LOST)]
        : trace.unsent ? trace.replies.map((reply) => (trace.questioned || trace.continued ? neutral(reply) : reply)) : [];
    if (lost.length > 0) ledger.keepUnsent(this.botId, ref.id, JSON.stringify(lost));
    // The replies are sent or kept in the ledger: the run's file has nothing left to answer.
    this.runs?.remove(ref.key);
    return lost.length === 0;
  }

  private async deliver(ref: Ref, replies: Unsent[]): Promise<boolean> {
    const trace = new Trace(ref.id);
    receipt("resend", ref.id, { result: "replies_kept" });
    await withTrace(trace, async () => {
      for (const reply of replies) await this.deps.chat.sendMessage(reply.chatId, reply.text, reply.options).catch((err) => log(errorText(err)));
    });
    trace.settle();
    return !trace.unsent;
  }

  private giveUp(ref: Ref): Promise<boolean> {
    return this.notice(ref, "gave_up", () => "A restart cut off my answer to your last message twice, so I did not answer it again. Send it again if you still want an answer.");
  }

  private uncertain(ref: Ref): Promise<boolean> {
    return this.notice(ref, "uncertain", () => `A restart interrupted ${this.deps.ledger.effectMarked(this.botId, ref.id) ?? "your last command"}, so I did not run it again and cannot tell whether it finished. Check what it did, then send the command again if you need it.`);
  }

  // The one line, with a receipt of its send and its end like any other answer.
  private async notice(ref: Ref, result: string, line: (update: TelegramUpdate) => string): Promise<boolean> {
    const update = this.savedUpdate(ref);
    const chatId = update?.message?.chat.id;
    if (!update || chatId === undefined) return true;
    const trace = new Trace(ref.id);
    receipt("cut_off", ref.id, { result });
    await withTrace(trace, () => this.deps.chat.sendMessage(chatId, line(update)).catch((err) => log(errorText(err))));
    trace.settle();
    return !trace.unsent;
  }

  idle(): Promise<unknown> {
    return Promise.allSettled([...this.running]);
  }

  // `ordered` is false for a link or a repair, which does not wait its turn: only a message in the queue's order may end or answer a pending question.
  private async respond(message: TelegramMessage, command: Command, intake: string | undefined, ordered = true, closed?: Promise<void>): Promise<void> {
    const chatId = message.chat.id;
    // The update's number claims each question, so its own replay finds it again and no other update can answer it.
    const claimant = currentTrace()?.update ?? message.message_id;
    // A question this update asked was already shown and noted, so its reply is not made again (a new one could name another action than the one a yes will do), and nothing else is claimed or answered for it.
    if (this.guarded(() => this.deps.ledger.askedAndShown(this.botId, currentTrace()?.update))) return;
    // Any message, of whatever kind, takes the waiting question: only the very next one can answer it.
    const waiting = ordered ? this.takeOwn<Waiting>("briefing", message, claimant) : undefined;
    // The same holds for "Which one do you mean?": a command or a confirmation that comes first also ends it.
    if (ordered) {
      const which = this.takeOwn<Which>("which", message, claimant);
      if (which) this.offered.set(message.message_id, which);
    }
    try {
      if (command.kind !== "import" && command.kind !== "repair" && command.kind !== "sweep-failed") {
        // Only the owner's own typing says yes to a deletion or a change: a
        // forwarded or inline-bot message carries their id but not their words.
        const typed = isTyped(message);
        const answered = await this.deps.gate.answer(textOf(message), message.message_id, typed, claimant);
        const decided = answered === null ? await this.changes.answer(textOf(message), message.message_id, typed, claimant) : (this.changes.drop(), null);
        if (answered !== null || decided !== null) return void (await this.deps.chat.sendMessage(chatId, (answered ?? decided)!));
      }
      this.deps.chat.sendTyping(chatId).catch(() => {});
      // The command is past the queue and every gate: from here its effect may happen, and a restart that finds this mark does not run it again.
      const effect = this.unrepeatableCommand(command);
      // The questions this message closes are closed, durably and in message order, before the sweep is marked as started; a fetch does not wait.
      if (effect) {
        await closed;
        this.effect(effect);
      }
      await this.run(chatId, command, intake, message, waiting);
    } catch (err) {
      log(`message failed: ${errorText(err)}`);
      // A storage error has ended the process and kept the update: the owner is not told it failed, and it is answered after the restart.
      if (this.stored.has(currentTrace()?.update ?? -1)) return;
      await this.deps.chat.sendMessage(chatId, `That failed: ${errorText(err)}`).catch((sendErr) => log(errorText(sendErr)));
    } finally {
      this.offered.delete(message.message_id);
      // Without the kernel no task's end releases the claim.
      if (!this.kernel) this.deps.ledger.releaseQuestions(this.botId, claimant);
    }
  }

  private async run(chatId: number, command: Command, intake: string | undefined, message: TelegramMessage, waiting: Waiting | undefined): Promise<void> {
    const messageId = message.message_id;
    const send = (text: string) => this.deps.chat.sendMessage(chatId, text);
    switch (command.kind) {
      case "help":
        await send(HELP);
        return;
      case "status":
        await send(await this.status());
        return;
      case "new":
        // Any message has already closed a waiting question before it gets here.
        await this.living.clear();
        this.digestTurns.clear();
        this.stopLookup();
        this.deps.ledger.renewChatSession();
        this.runs?.removeAll();
        await send("Started a new conversation. I no longer carry what we said before; the briefings I sent stay available to reply to.");
        return;
      case "sweep":
        await send(await this.sweepNow());
        return;
      case "sweep-failed":
        await send(await this.repairsNow());
        return;
      case "senders":
        await send(editSenders(this.deps.ledger, command.list, command.action, command.name));
        return;
      case "model":
        await send(await this.chooseModel(command.spec));
        return;
      case "skill":
        await this.deps.chat.sendMessage(chatId, await this.skill(command), { plain: true });
        return;
      case "build":
        if (command.action === "diff") {
          await this.preview(chatId, command.id);
        } else {
          if (command.action === "publish") await this.publish(chatId, command, messageId);
          else await this.deps.chat.sendMessage(chatId, this.build(command, intake), { plain: true });
        }
        return;
      case "last30": {
        const answer = this.planLast30(message, command.text, command.typed !== false);
        if (answer.after) currentTrace()?.continuing();
        const sent = await send(answer.text);
        answer.after?.(sent);
        return;
      }
      case "brief": {
        // The question a /routine remove puts is answered by the next message.
        const sent = await send(await this.briefings.command(command.brief));
        this.changes.asked(sent);
        return;
      }
      case "delete": {
        this.changes.drop();
        const question = await this.deps.gate.ask(command.id, command.typed !== false);
        this.deps.gate.asked(await send(question));
        return;
      }
      case "repair": {
        await send((await this.repairer().repair(command.id)).reply);
        return;
      }
      case "import": {
        // Imports run beside the queue, so what is kept is held to the conversation they began in.
        const guard = this.begin(chatId);
        const facts: string[] = [];
        let last = 0;
        for (const url of command.urls) {
          try {
            const result = await this.deps.importer.import(url);
            facts.push(...savedFacts(result));
            last = await send(formatImport(result));
          } catch (err) {
            last = await send(`Could not import ${url}: ${errorText(err)}`);
          }
        }
        if (guard && isTyped(message) && facts.length > 0) await this.rememberFacts(message, textOf(message), facts, last, guard);
        return;
      }
      case "free": {
        const choice = this.offered.has(message.message_id);
        const answer = await this.think(message, command.text, command.typed !== false, waiting);
        if (answer.after) currentTrace()?.continuing();
        const sent = await send(answer.text);
        // A tool in this reply may have asked the delete question or a briefing one.
        this.deps.gate.asked(sent);
        this.changes.asked(sent);
        for (const kind of ["which", "briefing"] as const) this.guarded(() => this.deps.ledger.setQuestionMessage(kind, this.asking, sent));
        // The reply is out: a failure to keep it is not a failure to answer.
        try {
          await answer.remember?.(sent);
          answer.after?.(sent);
        } catch (err) {
          log(`could not keep the exchange in the conversation: ${errorText(err)}`);
        }
        const { shadow, config } = this.deps;
        const trace = currentTrace();
        if (shadow && trace && !config.trial && !waiting && !choice && answer.route && isTyped(message) &&
            !message.from?.is_bot && message.text?.trim() === command.text && !message.entities?.some(e => e.type === "text_link")) {
          try {
            shadow.observe(trace.update, command.text, !!message.reply_to_message, answer.route,
              mayAct(command.text, this.briefings.defs().map(def => def.name)));
          } catch { /* An optional observation can never change the reply. */ }
        }
        return;
      }
    }
  }

  // A skill, a build or a deletion starts only from a command the owner types: a
  // forwarded or inline-bot message can carry the owner's id but someone else's words.
  private typedCommand(message: TelegramMessage): Command {
    let command = parseCommand(textOf(message));
    const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
    const typed = !forwarded && message.via_bot === undefined;
    // A forwarded message never runs a skill, as before; an inline-bot one only
    // may not run one, since listing changes nothing.
    if (command.kind === "skill" && (forwarded || (!typed && command.action === "run"))) command = { kind: "skill", action: "forwarded" };
    if (!typed && command.kind === "build" && (command.action === "start" || command.action === "cancel" || command.action === "publish")) command = { kind: "build", action: "forwarded" };
    if (!typed && command.kind === "brief" && !["list", "show", "log", "usage"].includes(command.brief.action)) command = { kind: "brief", brief: { action: "forwarded" } };
    if (!typed && command.kind === "sweep-failed") command = { kind: "free", text: textOf(message), typed: false };
    if (!typed && command.kind === "delete") command = { kind: "delete", id: command.id, typed: false };
    // A change of model can widen who reads the conversation so far, so only the owner's own typed words make one.
    if (!typed && command.kind === "model" && command.spec) command = { kind: "free", text: textOf(message), typed: false };
    if (!typed && command.kind === "new") command = { kind: "free", text: textOf(message), typed: false };
    if (!typed && command.kind === "last30") command = { kind: "last30", text: command.text, typed: false };
    if (!typed && command.kind === "free") command = { kind: "free", text: command.text, typed: false };
    return command;
  }

  // Every change a build command makes to the queue, done in Telegram order and
  // before the cursor moves past its update: a crash after it replays the update
  // onto the same job, and a crash before it replays the update onto a new one.
  // Its answer is what the owner is told; nothing else is done here.
  admit(update: TelegramUpdate): string | undefined {
    const message = update.message;
    const service = this.deps.build;
    if (!message || !service || message.chat.type !== "private" || message.from?.id !== this.deps.ownerId) return undefined;
    const command = this.typedCommand(message);
    if (command.kind !== "build") return undefined;
    const seen = (reason: Admission) => receipt("admission", update.update_id, { reason });
    if (command.action === "cancel") return service.cancel(command.id, this.deps.ownerId, seen);
    if (command.action !== "start") return undefined;
    return service.submit({
      source: `telegram:${this.deps.config.telegramToken?.split(":")[0] ?? ""}:${update.update_id}`,
      ownerId: this.deps.ownerId,
      chatId: message.chat.id,
      ask: command.ask,
    }, seen);
  }

  // The owner reads the whole patch, and only once its last message was sent is it recorded as shown.
  private async preview(chatId: number, id: string): Promise<void> {
    const service = this.deps.build;
    if (!service) return void (await this.deps.chat.sendMessage(chatId, "Building is off on this install.", { plain: true }));
    const shown = service.diff(id, this.deps.ownerId);
    let last = 0;
    for (const piece of shown.messages) last = await this.deps.chat.sendMessage(chatId, piece, { plain: true });
    if (shown.previewable) service.previewShown(id, this.deps.ownerId, last);
  }

  // Only the owner's typed command reaches here: handle runs for the owner's private chat alone.
  // The recheck can take most of a quarter of an hour, so it runs beside the chat queue: the owner is told it started and, later, how it ended.
  private async publish(chatId: number, command: Extract<Command, { kind: "build"; action: "publish" }>, messageId: number): Promise<void> {
    const service = this.deps.build;
    if (!service) return void (await this.deps.chat.sendMessage(chatId, "Building is off on this install.", { plain: true }));
    const { told, begin } = service.startPublish(command.id, this.deps.ownerId, command.digest, messageId, this.stopping);
    // The start is told first; the run, and its own message at its end, follow.
    // A failed send must not strand the work the service already holds a place for.
    const sent = this.deps.chat.sendMessage(chatId, told, { plain: true });
    if (!begin) return void (await sent);
    await sent.catch((err) => log(`could not tell the owner publishing started: ${errorText(err)}`));
    const release = currentTrace()?.hold() ?? (() => {});
    const done = begin().finally(release);
    this.running.add(done);
    void done.finally(() => this.running.delete(done));
  }

  private build(command: Extract<Command, { kind: "build" }>, intake: string | undefined): string {
    const service = this.deps.build;
    if (!service) return "Building is off on this install.";
    switch (command.action) {
      case "forwarded":
        return "A build starts only from a /build command you type yourself, not from a forwarded or inline-bot message.";
      case "long":
        return `Keep the request to ${BUILD_LIMITS.askChars} characters.`;
      case "usage":
        return "/build <what the skill should do> queues one; /build status <id> and /build cancel <id> follow it.";
      case "status":
        return service.status(command.id, this.deps.ownerId);
      case "diff":
      case "publish":
        return "That was not handled here.";
      case "cancel":
      case "start":
        return intake ?? "That request was not saved, so nothing was queued.";
    }
  }

  private async skill(command: Extract<Command, { kind: "skill" }>): Promise<string> {
    const library = this.deps.skills;
    if (!library) return "No skills are installed.";
    if (command.action === "forwarded") return "A skill runs only from a /skill command you type yourself, not from a forwarded message.";
    if (command.action === "list") return listSkills(library);
    if (command.action !== "run") return "/skill list shows the installed skills; /skill run <name> <text> runs one.";
    try {
      return await runNamed(library, command.slug, command.text);
    } catch (err) {
      if (err instanceof SkillError) return `${command.slug} did not run: ${err.message}`;
      throw err;
    }
  }

  private async sweepNow(): Promise<string> {
    const { config, ledger, client, mailbox } = this.deps;
    const judge = judgeWith(config, ledger, activeModel(config, ledger), (spec) => this.model(spec));
    // Recorded from the first check, so a missing sign-in shows as a failed run.
    const { lines } = await recordRun(config.statusDir, "newsletters", async (tally) => {
      if (!mailbox) throw new NotSetUp();
      return sweep({ mailbox, client, ledger, baseUrl: config.readingLiteUrl, judge }, tally);
    }).catch((err) => {
      if (err instanceof NotSetUp) return { lines: [err.message], counts: {}, status: [] };
      throw err;
    });
    return lines.join("\n") || "Nothing new in your inbox.";
  }

  private async repairsNow(): Promise<string> {
    const { config, ledger, client } = this.deps;
    try {
      const { lines } = await exclusive(config.stateDir, () =>
        recordRun(config.statusDir, "repairs", (tally) =>
          sweepFailed({ client, repairer: this.repairer(), ledger, baseUrl: config.readingLiteUrl }, tally),
        ),
      );
      return lines.join("\n") || "Nothing changed.";
    } catch (err) {
      if (err instanceof AlreadyRunning) return err.message;
      throw err;
    }
  }

  // The 40th exchange is the last one a conversation holds: the next message starts a new one, and the reply says so.
  private async think(message: TelegramMessage, text: string, typed: boolean, waiting: Waiting | undefined): Promise<Answer> {
    const full = (await this.living.full(this.now)) && (await this.startOver());
    const answer = await this.thinkOf(message, text, typed, waiting);
    return full ? { ...answer, text: `That was the ${LIVING_LIMITS.exchanges}th exchange of this conversation, so I started a new one and no longer carry what we said before.\n\n${answer.text}` } : answer;
  }

  private async startOver(): Promise<boolean> {
    await this.living.clear();
    this.digestTurns.clear();
    return true;
  }

  private async thinkOf(message: TelegramMessage, text: string, typed: boolean, waiting: Waiting | undefined): Promise<Answer> {
    const { config, ledger } = this.deps;
    const spec = parseSpec(activeModel(config, ledger));
    if (spec && this.qualifying.has(spec.id)) {
      return { text: `Model unavailable: ${spec.id} is still being checked. Links still import.` };
    }
    if (!spec || !usableModel(config, ledger)) {
      return { text: `Model unavailable: ${modelLine(config, ledger)}. Links still import.` };
    }
    log(`answering with ${spec.id}`);
    const scope = chatScope(config, ledger, message.chat.id);
    this.holdScope(scope);
    const guard: Guard = { epoch: this.living.epoch, scope, reader: spec.provider };
    // A request to act goes first to the model that has tools, with that one message. When it
    // calls no tool the message was not one, and the same message goes on to the chat.
    const resumed = this.resumeWhich(message, text, spec, typed);
    if (resumed) return routed("lookup", resumed);
    // Asked in words, a question about the last 30 days is tried before the tool route and the lookup of current questions.
    const topic30 = typed && config.last30 && !config.trial ? last30Topic(text) : undefined;
    if (topic30 !== undefined) return routed("last30", this.planLast30(message, topic30, typed));
    const url = extractUrls(text)[0];
    let pageQuestion = false;
    // A question that names a briefing is about the briefing, whatever link it gives; a link's own address names nothing.
    const besideLink = url ? text.replace(url, "") : "";
    if (typed && this.searching && url && besideLink.replace(/[\s.,;:!?]+/g, "") && !BRIEFING_WORD.test(besideLink)) {
      try { pageQuestion = new URL(url).host !== new URL(config.readingLiteUrl).host && !mayAct(text, this.briefings.defs().map((def) => def.name)); } catch { pageQuestion = false; }
    }
    if (pageQuestion && this.lookup) return routed("lookup", { text: "I am still looking something up for you. Ask again once it answers." });
    // The routine whose message this replies to, from what was kept of it; the tool route is told its name and nothing else of it.
    const replied = message.reply_to_message;
    const repliedRoutine = replied
      ? ledger.snapshots(message.chat.id, scope, new Date(this.now - 7 * 86_400_000).toISOString()).find((held) => held.messageId === replied.message_id || held.ids?.includes(replied.message_id))?.name
      : undefined;
    // In a reply to a routine's message, "it" and "this" name that routine.
    const routineNames = [...this.briefings.defs().map((def) => def.name), ...(repliedRoutine ? ["it", "this", "that"] : [])];
    if (!pageQuestion && isOperational(text, routineNames, message.reply_to_message !== undefined)) {
      const facts: string[] = [];
      const done = await this.toolRun(spec, message.chat.id, typed, text, facts, !mayAct(text, routineNames), repliedRoutine);
      if (done !== undefined) return routed("tools", { text: done, ...(typed && facts.length > 0 ? { remember: (replyMessage: number) => this.rememberFacts(message, text, facts, replyMessage, guard) } : {}) });
    }
    if (BROWSE_CAPABILITY.test(text)) return routed("chat", await this.converse(message, text, spec, scope, typed, waiting, guard));
    const briefingReply = repliedRoutine !== undefined;
    const webAnswer = !pageQuestion && (waiting || briefingReply) ? undefined : await this.planBrowse(message, text, spec, typed, guard, pageQuestion ? url : undefined);
    if (webAnswer && "chatReason" in webAnswer) {
      const answer = await this.converse(message, text, spec, scope, typed, waiting, guard, webAnswer.chatReason !== "");
      return routed("chat", { ...answer, text: webAnswer.chatReason ? `${webAnswer.chatReason}\n\n${answer.text}` : answer.text });
    }
    if (webAnswer) return routed("lookup", webAnswer);
    const lookup = await this.planLookup(message, text, spec, scope, typed, guard);
    if (lookup) return routed("lookup", lookup);
    return routed("chat", await this.converse(message, text, spec, scope, typed, waiting, guard));
  }

  // The tool route's run. Inside a kernel task it is a conversation in a file of its own, named for the update, so a restart answers a finished
  // run from the file and continues a cut-off one once; the whole run counts as one model turn for the ledger's cut-off count, a tool included.
  private async toolRun(spec: ModelSpec, chatId: number, typed: boolean, text: string, facts: string[], readOnly: boolean, routine: string | undefined): Promise<string | undefined> {
    const { ledger } = this.deps;
    const update = currentTrace()?.update;
    const key = update === undefined ? undefined : `telegram:${this.botId}:${update}`;
    const store = key === undefined ? undefined : this.runs?.store(key);
    if (!store || !this.runs || key === undefined || update === undefined) return runTurn(this.model(spec, chatId), this.agentDeps(typed), text, facts, readOnly, routine);
    const stored = (err: unknown) => {
      this.stored.add(update);
      this.kernel?.fail(err instanceof Error ? err : new Error(errorText(err)));
      throw err;
    };
    try {
      ledger.turnBegun(this.botId, update);
    } catch (err) {
      stored(err);
    }
    try {
      return await this.runs.hold(key, () => runTurn(this.model(spec, chatId, false), this.agentDeps(typed), text, facts, readOnly, routine, store));
    } finally {
      try {
        ledger.turnEnded(this.botId, update);
      } catch (err) {
        this.stored.add(update);
        this.kernel?.fail(err instanceof Error ? err : new Error(errorText(err)));
      }
    }
  }

  // The owner's answer to "Which one do you mean?": naming exactly one carries that source into the lookup the question asked for.
  private resumeWhich(message: TelegramMessage, text: string, spec: ModelSpec, typed: boolean): Answer | undefined {
    const pending = this.offered.get(message.message_id);
    this.offered.delete(message.message_id);
    if (!pending || pending.chatId !== message.chat.id) return undefined;
    // The conversation must still be the one the question was put in, under this process's own epoch.
    const guard: Guard = { epoch: this.living.epoch, scope: pending.scope, ...(pending.reader !== undefined ? { reader: pending.reader } : {}) };
    // Search is read again here, so a setting turned off, a key removed or a paid trial begun since the question was asked still governs.
    if (!typed || !this.searching || !this.holds(guard, pending.chatId) || this.lookup) return undefined;
    const said = terms(text);
    // The name or id of one option, whole, settles it; otherwise only words that one option alone has can, never a word the options share.
    const exact = pending.options.filter((option) => option.words.length > 0 && (sameWords(terms(option.label), said) || sameWords(terms(option.id), said)));
    const alone = (option: (typeof pending.options)[number]) => option.words.filter((word) => !pending.options.some((other) => other !== option && other.words.includes(word)));
    const picked = exact.length > 0 ? exact : pending.options.filter((option) => alone(option).some((word) => said.includes(word)));
    if (picked.length !== 1) return undefined;
    const failed = { label: picked[0]!.label, url: picked[0]!.url };
    const query = failed.url ? publicQuery(`${siteOf(failed.url)} official feed`) : publicQuery(pending.text);
    return {
      text: "query" in query ? `Looking up “${query.query}”.` : "Looking that up in public sources.",
      after: () => this.beginLookup(message, pending.text, spec, guard, undefined, failed),
    };
  }

  // The context of an answer that is not added to the living conversation. The exchange a reply points at is written out once, whole, after the
  // others, so a full context never drops its question and its answer is not given twice.
  private stateless(chosen: Chosen): string {
    if (!chosen.target?.digest) return [render(chosen), earlierText(carriedTurns(chosen))].filter(Boolean).join("\n");
    const turns = carriedTurns(chosen);
    const target = chosen.target ? turns.filter((turn) => turn.replyMessage === chosen.target!.replyMessage) : [];
    const rest = turns.filter((turn) => !target.includes(turn));
    // One 8 KiB limit for the whole context: half for the briefing, up to a quarter for the selected exchange, the rest for the other turns.
    const briefing = render({ ...chosen, target: undefined }, LIMIT / 2);
    const picked = target[0] ? targetText(target[0], LIMIT / 2) : "";
    const spent = Buffer.byteLength(briefing, "utf8") + Buffer.byteLength(picked, "utf8");
    return [briefing, earlierText(rest, spent), picked].filter(Boolean).join("\n");
  }

  // The living conversation's exchanges and those about a digest, oldest first, for deciding what a follow-up points to.
  private async exchanges(message: TelegramMessage): Promise<Turn[]> {
    const chatId = message.chat.id;
    const turns = await this.living.turns(chatId, this.now, message.message_id);
    return [...turns, ...this.digestTurns.turns(chatScope(this.deps.config, this.deps.ledger, chatId), this.now, message.message_id)].sort((x, y) => x.userMessage - y.userMessage);
  }

  private get searching(): boolean {
    return this.deps.config.search && !this.deps.config.trial;
  }

  private async planBrowse(message: TelegramMessage, text: string, spec: ModelSpec, typed: boolean, guard: Guard, url?: string): Promise<Answer | { chatReason: string } | undefined> {
    if (!typed || !this.searching || this.lookup || mayAct(text, this.briefings.defs().map((def) => def.name)) || (!url && BRIEFING_WORD.test(text))) return undefined;
    if (!url && message.reply_to_message && asksForReplacement(text)) return undefined;
    if (url) {
      try { await assertPublic(url, { resolve: this.deps.web?.resolve ?? resolveAll }); }
      catch (error) { return { text: `I cannot open that link: ${errorText(error)}.` }; }
    }
    const withoutLink = url ? text.replace(url, "").trim() : text;
    const turns = await this.exchanges(message);
    const basis = message.reply_to_message ? turns.find((turn) => turn.replyMessage === message.reply_to_message!.message_id) : turns.at(-1);
    const topic = basis?.subject ?? undefined;
    // What a bare "look it up" points to; an exchange about a digest is never a subject to search.
    const earlier = basis && !basis.digest ? basis.user : undefined;
    const bareLook = /^\s*(?:(?:please|can you|could you)\s+)?look (?:it|that|this) up(?:\s+please)?[.!?]*\s*$/i.test(withoutLink);
    const legacy = asksForLookup(text, message.reply_to_message !== undefined, topic);
    if (!url && legacy && !(bareLook && earlier)) {
      const fixed = publicQuery(text, topic && isFollowUp(text) ? [topic] : []);
      const privateReason = privateMessageReason(text);
      if (privateReason) return { chatReason: notSearched(privateReason, text) };
      if ("query" in fixed) return undefined;
    }
    let selection: Awaited<ReturnType<typeof choose>> | undefined;
    try {
      selection = await choose(this.model(spec, message.chat.id), text, this.now, topic, bareLook ? earlier : undefined, AbortSignal.timeout(10_000));
    } catch { /* The existing lookup rules remain the fallback. */ }
    if (!url && selection && !selection.look) return { chatReason: "" };
    if (!url && !selection) return undefined;
    const question = bareLook && earlier ? earlier : withoutLink;
    const reason = privateMessageReason(question) ?? (url ? privateLinkReason(url) : undefined);
    const proposed = !reason && selection?.look && selection.words ? chosenQuery(selection.words) : undefined;
    if (!url && (reason || (proposed && "refused" in proposed))) return { chatReason: reason ? notSearched(reason, question) : proposed && "refused" in proposed ? proposed.refused : "" };
    const query = !reason && proposed && "query" in proposed ? proposed.query : undefined;
    if (!url && !query) return { chatReason: "I could not make a public search for that." };
    const request: BrowseRequest = { question, ...(url ? { url } : {}), ...(query ? { query } : {}), ...(topic && (bareLook || isFollowUp(text)) ? { subject: topic } : {}) };
    return {
      text: url ? "Reading that public page." : `Looking up “${query}”.`,
      after: () => this.beginLookup(message, text, spec, guard, undefined, undefined, request),
    };
  }

  // A typed question about something that changes goes to a public lookup when search is on; with it off, or in a
  // paid trial, nothing is sent out and the chat answers as it always did.
  private async planLookup(message: TelegramMessage, text: string, spec: ModelSpec, scope: string, typed: boolean, guard: Guard): Promise<Answer | undefined> {
    if (!typed || !this.searching) return undefined;
    const { ledger } = this.deps;
    const chatId = message.chat.id;
    const replying = message.reply_to_message !== undefined;
    // A follow-up is about the answer replied to, or else the exchange just before it; never one further back.
    const turns = await this.exchanges(message);
    const basis = replying ? turns.find((turn) => turn.replyMessage === message.reply_to_message!.message_id) : turns.at(-1);
    // The subject was written by code when that exchange was a lookup, and is selected by Telegram's number for the exchange; the text of a reply is never read for one.
    const topic = basis?.subject ?? undefined;
    if (!asksForLookup(text, replying, topic)) return undefined;
    if (this.lookup) return { text: "I am still looking something up for you. Ask again once it answers." };
    // A reply to a briefing whose source failed is a question about replacing that source.
    const snapshot = replying ? ledger.snapshots(chatId, scope, new Date(this.now - 7 * 86_400_000).toISOString()).find((held) => held.messageId === message.reply_to_message!.message_id || held.ids?.includes(message.reply_to_message!.message_id)) : undefined;
    // Only a request to replace a source looks at the failed ones; any other question is searched as it stands.
    const broken = snapshot && asksForReplacement(text) ? snapshot.sources.filter((source) => source.status !== "read") : [];
    const words = terms(text);
    const matching = broken.filter((source) => terms(`${source.id} ${source.label}`).some((word) => words.includes(word)));
    const named = matching.length === 1 ? matching[0] : broken.length === 1 ? broken[0] : undefined;
    if (!named && broken.length > 1) {
      const options = (matching.length > 1 ? matching : broken).map((source) => ({ id: source.id, label: source.label, url: source.url, words: terms(`${source.id} ${source.label}`) }));
      currentTrace()?.question();
      this.askOwn("which", { chatId, text, scope: guard.scope, reader: guard.reader, options } satisfies Which);
      return { text: `More than one source failed: ${options.map((option) => option.label).join(", ")}. Which one do you mean?` };
    }
    const failed = named ? { label: named.label, url: named.url } : undefined;
    const query = failed?.url ? publicQuery(`${siteOf(failed.url)} official feed`) : publicQuery(text, topic && isFollowUp(text) ? [topic] : []);
    return {
      text: "query" in query ? `Looking up “${query.query}”.` : "Looking that up in public sources.",
      after: () => this.beginLookup(message, text, spec, guard, topic, failed),
    };
  }

  // A 30-day question: only the owner's own typed one, never in a paid trial, and its topic is made public by code before
  // anything starts, so a refused topic costs nothing and sends nothing.
  private planLast30(message: TelegramMessage, said: string, typed: boolean): Answer {
    const { config, ledger } = this.deps;
    if (!typed) return { text: "A 30-day question starts only from a message you type yourself, not from a forwarded or inline-bot message." };
    if (!config.last30) return { text: "30-day answers are off on this install." };
    if (config.trial) return { text: "30-day answers are not run in a paid trial." };
    const spec = parseSpec(activeModel(config, ledger));
    if (!spec || !usableModel(config, ledger)) return { text: `Model unavailable: ${modelLine(config, ledger)}. A 30-day answer needs it to write.` };
    if (this.qualifying.has(spec.id)) return { text: `Model unavailable: ${spec.id} is still being checked.` };
    if (!said.trim()) return { text: "Which topic? Send /last30days and the topic, such as /last30days home assistant." };
    const asked = publicTopic(said);
    if ("refused" in asked) return { text: asked.refused };
    if (this.lookup) return { text: "I am still looking something up for you. Ask again once it answers." };
    if (!this.engineInstalled()) return { text: "The 30-day engine is not installed yet, so I cannot answer that. Run deploy/setup.sh on this computer to install it; everything else keeps working." };
    const scope = chatScope(config, ledger, message.chat.id);
    this.holdScope(scope);
    const guard: Guard = { epoch: this.living.epoch, scope, reader: spec.provider };
    return {
      text: "Researching the last 30 days of that. I will answer this message when I have it, within 3 minutes of starting (a routine run that already holds the engine goes first).",
      after: () => this.beginLast30(message, asked.query, spec, guard),
    };
  }

  // A 30-day lookup holds the engine, which a public lookup does not use.
  private beginLast30(message: TelegramMessage, topic: string, spec: ModelSpec, guard: Guard): void {
    this.startLookup({ kind: "last30", chatId: message.chat.id, messageId: message.message_id, user: textOf(message), text: topic, model: spec.id, scope: guard.scope, ...(guard.reader === undefined ? {} : { reader: guard.reader }) }, guard);
  }

  // Wraps a call that sends fetched text to a model. The reader company is rechecked right before it, so a setting
  // changed outside chat stops the call too; the job is then canceled for good, so a switch back cannot revive it.
  private guardCall<A extends unknown[], R>(call: (...args: A) => Promise<R>, guard: Guard, chatId: number, controller: AbortController): (...args: A) => Promise<R> {
    return (...args) => {
      if (!controller.signal.aborted && !this.holds(guard, chatId)) controller.abort();
      if (controller.signal.aborted) return Promise.reject(controller.signal.reason ?? new DOMException("The lookup was stopped", "AbortError"));
      return call(...args);
    };
  }

  private stopLookup(): void {
    this.deps.shadow?.reset();
    this.lookup?.controller.abort();
    this.lookup = undefined;
    // A lookup that has not started again after a restart is ended with the rest: nothing is sent and nothing is kept.
    if (this.kernel) this.storage(() => this.deps.ledger.deleteLookups(this.botId));
  }

  // Runs beside the queue: later messages are answered in their own order while this one waits for the web.
  private beginLookup(message: TelegramMessage, text: string, spec: ModelSpec, guard: Guard, topic: string | undefined, failed: { label: string; url: string | undefined } | undefined, browse?: BrowseRequest): void {
    this.startLookup({ kind: "web", chatId: message.chat.id, messageId: message.message_id, user: text, text, ...(topic === undefined ? {} : { topic }), ...(failed ? { failed } : {}), ...(browse ? { browse } : {}), model: spec.id, scope: guard.scope, ...(guard.reader === undefined ? {} : { reader: guard.reader }) }, guard);
  }

  // A lookup starts. With the kernel it is saved first and then run by its own task, so a restart that cuts it off runs it once more; without
  // it, it runs beside the queue as it always did. Its service is held at once, whichever way it runs.
  private startLookup(job: LookupJob, guard: Guard): void {
    const controller = new AbortController();
    const hold = new QuestionHold(this.deps.ledger, job.kind === "last30" ? "engine" : "browser", () => this.now);
    hold.take(WEB_HOLD_MS);
    this.lookup = { controller };
    const trace = currentTrace();
    if (this.kernel && trace) {
      this.storage(() => this.deps.ledger.saveLookup(this.botId, trace.update, JSON.stringify({ job, epoch: guard.epoch })));
      this.started.set(trace.update, { controller, hold });
      void this.kernel.admitLookup(this.lookupRef(trace.update)).catch((err) => this.deps.fatal?.(err instanceof Error ? err : new Error(errorText(err))));
      return;
    }
    const release = trace?.hold() ?? (() => {});
    const done = this.runLookup(job, guard, controller, hold, trace, undefined, undefined).then(() => {}, (err) => log(`lookup failed: ${errorText(err)}`)).finally(release);
    this.running.add(done);
    void done.finally(() => this.running.delete(done));
  }

  private lookupRef(updateId: number): Ref {
    return { key: `lookup:${this.botId}:${updateId}`, id: updateId };
  }

  // The kernel's lookup host: what the lookup tasks call.
  private lookupHost(): LookupHost {
    const { ledger } = this.deps;
    // A lookup the last process left that will not run lets go of the place this start held for it, as a run's end would: a place held for
    // nothing would tell every later typed question that a lookup is still running, until /new or a change of model company.
    const vacate = () => {
      if (this.lookup?.leftover) this.lookup = undefined;
    };
    const saved = (ref: Ref): { job: LookupJob; epoch: number } | undefined => {
      const row = ledger.lookupRow(this.botId, ref.id);
      try {
        if (row) return JSON.parse(row.body) as { job: LookupJob; epoch: number };
      } catch {
        ledger.deleteLookup(this.botId, ref.id);
      }
      vacate();
      return undefined;
    };
    return {
      pending: (ref) => saved(ref) !== undefined,
      // One cut-off is a run that began and did not end; a third start would be after two.
      begin: (ref) => (ledger.beginLookupRun(this.botId, ref.id) >= 2 ? "give-up" : "run"),
      run: async (ref) => {
        const started = this.started.get(ref.id);
        this.started.delete(ref.id);
        const row = saved(ref);
        if (!row) return "ended";
        const { job } = row;
        const spec = parseSpec(job.model);
        if (!spec) {
          vacate();
          return "ended";
        }
        // A lookup started in this process is held to the conversation it began in; one the last process left, to the conversation as it stands now,
        // since a /new typed in between would have removed its row.
        const guard: Guard = { epoch: started ? row.epoch : this.living.epoch, scope: job.scope, ...(job.reader === undefined ? {} : { reader: job.reader }) };
        // The settings are read as they stand at this start, not as they stood when the question was asked: a restart may come with search
        // turned off, a paid trial begun, the engine or its setting taken away or the model unready, and the saved job alone would still
        // reach Brave, a page or the engine. A changed reader company or gateway ends it without a word, as it would have mid-run.
        const blocked = this.holds(guard, job.chatId) ? this.lookupBlocked(job, spec) : { reason: "conversation_changed" };
        const controller = started?.controller ?? new AbortController();
        if (!started) this.lookup = { controller };
        if (blocked) {
          started?.hold.drop();
          // The one place a lookup has, which this start held, is let go as the run's own end would, so a question typed next can look up.
          if (this.lookup?.controller === controller) this.lookup = undefined;
          receipt("lookup_blocked", ref.id, { kind: job.kind, reason: blocked.reason });
          if (blocked.why === undefined) return "ended";
          const trace = new Trace(ref.id);
          await withTrace(trace, () => this.deps.chat.sendMessage(job.chatId, `I did not finish ${job.kind === "last30" ? "your 30-day question" : "your lookup"}, because ${blocked.why}.`, { plain: true, replyTo: job.messageId }).catch((err) => log(errorText(err))));
          trace.settle();
          return "ended";
        }
        const hold = started?.hold ?? new QuestionHold(ledger, job.kind === "last30" ? "engine" : "browser", () => this.now);
        if (!started) hold.take(WEB_HOLD_MS);
        const checkpoint = ledger.lookupRow(this.botId, ref.id)?.checkpoint;
        let resume: Progress | undefined;
        if (checkpoint) {
          try {
            resume = JSON.parse(checkpoint) as Progress;
          } catch {
            resume = undefined;
          }
        }
        const trace = new Trace(ref.id);
        const result = await withTrace(trace, () => this.runLookup(job, guard, controller, hold, trace, resume, (progress) => {
          // A lookup that /new ended has no row to write to: its checkpoint is not a storage error.
          try {
            ledger.checkpointLookup(this.botId, ref.id, JSON.stringify(progress));
          } catch (err) {
            this.kernel?.fail(err instanceof Error ? err : new Error(errorText(err)));
          }
        }));
        trace.settle();
        return result;
      },
      giveUp: async (ref) => {
        // Let go before the line, which Telegram may refuse and the task send again later: this lookup will not run at any later start.
        vacate();
        const row = saved(ref);
        if (!row) return true;
        const trace = new Trace(ref.id);
        receipt("cut_off", ref.id, { result: "gave_up" });
        await withTrace(trace, () => this.deps.chat.sendMessage(row.job.chatId, "A restart cut off your lookup twice, so I did not answer it again. Ask again if you still want an answer.", { plain: true, replyTo: row.job.messageId }).catch((err) => log(errorText(err))));
        trace.settle();
        return !trace.unsent;
      },
      done: (ref) => ledger.deleteLookup(this.botId, ref.id),
    };
  }

  // Why a saved lookup may not run now, under the typed question's own gates: search on with a Brave key, or the 30-day engine on and
  // installed, never in a paid trial, and the lookup's own model ready to be called. The reason is a receipt word; why is told to the owner.
  private lookupBlocked(job: LookupJob, spec: ModelSpec): { reason: string; why?: string } | undefined {
    const { config, ledger } = this.deps;
    if (config.trial) return { reason: "trial", why: "a paid trial is on now" };
    if (job.kind === "last30") {
      if (!config.last30) return { reason: "last30_off", why: "30-day answers are off on this install now" };
      if (!this.engineInstalled()) return { reason: "no_engine", why: "the 30-day engine is not installed now" };
    } else if (!config.search) return { reason: "search_off", why: "web search is off on this install now" };
    if (this.qualifying.has(spec.id)) return { reason: "model", why: `the model ${spec.id} is still being checked` };
    if (!hasKey(config) || checkResult(config, ledger, spec) !== true) return { reason: "model", why: `the model ${spec.id} is not ready now` };
    return undefined;
  }

  private engineInstalled(): boolean {
    return (this.deps.last30?.installed ?? (() => existsSync(this.deps.config.last30Socket)))();
  }

  // The lookup's words and answer. "stopped" only when the service ended it, which is no answer and no drop: the row stays for the next start.
  private async runLookup(job: LookupJob, guard: Guard, controller: AbortController, hold: QuestionHold, trace: Trace | undefined, resume: Progress | undefined, checkpoint: ((progress: Progress) => void) | undefined): Promise<"ended" | "stopped"> {
    const { config, ledger, web } = this.deps;
    const last30 = job.kind === "last30";
    const spec = parseSpec(job.model);
    if (!spec) return "ended";
    const chatId = job.chatId;
    const totalMs = last30 ? this.deps.last30?.totalMs ?? LAST30_LIMITS.totalMs : this.deps.deadlineMs ?? RESEARCH_LIMITS.deadlineMs;
    // A held timer, not AbortSignal.timeout: that one never keeps the process alive, so a lookup waiting on a page that
    // never answers could be left pending with nothing else running to end it.
    const deadlineController = new AbortController();
    const deadline = deadlineController.signal;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    // The deadline starts when the service is free, on every run: time spent behind a routine's run is not the question's own, and a run
    // the restart began again has its own time.
    const startDeadline = () => {
      deadlineTimer = setTimeout(() => deadlineController.abort(new DOMException(last30 ? "The 30-day question passed its deadline" : "The lookup passed its deadline", "TimeoutError")), totalMs);
    };
    const service = this.stopping ? [this.stopping] : [];
    const signal = AbortSignal.any([controller.signal, deadline, ...service]);
    // The service stopping is not the owner stopping it: only the first leaves the lookup for the next start.
    const cutOff = () => !controller.signal.aborted && !deadline.aborted && this.stopping?.aborted === true;
    const notice = last30 ? undefined : setTimeout(() => {
      if (!signal.aborted && this.holds(guard, chatId)) void this.deps.chat.sendMessage(chatId, "I am reading further.", { plain: true, replyTo: job.messageId }).catch(() => {});
    }, 30_000);
    let result: "ended" | "stopped" = "ended";
    let ended: Ended = { result: "unanswered", opened: 0, failed: 0, slow: 0, plain: 0 };
    // One receipt for the lookup, whichever way it ended first.
    let noted = false;
    const ending = (what: Ended["result"] | "deadline" | "dropped", counts: Ended = ended) => {
      if (noted || !trace || last30) return;
      noted = true;
      receipt("lookup", trace.update, { result: what, opened: counts.opened, failed: counts.failed, slow: counts.slow, plain: counts.plain, browser: counts.opened - counts.plain });
    };
    const left = () => {
      if (cutOff()) result = "stopped";
    };
    await (async () => {
      let reply: string;
      let facts: string[] = [];
      let subject: string | undefined;
      try {
        // A hold written for the whole lookup, or no lookup beside a routine's run; a hold that cannot be written for that whole window means
        // the lookup does not start.
        const ready = await hold.activate(totalMs + HOLD_MARGIN_MS, AbortSignal.any([controller.signal, ...service]));
        if (ready === "cancelled") return left();
        if (ready === "unreserved") throw new Error(last30 ? "I could not reserve the 30-day engine just now, so I did not start. Ask again in a moment" : "I could not reserve the browser just now, so I did not look it up. Ask again in a moment");
        startDeadline();
        if (last30) {
          const out = await lastThirtyDays(
            {
              engine: this.deps.last30?.engine ?? engineClient(config.last30Socket, () => this.now),
              ask: this.guardCall(modelAsk(this.model(spec, chatId)), guard, chatId, controller),
              fetch: this.deps.last30?.fetch ?? web?.fetch ?? fetch,
              google: this.deps.last30?.google ?? googleAuth(config),
              now: () => this.now,
              totalMs,
            },
            job.text,
            signal,
          );
          reply = out.text;
          facts = out.facts;
        } else {
          const out = await research(
            {
              search: web?.search ?? braveSearch(config.braveKey!),
              page: web?.researchPage ?? browserFetch(config.browserPublicSocket),
              resolve: web?.resolve ?? resolveAll,
              reserve: () => (ledger.reserveSearch(this.now, RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.windowMs) ? { ok: true } : { ok: false, freeAt: ledger.nextSearchFree(this.now, RESEARCH_LIMITS.windowMs) }),
              read: config.searchEvidence === "excerpts" ? this.guardCall(modelReader(this.model(spec, chatId)), guard, chatId, controller) : undefined,
              now: () => this.now,
              progress: async (query, searchNumber) => {
                if ((searchNumber > 1 || job.browse?.url) && this.holds(guard, chatId) && !signal.aborted) await this.deps.chat.sendMessage(chatId, `Looking up “${query}”.`, { plain: true, replyTo: job.messageId });
              },
              ...(this.deps.pageMs === undefined ? {} : { pageMs: this.deps.pageMs }),
              deadlineMs: totalMs,
              ...(resume ? { resume } : {}),
              ...(checkpoint ? { checkpoint } : {}),
            },
            { text: job.text, topic: job.topic, failed: job.failed, ...job.browse },
            signal,
          );
          reply = out.text;
          facts = out.facts;
          subject = out.subject;
          ended = out.ended;
        }
      } catch (err) {
        // Stopped by /new, a change of reader company or the service stopping: nothing is said.
        if (!deadline.aborted && signal.aborted) {
          ending("dropped");
          return left();
        }
        if (deadline.aborted) ending("deadline");
        else ending("unanswered");
        reply = deadline.aborted ? (last30 ? "That took longer than 3 minutes, so I stopped it and have no answer." : "That lookup took longer than 90 seconds, so I stopped it and have no answer.") : `That ${last30 ? "" : "lookup "}failed: ${errorText(err)}`;
      }
      // A canceled job stays canceled even if the setting is switched back before its last source answers; the result can come from a path that never calls a model.
      if (controller.signal.aborted || !this.holds(guard, chatId)) return void ending("dropped");
      ending(ended.result);
      const sent = await this.deps.chat.sendMessage(chatId, reply, { plain: true, replyTo: job.messageId });
      if (facts.length > 0) {
        try {
          await this.living.note(chatId, { userMessage: job.messageId, replyMessage: sent, words: job.user, facts, at: this.now, subject: last30 ? null : subject ?? null }, guard);
        } catch (err) {
          log(`could not keep the ${last30 ? "30-day answer" : "lookup"} in the conversation: ${errorText(err)}`);
        }
      }
    })()
      .catch((err) => log(`${last30 ? "30-day question" : "lookup"} failed: ${errorText(err)}`))
      .finally(() => {
        clearTimeout(notice);
        clearTimeout(deadlineTimer);
        if (this.lookup?.controller === controller) this.lookup = undefined;
        hold.drop();
      });
    return result;
  }

  // Whether the conversation a slow answer began in is still the one held: no /new since, and the same gateway.
  private holds(guard: Guard, chatId: number): boolean {
    const { config, ledger } = this.deps;
    const spec = parseSpec(activeModel(config, ledger));
    if (!spec || guard.epoch !== this.living.epoch) return false;
    if (guard.reader !== undefined && guard.reader !== spec.provider) return false;
    return chatScope(config, ledger, chatId) === guard.scope;
  }

  // What Tuber saved or looked up, as the facts a later question may lean on: the person's own message
  // and titles, versions, dates, advisory numbers and links, never a summary or a question waiting for yes.
  private async rememberFacts(message: TelegramMessage, text: string, facts: string[], replyMessage: number, guard: Guard): Promise<void> {
    await this.living.note(message.chat.id, { userMessage: message.message_id, replyMessage, words: text, facts, at: this.now }, guard);
  }

  // The scope of the conversation held now; another gateway leaves no run file behind.
  private holdScope(scope: string): void {
    if (this.living.scope(scope)) {
      this.digestTurns.clear();
      this.runs?.removeAll();
    }
  }

  // The conversation a slow answer began in, or none when no model is set up to hold one.
  private begin(chatId: number): Guard | undefined {
    const { config, ledger } = this.deps;
    const spec = parseSpec(activeModel(config, ledger));
    if (!spec || !usableModel(config, ledger)) return undefined;
    const scope = chatScope(config, ledger, chatId);
    this.holdScope(scope);
    return { epoch: this.living.epoch, scope, reader: spec.provider };
  }

  private stillOffered(waiting: Waiting, scope: string): BriefingSnapshot[] {
    // The same seven days select reads, so a briefing too old to be asked about is not picked either.
    return this.deps.ledger.snapshots(waiting.chatId, scope, new Date(this.now - 7 * 86_400_000).toISOString()).filter((snapshot) => waiting.offered.includes(snapshot.messageId));
  }

  // The conversation: no tools, and the recent conversation with the newest briefing.
  private async converse(message: TelegramMessage, text: string, spec: ModelSpec, scope: string, typed: boolean, waiting: Waiting | undefined, guard: Guard, refused = false): Promise<Answer> {
    const { ledger } = this.deps;
    const now = this.now;
    const chatId = message.chat.id;
    // The answer to "Which briefing do you mean?" settles the question that was put, not a new one.
    const pick = typed && waiting && waiting.chatId === chatId && waiting.scope === scope ? pickOffered(this.stillOffered(waiting, scope), message.reply_to_message?.message_id, text) : undefined;
    const said = pick && waiting ? waiting.text : text;
    const turns = [...(await this.living.turns(chatId, now, message.message_id)), ...this.digestTurns.turns(scope, now, message.message_id)].sort((a, b) => a.userMessage - b.userMessage);
    const chosen = select(turns, ledger, scope, { chatId, messageId: message.message_id, replyTo: message.reply_to_message?.message_id, text: said, now, ...(pick ? { pick } : {}) });
    if ("ask" in chosen) {
      currentTrace()?.question();
      this.askOwn("briefing", { chatId, scope, text: said, offered: chosen.offered.map((snapshot) => snapshot.messageId) } satisfies Waiting);
      return { text: chosen.ask };
    }
    // "Look it up" searches for the message before it, and only for one the owner typed and code would send.
    const web = !this.searching ? "off" : refused || !typed || privateMessageReason(said) ? "refused" : "offered";
    // A yes or no that continues no conversation, with no question waiting for it, is not part of one; neither is what was forwarded or
    // composed by an inline bot: it is not their typing. Those are answered with the earlier turns written out, and added to nothing.
    // An exchange about a morning digest is never written to the living conversation: it is kept apart and carried only by a message about that digest.
    const aboutDigest = chosen.picked?.kind === "digest" || chosen.target?.digest === true;
    const kept = typed && !aboutDigest && !(chosen.turns.length === 0 && CONFIRMATION.test(said.trim())) && this.holds(guard, chatId);
    let reply: string;
    try {
      const model = this.model(spec, chatId);
      reply = kept
        ? (await livingTurn(this.living, model, guard, { chatId, messageId: message.message_id, snapshot: chosen.picked?.messageId ?? null, carried: render(chosen), text: said, now, web })).text
        : await chatTurn(model, this.stateless(chosen), said, now, web);
    } catch (err) {
      // Tuber tries no other model: the setting the owner chose is the only one asked (Auto Router picks inside its checked pool, by Cloudflare).
      return { text: `Model unavailable: ${errorText(err)}` };
    }
    if (!reply) return { text: "I have no answer for that." };
    return {
      text: reply,
      ...(kept ? { remember: (replyMessage: number) => this.living.sent(chatId, message.message_id, replyMessage, guard) } : {}),
      ...(typed && aboutDigest && this.holds(guard, chatId)
        ? {
            remember: (replyMessage: number) =>
              this.digestTurns.record(scope, now, { snapshot: chosen.picked?.messageId ?? chosen.target?.snapshot ?? null, userMessage: message.message_id, replyMessage, user: said, reply, at: now }),
          }
        : {}),
    };
  }

  private repairer(): Repairer {
    const { client, importer, config, fetchPage } = this.deps;
    return new Repairer({
      client,
      importer,
      baseUrl: config.readingLiteUrl,
      fetchPage: fetchPage ?? browserFetch(config.browserSocket),
      pickUnknown: unknownPicker(
        () => usableModel(config, this.deps.ledger),
        (spec) => this.model(spec),
      ),
    });
  }

  private async chooseModel(wanted: string | undefined): Promise<string> {
    const { config, ledger } = this.deps;
    if (!wanted) return `Model: ${modelLine(config, ledger)}\nCloudflare gateway: ${gatewayLine(config)}`;
    const spec = parseSpec(wanted);
    if (!spec) return `${wanted} is not a company/model setting.`;
    if (!hasKey(config)) return `There is no Cloudflare gateway token, so ${spec.id} is not offered.`;
    if (spec.auto && config.trial) return `Auto Router is not used in a paid trial, so the model stays ${activeModel(config, ledger)}.`;
    if (!checkResult(config, ledger, spec)) {
      const { passed, results } = await this.qualify(spec);
      if (!passed) {
        const failed = results.filter((result) => !result.passed);
        return `${spec.id} failed its check, so the model stays ${activeModel(config, ledger)}.\n${failed
          .map((result) => `"${result.message}": ${result.detail}`)
          .join("\n")}`;
      }
    }
    // A lookup waiting on the old reader must not send what it fetched through a narrower or other one.
    const readers = parseSpec(activeModel(config, ledger))?.provider !== spec.provider;
    ledger.setSetting("model", spec.id);
    reconcileChat(config, ledger);
    if (readers) this.stopLookup();
    return `Model: ${spec.id}`;
  }

  private qualify(spec: ModelSpec): ReturnType<typeof runChecks> {
    let running = this.qualifying.get(spec.id);
    if (!running) {
      const { config, ledger } = this.deps;
      // A pool member is qualified as its own setting, so a member two settings share is paid for once.
      running = (async () => (spec.auto ? runPoolChecks(config, ledger, spec, (member) => this.qualify(member), false) : runChecks(config, this.model(spec), spec, ledger)))().finally(() =>
        this.qualifying.delete(spec.id),
      );
      this.qualifying.set(spec.id, running);
    }
    return running;
  }

  // An update can change the check set, which the active model must pass again
  // before it reads another message. A recorded failure is not paid for again.
  async checkActiveModel(): Promise<void> {
    const { config, ledger } = this.deps;
    const spec = parseSpec(activeModel(config, ledger));
    if (!spec || !hasKey(config) || checkResult(config, ledger, spec) !== undefined) return;
    const { passed } = await this.qualify(spec);
    log(`check of ${spec.id}: ${passed ? "passed" : "failed"}`);
  }

  async warnAboutExpiry(): Promise<void> {
    const warning = expiryWarning(this.deps.config.readingLiteTokenExpires, this.now);
    const today = new Date(this.now).toISOString().slice(0, 10);
    if (!warning || this.deps.ledger.setting("expiry_warned") === today) return;
    // A private chat's id is the person's own id.
    await this.deps.chat.sendMessage(this.deps.ownerId, warning);
    this.deps.ledger.setSetting("expiry_warned", today);
  }

  // What is kept is forgotten on schedule, not only when the next message happens to read it.
  private async sweepMemory(): Promise<void> {
    try {
      await this.living.expire(this.now);
      this.digestTurns.expire(this.now);
      this.deps.ledger.pruneSnapshots(this.now);
    } catch (err) {
      log(`could not expire the conversation: ${errorText(err)}`);
    }
  }

  async listen(signal: AbortSignal): Promise<void> {
    this.stopping = signal;
    if (this.deps.shadow) {
      if (signal.aborted) this.deps.shadow.close();
      else signal.addEventListener("abort", () => this.deps.shadow?.close(), { once: true });
    }
    // Not awaited: a slow or unreachable provider must not hold up links.
    void this.checkActiveModel().catch((err) => log(`model check failed: ${errorText(err)}`));
    // Update numbers belong to one bot; the number before the token's colon is its
    // public id, so a new token for another bot starts from its own beginning.
    const cursor = `telegram_offset:${this.deps.config.telegramToken?.split(":")[0] ?? ""}`;
    let offset = Number(this.deps.ledger.setting(cursor) ?? 0);
    // The updates the last process saved and did not finish are recorded again if need be, then run in order.
    if (this.kernel) {
      for (const saved of this.deps.ledger.pendingUpdates(this.botId)) await this.kernel.admit({ key: this.key(saved.id), id: saved.id });
      // The lookups it left run again once; the first of them holds the one place a lookup has, so a question typed meanwhile waits.
      for (const id of this.deps.ledger.pendingLookups(this.botId)) {
        this.lookup ??= { controller: new AbortController(), leftover: true };
        await this.kernel.admitLookup(this.lookupRef(id));
      }
      await this.kernel.resume();
      await this.resumeQuestions();
    }
    let pause = 1_000;
    let ready = false;
    while (!signal.aborted) {
      try {
        // A warning that cannot be sent must not stop the reading of messages.
        await this.warnAboutExpiry().catch((err) => log(`expiry warning failed: ${errorText(err)}`));
        await this.sweepMemory();
        // The first read does not wait for a message: the update that started this
        // version is waiting to hear that it can read.
        const updates = await this.deps.chat.getUpdates(offset, signal, ready ? undefined : 0);
        if (!ready) {
          this.deps.ready?.();
          ready = true;
        }
        for (const update of updates) {
          // A build command is saved first, so neither cursor passes an update
          // whose effect was not written; a failure here polls the update again.
          // Then the cursor, before handling. With the kernel, one write saves the update and moves the cursor, so a "yes" is
          // not asked for twice: a restart runs an unfinished update again from its saved copy, never from Telegram.
          // Its first receipt is written before either, so an update that never gets further still shows it arrived.
          const trace = this.receive(update);
          withTrace(trace, () => {
            // A number the cursor has passed is a redelivery: it is dropped before the build route can see it.
            if (this.kernel && this.kernelWorthy(update) && this.storage(() => this.deps.ledger.updateSeen(cursor, update.update_id))) {
              receipt("cursor", update.update_id, { result: "repeated" });
              return trace.settle();
            }
            let intake: string | undefined;
            try {
              intake = this.admit(update);
            } catch (err) {
              receipt("admission", update.update_id, { reason: "error" });
              throw err;
            }
            // The live offset moves only once the saved cursor has.
            if (this.kernel && this.kernelWorthy(update)) {
              // One write saves the words and moves the cursor; the kernel then records the update by its number alone.
              const fresh = this.storage(() => this.deps.ledger.admitUpdate(this.botId, cursor, update.update_id, JSON.stringify(savedForm(update))));
              offset = update.update_id + 1;
              receipt("cursor", update.update_id, { result: fresh ? "advanced" : "repeated" });
              if (!fresh) return trace.settle();
              this.arrivals.set(update.update_id, { trace, intake });
              void this.kernel.admit({ key: this.key(update.update_id), id: update.update_id }).catch((err) => this.deps.fatal?.(err instanceof Error ? err : new Error(errorText(err))));
              return;
            }
            this.deps.ledger.setSetting(cursor, String(update.update_id + 1));
            offset = update.update_id + 1;
            receipt("cursor", update.update_id, { result: "advanced" });
            void this.handle(update, intake);
          });
        }
        pause = 1_000;
      } catch (err) {
        if (signal.aborted) break;
        log(`polling failed: ${errorText(err)}`);
        await delay(pause, undefined, { signal }).catch(() => {});
        pause = Math.min(pause * 2, 60_000);
      }
    }
    await this.idle();
    await this.kernel?.close();
  }

  // The ledger's cursor and saved updates are the kernel's intake: an error there is a storage error and ends the process, never a failed poll
  // to try again. The cursor has not moved, because the write is one transaction.
  private storage<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      this.deps.fatal?.(err instanceof Error ? err : new Error(errorText(err)));
      throw err;
    }
  }

  private key(updateId: number): string {
    return `telegram:${this.botId}:${updateId}`;
  }

  // Only an update that will be answered is saved: a stranger's or a group's is dropped by the handler and its words are never kept.
  private kernelWorthy(update: TelegramUpdate): boolean {
    const message = update.message;
    return message !== undefined && message.chat.type === "private" && message.from?.id === this.deps.ownerId;
  }
}

// What the bot reads of an update, and no more: a reply's quoted words and every other field stay out of the ledger.
function savedForm(update: TelegramUpdate): TelegramUpdate {
  const m = update.message;
  if (!m) return { update_id: update.update_id };
  return {
    update_id: update.update_id,
    message: {
      message_id: m.message_id,
      chat: { id: m.chat.id, type: m.chat.type },
      ...(m.from ? { from: { id: m.from.id } } : {}),
      ...(m.text === undefined ? {} : { text: m.text }),
      ...(m.caption === undefined ? {} : { caption: m.caption }),
      ...(m.entities ? { entities: m.entities.map((e) => ({ type: e.type, ...(e.url ? { url: e.url } : {}) })) } : {}),
      ...(m.caption_entities ? { caption_entities: m.caption_entities.map((e) => ({ type: e.type, ...(e.url ? { url: e.url } : {}) })) } : {}),
      // Only whether these are set is read.
      ...(m.forward_origin === undefined ? {} : { forward_origin: true }),
      ...(m.forward_date === undefined ? {} : { forward_date: m.forward_date }),
      ...(m.via_bot === undefined ? {} : { via_bot: true }),
      ...(m.reply_to_message ? { reply_to_message: { message_id: m.reply_to_message.message_id } } : {}),
    },
  };
}

const ASK_AGAIN = "I could not confirm that my answer to this message reached you, and it is not one I can send again as it was. Send it again if you still want it.";

const RESULT_LOST = "I could not confirm that the result of this routine request reached you. Check the routine's last run with /brief, and send the command again if you want another run.";

const isTyped = (message: TelegramMessage): boolean => message.forward_origin === undefined && message.forward_date === undefined && message.via_bot === undefined;

// A forwarded post often hides its link behind a word.
export function textOf(message: TelegramMessage): string {
  const text = message.text ?? message.caption ?? "";
  const hidden = (message.entities ?? message.caption_entities ?? [])
    .flatMap((entity) => (entity.type === "text_link" && entity.url ? [entity.url] : []))
    .filter((url) => !text.includes(url));
  return [text, ...hidden].join("\n").trim();
}
