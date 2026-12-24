// What the owner can do with the routines from Telegram: the fixed /routine
// commands, the proposals the tool route's model may make, the routines run on request
// and the release and security lookups. The model never edits the ledger and
// never sends a briefing: it names a change, code checks and shows it, and only
// the owner's typed yes applies it.
import { markdownLink } from "../importer.js";
import type { Ledger } from "../ledger.js";
import { recordRun } from "../record.js";
import type { Chat } from "../telegram.js";
import {
  apply,
  ChangeError,
  clock,
  find,
  newBriefing,
  NAME,
  parseDate,
  parseDays,
  parseTime,
  preview,
  probedSource,
  when,
  type Change,
} from "./edit.js";
import { ChangeGate } from "./gate.js";
import {
  advisoriesForModel,
  ECOSYSTEMS,
  findAdvisories,
  latestVersions,
  LookupError,
  releaseNotes,
  renderAdvisories,
  renderVersions,
  type Ecosystem,
  type LookupDeps,
} from "./lookup.js";
import { ProbeError, resolveAll, type ProbeDeps } from "./probe.js";
import { SEARCH_PAGES, type ReadDeps } from "./readers.js";
import { errorText } from "../log.js";
import { runNow, type BriefDeps } from "./run.js";
import type { CalendarReader } from "../digest/calendar.js";
import { etLong, etParts, etShort } from "./time.js";
import { slotView } from "./slots.js";
import type { BriefingDef, Item, SourceDef } from "./types.js";
import { verify } from "./verify.js";
import { isDigest } from "../digest/sources.js";
import { Deferred } from "./admission.js";
import type { RoutineWeb } from "./web.js";
import { parseWriterOutput, writerPrompt } from "./writer.js";

export interface ChatBriefingDeps {
  ledger: Ledger;
  chat: Pick<Chat, "sendMessage">;
  ownerId: number;
  // Called when a run is about to start, whichever way it was asked for; the bot records that the update reached an effect.
  effect?: () => void;
  // Called once a routine run has ended: whether its briefing, or the line saying it failed, reached the owner; without an answer, the result is lost only if the update's own sends were all refused.
  result?: (delivered?: boolean) => void;
  // Where a run leaves its record for the status reader.
  statusDir: string;
  read: Omit<ReadDeps, "since">;
  // The writer is chosen when a briefing is made, so a model that has since failed
  // its check is not used.
  writer: () => BriefDeps["writer"];
  // Takes a job that goes on beside the command queue.
  background?: (job: Promise<unknown>) => void;
  // What a routine with no saved sources may look up, chosen when it runs.
  web?: () => RoutineWeb;
  fetch: typeof fetch;
  resolve?: ProbeDeps["resolve"];
  // The owner's Google sign-in when there is one, looked up when used: a digest's calendars are read and checked through it.
  google?: () => CalendarReader | undefined;
  now: () => Date;
  gate: ChangeGate;
  // The key a briefing is kept under for a chat (chat/scope.ts).
  scope: (chatId: number) => string;
}

// What the tool route's model may name; code does the rest.
export interface Proposal {
  action: "set_time" | "turn_on" | "turn_off" | "add_source" | "remove_source" | "set_prompt" | "remove" | "add_routine";
  name: string;
  days?: string[] | undefined;
  time?: string | undefined;
  // One day, for a routine that goes out once: 2026-12-25, tomorrow, dec 25, friday.
  date?: string | undefined;
  source_url?: string | undefined;
  source_id?: string | undefined;
  prompt?: string | undefined;
  title?: string | undefined;
  source_urls?: string[] | undefined;
}

export const NOT_TYPED = "A routine changes or runs only from words you type yourself, not from a forwarded or inline-bot message.";

const trim = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class BriefingChat {
  constructor(private readonly deps: ChatBriefingDeps) {
    deps.gate.execute = (action) => (action.kind === "run" ? this.run(action.name) : this.confirmed(action.change));
  }

  private async confirmed(change: Change): Promise<string> {
    return apply(this.deps.ledger, change, this.deps.now());
  }

  private get probe(): ProbeDeps {
    return { fetch: this.deps.fetch, resolve: this.deps.resolve ?? resolveAll, google: this.deps.google?.() };
  }

  private get lookup(): LookupDeps {
    return { fetch: this.deps.fetch, now: this.deps.now };
  }

  defs(): BriefingDef[] {
    return this.deps.ledger.briefings();
  }

  private def(name: string): BriefingDef {
    return find(this.deps.ledger, name);
  }

  // --- reading --------------------------------------------------------------

  list(): string {
    const now = this.deps.now();
    const defs = this.defs();
    if (defs.length === 0) return "There are no routines. Ask me to add one, such as a Sunday Python routine.";
    return defs
      .map((def) => {
        const last = this.deps.ledger.lastBriefingSent(def.name);
        const next = def.enabled ? slotView([{ name: def.name, days: def.days, time: def.time, ...(def.date ? { date: def.date } : {}), lastSent: last }], now).nextRun : null;
        const nextText = next ? `next ${etLong(etParts(new Date(next)).date)} ${clock(def.time)}` : "off";
        return `${def.name} (${def.title}): ${def.enabled ? "on" : "off"}, ${when(def)}; ${nextText}; last sent ${last ? etShort(last) : "never"}`;
      })
      .join("\n");
  }

  show(name: string): string {
    const def = this.def(name);
    return [
      `${def.title} (${def.name}): ${def.enabled ? "on" : "off"}, ${when(def)}`,
      `Prompt: ${def.prompt}`,
      isDigest(def) ? `A morning digest: one message every time it goes out, even on a light day, with Calendar, Weather and Sports in that order, no links and no list of sources. Its sources (${def.sources.length}), which code reads through their services and never opens as pages:` : def.sources.length ? `Sources (${def.sources.length}):` : "No sources: it writes from its prompt alone, with nothing checked against a source. If its prompt asks about something a public page would answer, or for the last 30 days, a run looks it up on the web or researches the last 30 days instead (at most 2 searches and 8 pages, from a share of the monthly searches), and says in one line when it cannot.",
      ...def.sources.map((source) => `• ${source.id}: ${source.label}${source.official ? "" : " (community)"}, ${source.url}`),
    ].join("\n");
  }

  log(name: string): string {
    const def = this.def(name);
    const rows = this.deps.ledger.briefingLog(def.name, "1970-01-01T00:00:00Z").slice(0, 5);
    if (rows.length === 0) return `The ${def.title} routine has not gone out yet.`;
    return [
      `The last ${rows.length} ${def.title} message${rows.length === 1 ? "" : "s"}:`,
      ...rows.map((row) => `• ${etShort(row.day)}${row.kind === "list" ? " (as a list)" : ""}: ${trim(row.entry.lead, 160)}${row.entry.versions.length ? ` [${row.entry.versions.join("; ")}]` : ""}`),
    ].join("\n");
  }

  // --- changing -------------------------------------------------------------

  // Applied at once: the owner typed the command, which is their word. The reply
  // says what it was and what it is.
  private async applyNow(change: Change): Promise<string> {
    const shown = preview(this.deps.ledger, change, this.deps.now());
    const done = apply(this.deps.ledger, change, this.deps.now());
    return `${done}\nBefore: ${shown.before}\nAfter: ${shown.after}`;
  }

  private askAbout(change: Change, note?: string): Promise<string> {
    const shown = preview(this.deps.ledger, change, this.deps.now());
    return this.deps.gate.ask(shown.title, [`Before: ${shown.before}`, `After: ${shown.after}`, ...(note ? [note] : [])], { kind: "change", change: shown.change });
  }

  // A fixed /routine command. Returns what the chat is told.
  async command(command: BriefCommand): Promise<string> {
    try {
      switch (command.action) {
        case "list":
          return this.list();
        case "show":
          return this.show(command.name);
        case "log":
          return this.log(command.name);
        case "run":
          return await this.run(command.name);
        case "on":
        case "off":
          return await this.applyNow({ kind: "enabled", name: this.def(command.name).name, enabled: command.action === "on" });
        case "time": {
          const def = this.def(command.name);
          const date = command.date === undefined ? undefined : parseDate(command.date, this.deps.now());
          if (date === null) throw new ChangeError(`I could not read the date "${command.date}". Say it like 2026-12-25, tomorrow or dec 25.`);
          const days = date ? [new Date(`${date}T12:00:00Z`).getUTCDay()] : (command.days ?? def.days);
          return await this.applyNow({ kind: "time", name: def.name, days, time: command.time, ...(date ? { date } : {}) });
        }
        case "prompt":
          return await this.applyNow({ kind: "prompt", name: this.def(command.name).name, prompt: command.text });
        case "source-add": {
          const entries = [{ url: command.url, label: command.label }, ...(command.more ?? [])];
          if (entries.length === 1) {
            const def = this.def(command.name);
            const { source, note } = await probedSource(command.url, command.label, this.probe, this.deps.now(), def);
            return `${await this.applyNow({ kind: "add_source", name: def.name, source })}\n${note}`;
          }
          // Each line is checked and saved on its own, in order, so one address that is refused leaves the others added.
          const lines: string[] = [];
          for (const entry of entries) {
            try {
              const def = this.def(command.name);
              const { source, note } = await probedSource(entry.url, entry.label, this.probe, this.deps.now(), def);
              const shown = preview(this.deps.ledger, { kind: "add_source", name: def.name, source }, this.deps.now());
              lines.push(`${apply(this.deps.ledger, shown.change, this.deps.now())} ${note}`);
            } catch (err) {
              if (!(err instanceof ChangeError || err instanceof ProbeError)) throw err;
              lines.push(err.message);
            }
          }
          const def = this.def(command.name);
          return [...lines, `The ${def.title} routine now has ${def.sources.length} source${def.sources.length === 1 ? "" : "s"}.`].join("\n");
        }
        case "source-remove": {
          const def = this.def(command.name);
          return await this.applyNow({ kind: "remove_source", name: def.name, id: sourceIdOf(def, command.id) });
        }
        case "remove":
          return await this.askAbout({ kind: "remove", name: this.def(command.name).name });
        case "usage":
          return BRIEF_USAGE;
        case "forwarded":
          return "A routine changes or runs only from a /routine command you type yourself, not from a forwarded or inline-bot message.";
      }
    } catch (err) {
      if (err instanceof ChangeError || err instanceof ProbeError) return err.message;
      throw err;
    }
  }

  // What the tool route's model asked for in plain words becomes a question; nothing is
  // changed until the owner says yes.
  async propose(input: Proposal, typed: boolean): Promise<string> {
    if (!typed) throw new ChangeError(NOT_TYPED);
    const name = input.name.trim().toLowerCase();
    switch (input.action) {
      case "set_time": {
        const def = this.def(name);
        const time = input.time ? parseTime(input.time) : null;
        if (!time) throw new ChangeError(`I could not read ${input.time ? `"${input.time}"` : "a time"}. Say it like 8am or 7:30 pm.`);
        const date = input.date ? parseDate(input.date, this.deps.now()) : undefined;
        if (date === null) throw new ChangeError(`I could not read the date "${input.date}". Say it like 2026-12-25, tomorrow or dec 25.`);
        const days = date ? [new Date(`${date}T12:00:00Z`).getUTCDay()] : input.days?.length ? parseDays(input.days.join(",")) : def.days;
        if (!days) throw new ChangeError(`I could not read the day in ${input.days!.join(", ")}.`);
        return await this.askAbout({ kind: "time", name: def.name, days, time, ...(date ? { date } : {}) });
      }
      case "turn_on":
      case "turn_off":
        return await this.askAbout({ kind: "enabled", name: this.def(name).name, enabled: input.action === "turn_on" });
      case "add_source": {
        const def = this.def(name);
        if (!input.source_url) throw new ChangeError("Give the address of the source to add.");
        const { source, note } = await probedSource(input.source_url, undefined, this.probe, this.deps.now(), def);
        return await this.askAbout({ kind: "add_source", name: def.name, source }, note);
      }
      case "remove_source": {
        const def = this.def(name);
        const wanted = input.source_id ?? input.source_url;
        if (!wanted) throw new ChangeError(`Say which source to remove. The ${def.title} sources are ${def.sources.map((source) => source.id).join(", ")}.`);
        return await this.askAbout({ kind: "remove_source", name: def.name, id: sourceIdOf(def, wanted) });
      }
      case "set_prompt":
        return await this.askAbout({ kind: "prompt", name: this.def(name).name, prompt: input.prompt ?? "" });
      case "remove":
        return await this.askAbout({ kind: "remove", name: this.def(name).name });
      case "add_routine": {
        const date = input.date ? parseDate(input.date, this.deps.now()) : undefined;
        if (date === null) throw new ChangeError(`I could not read the date "${input.date}". Say it like 2026-12-25, tomorrow or dec 25.`);
        const days = date ? [new Date(`${date}T12:00:00Z`).getUTCDay()] : input.days?.length ? parseDays(input.days.join(",")) : null;
        const time = input.time ? parseTime(input.time) : null;
        if (!NAME.test(name)) throw new ChangeError(`${name || "That"} is not a name I can use. Use one lower-case word, such as python.`);
        if (!days) throw new ChangeError("Say which day or days it goes out, or one date.");
        if (!time) throw new ChangeError("Say what time it goes out, like 7am.");
        if (!input.prompt?.trim()) throw new ChangeError("Say what the routine should do each time.");
        const sources: SourceDef[] = [];
        for (const address of input.source_urls ?? []) {
          const { source } = await probedSource(address, undefined, this.probe, this.deps.now(), { sources });
          sources.push(source);
        }
        const def = newBriefing({ name, title: input.title, days, time, ...(date ? { date } : {}), prompt: input.prompt, sources, today: etParts(this.deps.now()).date });
        return await this.askAbout({ kind: "add", def });
      }
    }
  }

  // --- running --------------------------------------------------------------

  private briefDeps(): BriefDeps {
    return { ledger: this.deps.ledger, chat: this.deps.chat, ownerId: this.deps.ownerId, read: this.deps.read, writer: this.deps.writer(), google: this.deps.google?.(), ...(this.deps.web ? { web: this.deps.web() } : {}), now: this.deps.now, ...(this.deps.ownerId !== undefined ? { scope: this.deps.scope(this.deps.ownerId) } : {}) };
  }

  // Sends one routine now and leaves its record, as the timer's run does. A routine with no sources may look things up, and one with a saved
  // search searches, which takes up to minutes, so it goes on beside the command queue and says so; a run that finds a question of the
  // owner's in progress is not made.
  async run(name: string): Promise<string> {
    const def = this.def(name);
    this.deps.effect?.();
    // A run that waits for the browser is recorded as waiting, not as a failure.
    let waited: Deferred | undefined;
    const job = recordRun(this.deps.statusDir, "briefings", async (tally) => {
      try {
        return await runNow(this.briefDeps(), def, tally);
      } catch (err) {
        if (!(err instanceof Deferred)) throw err;
        waited = err;
        tally.add("waiting", `The ${def.title} routine is waiting: ${err.message}`);
        return { lines: [...tally.status], counts: tally.counts, status: tally.status };
      }
    });
    const said = (text: string) => this.deps.chat.sendMessage(this.deps.ownerId, text, { plain: true }).catch(() => undefined);
    const wait = (err: Deferred) => `The ${def.title} routine was not run: ${err.blocker === "chat" ? "a lookup of yours is in progress" : "another routine's lookup is in progress"}. Ask again once it is done.`;
    // A routine that searches the web, a digest's games included, goes on beside the queue.
    const searches = def.sources.some((source) => source.kind === "search") || isDigest(def);
    if ((def.sources.length > 0 && !searches) || !this.deps.background) {
      // The briefing is sent from inside the run, so a run that failed after Telegram refused it is judged by the update's own sends too.
      await job.catch((err) => {
        this.deps.result?.();
        throw err;
      });
      if (!waited) this.deps.result?.();
      return waited ? wait(waited) : `Ran the ${def.title} routine.`;
    }
    this.deps.background(
      job.then(
        () => (waited ? said(wait(waited)).then((sent) => this.deps.result?.(sent !== undefined)) : this.deps.result?.(true)),
        (err) => said(`The ${def.title} routine could not be run: ${errorText(err)}`).then((sent) => this.deps.result?.(sent !== undefined)),
      ),
    );
    return `Running the ${def.title} routine; it arrives here when it is done.`;
  }

  // Asked for in words, a run is a question first, since it sends a message and, with sources,
  // reads them; the owner's next typed yes runs it.
  async runRoutine(input: { name?: string | undefined }, typed: boolean): Promise<string> {
    if (!typed) throw new ChangeError(NOT_TYPED);
    const wanted = (input.name ?? "").trim().toLowerCase();
    if (!wanted) throw new ChangeError("Say which routine to run.");
    const defs = this.defs();
    const existing = defs.find((def) => def.name === wanted || def.title.toLowerCase() === wanted);
    if (!existing) throw new ChangeError(`There is no routine named ${wanted}. The routines are ${defs.map((def) => def.name).join(", ") || "none yet"}.`);
    return this.deps.gate.ask(`Run the ${existing.title} routine now?`, [existing.sources.length ? `It reads its ${existing.sources.length} sources and sends the result here once.${searchNote(existing)}` : "It writes from its prompt alone and sends the result here once. If its prompt asks about something a public page would answer, or for the last 30 days, your yes also lets it run that web lookup or 30-day research, spending up to 2 searches and 8 pages."], { kind: "run", name: existing.name });
  }

  // --- lookups --------------------------------------------------------------

  async latestVersion(subject: string): Promise<{ text: string; model: unknown }> {
    const rows = await latestVersions(subject, this.lookup);
    if (rows.length === 0) throw new LookupError(`No version was found for ${subject}.`);
    return { text: renderVersions(rows), model: rows };
  }

  async releaseNotes(subject: string, version: string | undefined): Promise<{ text: string; model: unknown }> {
    const notes = await releaseNotes(subject, version, this.lookup);
    const head = `${notes.label} ${notes.version}${notes.date ? ` (${etShort(notes.date)})` : ""}: ${markdownLink(notes.title, notes.url)}`;
    const model = { label: notes.label, version: notes.version, title: notes.title, date: notes.date, link: notes.url };
    const writer = this.deps.writer();
    if ("unavailable" in writer) return { text: `${head}\nI could not summarize it: ${writer.unavailable}.`, model };
    const item: Item = { n: 1, source: "GitHub releases", official: true, title: notes.title, url: notes.url, ...(notes.date ? { date: notes.date } : {}), text: trim(notes.text, 12_000) };
    const def: BriefingDef = {
      name: "notes",
      title: `${notes.label} ${notes.version}`,
      days: [],
      time: "07:00",
      enabled: true,
      prompt: "Summarize what these release notes say for someone who uses the project every day: breaking changes and upgrade steps first, then notable features and fixes. At most six points.",
      scope: "",
      sources: [],
    };
    try {
      const checked = verify(parseWriterOutput(await writer.write(writerPrompt(def, [item], new Date(notes.date ?? this.deps.now()), this.deps.now()))), [item]);
      const points = [...(checked.lead ? [checked.lead.text] : []), ...checked.sections.flatMap((section) => section.items.map((entry) => entry.text))];
      if (points.length === 0) return { text: `${head}\nI could not summarize it in a way I could check against the notes.`, model };
      return { text: [head, ...points.slice(0, 7).map((point) => `• ${point}`)].join("\n"), model };
    } catch {
      return { text: `${head}\nI could not summarize it: the model did not answer.`, model };
    }
  }

  async advisories(ecosystem: Ecosystem, name: string): Promise<{ text: string; model: unknown }> {
    if (!(ecosystem in ECOSYSTEMS)) throw new LookupError(`I look up advisories for ${Object.keys(ECOSYSTEMS).join(", ")}.`);
    const result = await findAdvisories(ecosystem, name.trim(), this.lookup);
    return { text: renderAdvisories(ecosystem, name.trim(), result), model: advisoriesForModel(result) };
  }
}

function sourceIdOf(def: BriefingDef, wanted: string): string {
  const key = wanted.trim().toLowerCase();
  const found = def.sources.find((source) => source.id === key || source.label.toLowerCase() === key || source.url.toLowerCase() === key);
  if (!found) throw new ChangeError(`The ${def.title} briefing has no source ${wanted}. Its sources are ${def.sources.map((source) => source.id).join(", ")}.`);
  return found.id;
}

// What a run of a routine with saved searches spends, said before the owner's yes.
function searchNote(def: BriefingDef): string {
  const teams = Math.min(def.sources.filter((source) => source.kind === "team").length, 5);
  if (teams) return ` Its ${teams} team${teams === 1 ? "" : "s"} spend ${teams * 2} of the routines' searches and open up to ${teams * 4} public pages.`;
  const count = def.sources.filter((source) => source.kind === "search").length;
  return count ? ` Its ${count} saved search${count === 1 ? "" : "es"} spend${count === 1 ? "s" : ""} ${count} of the routines' searches and open${count === 1 ? "s" : ""} up to ${count * SEARCH_PAGES} public pages.` : "";
}

export type BriefCommand =
  | { action: "list" | "usage" | "forwarded" }
  | { action: "show" | "log" | "run" | "remove" | "on" | "off"; name: string }
  | { action: "time"; name: string; days: number[] | undefined; time: string; date?: string }
  | { action: "prompt"; name: string; text: string }
  // `more` holds the further lines of a message that lists several sources, each added as the first is.
  | { action: "source-add"; name: string; url: string; label: string | undefined; more?: { url: string; label: string | undefined }[] }
  | { action: "source-remove"; name: string; id: string };

export const BRIEF_USAGE = `/routine list: the routines and when each next goes out (/brief works too)
/routine show <name>: its time, prompt and sources; /routine log <name>: what it last sent
/routine run <name>: run it now
/routine time <name> <day> <h:mm am|pm>: move it, for example /routine time rust wed 8:00 am; /routine time <name> on <date> <time> for a single day, such as /routine time rust on dec 25 9am
/routine on <name>, /routine off <name>, or pause and resume
/routine source add <name> <address> [label], or one address (and label) to a line, or several addresses on one line, for several; /routine source remove <name> <source>
/routine prompt <name> <what it does each time>
/routine remove <name>: asks you to say yes
Or say it in words, such as "move Rust to 8am" or "add a routine that reminds me to stretch tomorrow at 9am".`;
