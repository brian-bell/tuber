// What the owner can do with the briefings from Telegram: the fixed /brief
// commands, the proposals the tool route's model may make, the briefings sent on request
// and the release and security lookups. The model never edits the ledger and
// never sends a briefing: it names a change, code checks and shows it, and only
// the owner's typed yes applies it.
import { markdownLink } from "../importer.js";
import type { Ledger } from "../ledger.js";
import { recordRun } from "../record.js";
import type { Chat } from "../telegram.js";
import { DEFAULT_BRIEFINGS } from "./defaults.js";
import {
  apply,
  ChangeError,
  clock,
  find,
  newBriefing,
  NAME,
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
import type { ReadDeps } from "./readers.js";
import { runNow, type BriefDeps } from "./run.js";
import { etLong, etParts, etShort } from "./time.js";
import { slotView } from "./slots.js";
import type { BriefingDef, Item, SourceDef } from "./types.js";
import { verify } from "./verify.js";
import { parseWriterOutput, writerPrompt } from "./writer.js";

export interface ChatBriefingDeps {
  ledger: Ledger;
  chat: Pick<Chat, "sendMessage">;
  ownerId: number;
  // Where a run leaves its record for the status reader.
  statusDir: string;
  read: Omit<ReadDeps, "since">;
  // The writer is chosen when a briefing is made, so a model that has since failed
  // its check is not used.
  writer: () => BriefDeps["writer"];
  fetch: typeof fetch;
  resolve?: ProbeDeps["resolve"];
  now: () => Date;
  gate: ChangeGate;
  // The key a briefing is kept under for a chat (chat/scope.ts).
  scope: (chatId: number) => string;
}

// What the tool route's model may name; code does the rest.
export interface Proposal {
  action: "set_time" | "turn_on" | "turn_off" | "add_source" | "remove_source" | "set_scope" | "remove" | "add_briefing";
  name: string;
  days?: string[] | undefined;
  time?: string | undefined;
  source_url?: string | undefined;
  source_id?: string | undefined;
  scope?: string | undefined;
  title?: string | undefined;
  source_urls?: string[] | undefined;
}

export const NOT_TYPED = "That change starts only from words you type yourself, not from a forwarded or inline-bot message.";

const hn = (query: string): SourceDef => ({
  id: "hn",
  label: "Hacker News",
  kind: "hn",
  url: "https://hn.algolia.com/api/v1/search_by_date",
  official: false,
  optional: true,
  params: { query },
});

// Community sources that need no address from the owner, for a briefing on a
// topic they gave only a name for.
function topicSources(topic: string): SourceDef[] {
  return [
    hn(topic),
    {
      id: "github-repos",
      label: `New repositories about ${topic} on GitHub`,
      kind: "github-search",
      url: `https://api.github.com/search/repositories?q=${encodeURIComponent(topic)}+created:%3E{since}+stars:%3E50&sort=stars&order=desc&per_page=8`,
      official: false,
      optional: true,
    },
  ];
}

const trim = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class BriefingChat {
  constructor(private readonly deps: ChatBriefingDeps) {}

  private get probe(): ProbeDeps {
    return { fetch: this.deps.fetch, resolve: this.deps.resolve ?? resolveAll };
  }

  private get lookup(): LookupDeps {
    return { fetch: this.deps.fetch, now: this.deps.now };
  }

  // The briefings are written from the code's defaults once, whichever of the
  // timer and the chat looks first.
  defs(): BriefingDef[] {
    this.deps.ledger.seedBriefings(DEFAULT_BRIEFINGS, etParts(this.deps.now()).date);
    return this.deps.ledger.briefings();
  }

  private def(name: string): BriefingDef {
    this.defs();
    return find(this.deps.ledger, name);
  }

  // --- reading --------------------------------------------------------------

  list(): string {
    const now = this.deps.now();
    const defs = this.defs();
    if (defs.length === 0) return "There are no briefings. Ask me to add one, such as a Sunday Python briefing.";
    return defs
      .map((def) => {
        const last = this.deps.ledger.lastBriefingSent(def.name);
        const next = def.enabled ? slotView([{ name: def.name, days: def.days, time: def.time, lastSent: last }], now).nextRun : null;
        const nextText = next ? `next ${etLong(etParts(new Date(next)).date)} ${clock(def.time)}` : "off";
        return `${def.name} (${def.title}): ${def.enabled ? "on" : "off"}, ${when(def)}; ${nextText}; last sent ${last ? etShort(last) : "never"}`;
      })
      .join("\n");
  }

  show(name: string): string {
    const def = this.def(name);
    return [
      `${def.title} (${def.name}): ${def.enabled ? "on" : "off"}, ${when(def)}`,
      `Covers: ${def.scope}`,
      `Sources (${def.sources.length}):`,
      ...def.sources.map((source) => `• ${source.id}: ${source.label}${source.official ? "" : " (community)"}, ${source.url}`),
    ].join("\n");
  }

  log(name: string): string {
    const def = this.def(name);
    const rows = this.deps.ledger.briefingLog(def.name, "1970-01-01T00:00:00Z").slice(0, 5);
    if (rows.length === 0) return `The ${def.title} briefing has not gone out yet.`;
    return [
      `The last ${rows.length} ${def.title} briefing${rows.length === 1 ? "" : "s"}:`,
      ...rows.map((row) => `• ${etShort(row.day)}${row.kind === "list" ? " (as a list)" : ""}: ${trim(row.entry.lead, 160)}${row.entry.versions.length ? ` [${row.entry.versions.join("; ")}]` : ""}`),
    ].join("\n");
  }

  // --- changing -------------------------------------------------------------

  // Applied at once: the owner typed the command, which is their word. The reply
  // says what it was and what it is.
  private async applyNow(change: Change): Promise<string> {
    const shown = preview(this.deps.ledger, change);
    const done = apply(this.deps.ledger, change);
    return `${done}\nBefore: ${shown.before}\nAfter: ${shown.after}`;
  }

  private askAbout(change: Change, note?: string): string {
    const shown = preview(this.deps.ledger, change);
    return this.deps.gate.ask(shown.title, [`Before: ${shown.before}`, `After: ${shown.after}`, ...(note ? [note] : [])], async () => apply(this.deps.ledger, shown.change));
  }

  // A fixed /brief command. Returns what the chat is told.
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
          this.defs();
          return await this.applyNow({ kind: "enabled", name: this.def(command.name).name, enabled: command.action === "on" });
        case "time": {
          const def = this.def(command.name);
          return await this.applyNow({ kind: "time", name: def.name, days: command.days ?? def.days, time: command.time });
        }
        case "scope":
          return await this.applyNow({ kind: "scope", name: this.def(command.name).name, scope: command.text });
        case "source-add": {
          const def = this.def(command.name);
          const { source, note } = await probedSource(command.url, command.label, this.probe, this.deps.now(), def);
          return `${await this.applyNow({ kind: "add_source", name: def.name, source })}\n${note}`;
        }
        case "source-remove": {
          const def = this.def(command.name);
          return await this.applyNow({ kind: "remove_source", name: def.name, id: sourceIdOf(def, command.id) });
        }
        case "remove":
          return this.askAbout({ kind: "remove", name: this.def(command.name).name });
        case "usage":
          return BRIEF_USAGE;
        case "forwarded":
          return "A briefing changes or runs only from a /brief command you type yourself, not from a forwarded or inline-bot message.";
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
        const days = input.days?.length ? parseDays(input.days.join(",")) : def.days;
        if (!days) throw new ChangeError(`I could not read the day in ${input.days!.join(", ")}.`);
        return this.askAbout({ kind: "time", name: def.name, days, time });
      }
      case "turn_on":
      case "turn_off":
        return this.askAbout({ kind: "enabled", name: this.def(name).name, enabled: input.action === "turn_on" });
      case "add_source": {
        const def = this.def(name);
        if (!input.source_url) throw new ChangeError("Give the address of the source to add.");
        const { source, note } = await probedSource(input.source_url, undefined, this.probe, this.deps.now(), def);
        return this.askAbout({ kind: "add_source", name: def.name, source }, note);
      }
      case "remove_source": {
        const def = this.def(name);
        const wanted = input.source_id ?? input.source_url;
        if (!wanted) throw new ChangeError(`Say which source to remove. The ${def.title} sources are ${def.sources.map((source) => source.id).join(", ")}.`);
        return this.askAbout({ kind: "remove_source", name: def.name, id: sourceIdOf(def, wanted) });
      }
      case "set_scope":
        return this.askAbout({ kind: "scope", name: this.def(name).name, scope: input.scope ?? "" });
      case "remove":
        return this.askAbout({ kind: "remove", name: this.def(name).name });
      case "add_briefing": {
        this.defs();
        const days = input.days?.length ? parseDays(input.days.join(",")) : null;
        const time = input.time ? parseTime(input.time) : null;
        if (!NAME.test(name)) throw new ChangeError(`${name || "That"} is not a name I can use. Use one lower-case word, such as python.`);
        if (!days) throw new ChangeError("Say which day or days it goes out.");
        if (!time) throw new ChangeError("Say what time it goes out, like 7am.");
        const topic = input.title?.trim() || name;
        const given: SourceDef[] = [];
        for (const address of input.source_urls ?? []) {
          const { source } = await probedSource(address, undefined, this.probe, this.deps.now(), { sources: given });
          given.push(source);
        }
        const sources = [...given, ...topicSources(topic)].map((source, index, all) => ({ ...source, id: all.slice(0, index).some((other) => other.id === source.id) ? `${source.id}-${index + 1}` : source.id }));
        const def = newBriefing({ name, title: input.title, days, time, scope: input.scope, sources });
        return this.askAbout({ kind: "add", def }, given.length ? undefined : "It reads Hacker News and new GitHub repositories about the topic; add sources with /brief source add.");
      }
    }
  }

  // --- running --------------------------------------------------------------

  private briefDeps(): BriefDeps {
    return { ledger: this.deps.ledger, chat: this.deps.chat, ownerId: this.deps.ownerId, read: this.deps.read, writer: this.deps.writer(), now: this.deps.now, ...(this.deps.ownerId !== undefined ? { scope: this.deps.scope(this.deps.ownerId) } : {}) };
  }

  // Sends one briefing now and leaves its record, as the timer's run does.
  async run(name: string): Promise<string> {
    const def = this.def(name);
    await recordRun(this.deps.statusDir, "briefings", (tally) => runNow(this.briefDeps(), def, tally));
    return `Sent the ${def.title} briefing.`;
  }

  // An existing briefing runs at once; any other topic is drafted as a one-off
  // and asked about first, since it reads the web on the owner's say-so and is
  // not saved.
  async runBriefing(input: { name?: string | undefined; topic?: string | undefined }, typed: boolean): Promise<string> {
    if (!typed) throw new ChangeError(NOT_TYPED);
    const defs = this.defs();
    const wanted = (input.name ?? input.topic ?? "").trim().toLowerCase();
    if (!wanted) throw new ChangeError("Say which briefing to send, or a topic for a one-off one.");
    const existing = defs.find((def) => def.name === wanted || def.title.toLowerCase() === wanted);
    if (existing) return this.run(existing.name);
    if (!input.topic) {
      throw new ChangeError(`There is no briefing named ${wanted}. The briefings are ${defs.map((def) => def.name).join(", ") || "none yet"}. Give a topic if you want a one-off.`);
    }
    const topic = trim((input.topic ?? wanted).replace(/\s+/g, " ").trim(), 80);
    const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "topic";
    const def: BriefingDef = {
      name: `oneoff-${slug}`,
      title: topic,
      days: [],
      time: "07:00",
      enabled: true,
      scope: `What is new about ${topic} over the past week: releases, security advisories, engineering posts and notable discussions.`,
      sources: topicSources(topic),
    };
    return this.deps.gate.ask(`Send a one-off briefing on ${topic}?`, [`It reads ${def.sources.map((source) => source.label).join(" and ")}, once. It is not saved as a briefing.`], async () => {
      await recordRun(this.deps.statusDir, "briefings", (tally) => runNow(this.briefDeps(), def, tally));
      return `Sent the one-off briefing on ${topic}. Say so if you want it kept as a weekly briefing.`;
    });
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
      scope: "Summarize what these release notes say for someone who uses the project every day: breaking changes and upgrade steps first, then notable features and fixes. At most six points.",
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

export type BriefCommand =
  | { action: "list" | "usage" | "forwarded" }
  | { action: "show" | "log" | "run" | "remove" | "on" | "off"; name: string }
  | { action: "time"; name: string; days: number[] | undefined; time: string }
  | { action: "scope"; name: string; text: string }
  | { action: "source-add"; name: string; url: string; label: string | undefined }
  | { action: "source-remove"; name: string; id: string };

export const BRIEF_USAGE = `/brief list: the briefings and when each next goes out
/brief show <name>: its time, scope and sources; /brief log <name>: what it last covered
/brief run <name>: send it now
/brief time <name> <day> <h:mm am|pm>: move it, for example /brief time rust wed 8:00 am
/brief on <name>, /brief off <name>
/brief source add <name> <address> [label]; /brief source remove <name> <source>
/brief scope <name> <what it covers>
/brief remove <name>: asks you to say yes
Or say it in words, such as "move Rust to 8am" or "add a Sunday Python briefing".`;
