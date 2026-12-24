import type { BriefCommand } from "./briefings/chat.js";
import { parseDays, parseTime } from "./briefings/edit.js";
import { BUILD_LIMITS } from "./build/limits.js";
import { JOB_ID } from "./build/queue.js";
import { extractUrls } from "./links.js";

export type Command =
  | { kind: "import"; urls: string[] }
  // typed is false for a forwarded or inline-bot message, whose words are not the owner's.
  | { kind: "delete"; id: string; typed?: false }
  // A reading's id (rd_) or an inbox item's (in_).
  | { kind: "repair"; id: string }
  | { kind: "status" }
  | { kind: "sweep" }
  // Repairs the failed readings in reading-lite; only the owner's own typing starts it.
  | { kind: "sweep-failed" }
  | { kind: "senders"; list: "skip" | "keep"; action?: "add" | "remove"; name?: string }
  | { kind: "model"; spec: string | undefined }
  // Only the explicit /skill form: a skill never runs from ordinary words.
  | { kind: "skill"; action: "list" } | { kind: "skill"; action: "run"; slug: string; text: string } | { kind: "skill"; action: "usage" | "forwarded" }
  // Only the explicit /build form, and only the owner's own typing: a build
  // spends the owner's Claude allowance, so ordinary words never start one.
  | { kind: "build"; action: "start"; ask: string }
  | { kind: "build"; action: "status" | "cancel" | "diff"; id: string }
  | { kind: "build"; action: "publish"; id: string; digest: string }
  | { kind: "build"; action: "usage" | "forwarded" | "long" }
  // Only the explicit /routine form (and its alias /brief) is fixed; plain words about routines go to the model.
  | { kind: "brief"; brief: BriefCommand }
  // Only the owner's own typing starts one: typed is false for a forwarded or inline-bot message. text is what followed the command.
  | { kind: "last30"; text: string; typed?: false }
  | { kind: "help" }
  // Forgets the conversation so far and any question still waiting for a yes.
  | { kind: "new" }
  // typed as for delete.
  | { kind: "free"; text: string; typed?: false };

// One reading, by its id or its whole link. A host holds no "/" or ",", so no
// second link can be run on in front of the one captured. "?view=source" is what
// reading-lite's Source tab adds to a reading's address.
const ONE_READING = /<?(?:https?:\/\/[^\s<>\/,]+\/readings\/)?(rd_[A-Za-z0-9_-]+)\/?(?:\?view=source)?>?/;
const COMMAND_TARGET = new RegExp(`^${ONE_READING.source}[.!]*$`, "i");
const ONE_INBOX_ITEM = /<?(?:https?:\/\/[^\s<>\/,]+\/inbox\/)?(in_[A-Za-z0-9_-]+)\/?>?/;
const REPAIR_TARGET = new RegExp(`^(?:${ONE_READING.source}|${ONE_INBOX_ITEM.source})[.!]*$`, "i");

// The whole message has to be the request, so that "don't", "did you" or "if"
// around the same words asks for nothing.
const DELETE_REQUEST = new RegExp(
  [
    /^(?:(?:please|hey|ok|okay|can you|could you|would you|i want you to|i want to|i'd like to)[\s,]+)*/,
    /(?:delete|remove|erase|trash|discard|purge|get rid of)\s+/,
    /(?:(?:the|this|that|my)\s+)?(?:(?:reading|article|essay|post|video|page|link|item)\s+)?/,
    ONE_READING,
    /(?:[\s,]+(?:please|for me|now|from (?:my |the )?(?:library|reading list)))*\s*[.!?]*$/,
  ]
    .map((part) => part.source)
    .join(""),
  "i",
);

// The one reading a message asks to delete, by its link or id. A model's say-so
// is not enough to put the delete question.
export function deleteTarget(text: string): string | null {
  return DELETE_REQUEST.exec(text.trim())?.[1] ?? null;
}

const BRIEF_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;

export function parseBrief(text: string): BriefCommand {
  const words = text.trim().split(/\s+/).slice(1);
  const [action = "list", name, ...rest] = words;
  const verb = ({ pause: "off", resume: "on", scope: "prompt" } as Record<string, string>)[action.toLowerCase()] ?? action.toLowerCase();
  if (verb === "list" && words.length <= 1) return { action: "list" };
  if (verb === "source") {
    const [kind, source, ...more] = [name?.toLowerCase(), ...rest];
    if (!source || !BRIEF_NAME.test(source)) return { action: "usage" };
    if (kind === "add") {
      // One address and its label to a line, so a list of sources can be added in one message.
      const [head = "", ...lines] = text.trim().split("\n");
      const entries = [head.trim().split(/\s+/).slice(4).join(" "), ...lines]
        .map((line) => line.trim().split(/\s+/))
        .filter((line) => line[0])
        .flatMap((words) => {
          // Several addresses on one line are several sources; a label can only belong to a line's one address.
          const addresses = words.filter((word) => /^https?:\/\//i.test(word));
          if (addresses.length > 1) return addresses.map((url) => ({ url, label: undefined }));
          const [url, ...label] = words;
          return [{ url: url!, label: label.join(" ") || undefined }];
        });
      const [first, ...others] = entries;
      if (first) return { action: "source-add", name: source.toLowerCase(), url: first.url, label: first.label, ...(others.length ? { more: others } : {}) };
      return { action: "usage" };
    }
    if (kind === "remove" && more.length > 0) return { action: "source-remove", name: source.toLowerCase(), id: more.join(" ") };
    return { action: "usage" };
  }
  if (!name || !BRIEF_NAME.test(name)) return { action: "usage" };
  const lower = name.toLowerCase();
  if (["show", "log", "run", "remove", "on", "off"].includes(verb) && rest.length === 0) {
    return { action: verb as "show" | "log" | "run" | "remove" | "on" | "off", name: lower };
  }
  // The prompt keeps its line breaks: everything after the command, the verb and the name, as typed.
  if (verb === "prompt" && rest.length > 0) return { action: "prompt", name: lower, text: text.trim().replace(/^\S+\s+\S+\s+\S+\s+/, "") };
  if (verb === "time" && rest.length > 0) {
    // The time is the last word, or the last two ("8:00 am").
    const two = rest.length >= 2 ? parseTime(rest.slice(-2).join(" ")) : null;
    const time = two ?? parseTime(rest.at(-1)!);
    const dayWords = rest.slice(0, rest.length - (two ? 2 : 1));
    // "on dec 25" names one day, which the routine's run resolves against today's date.
    if (time && dayWords[0]?.toLowerCase() === "on" && dayWords.length > 1) return { action: "time", name: lower, days: undefined, time, date: dayWords.slice(1).join(" ") };
    const days = dayWords.length ? parseDays(dayWords.join(" ")) : undefined;
    if (time && days !== null) return { action: "time", name: lower, days, time };
  }
  return { action: "usage" };
}

// Fixed commands need no model. Anything with words of its own goes to it.
export function parseCommand(text: string): Command {
  const trimmed = text.trim();
  if (/^\/(start|help)$/i.test(trimmed)) return { kind: "help" };
  if (/^\/?status$/i.test(trimmed)) return { kind: "status" };
  if (/^\/new$/i.test(trimmed)) return { kind: "new" };

  if (/^\/?sweep(\s+newsletters)?$/i.test(trimmed)) return { kind: "sweep" };
  if (/^\/?sweep\s+failed$/i.test(trimmed)) return { kind: "sweep-failed" };
  const edit = /^\/?(skip|keep)(?:\s+list)?(?:\s+(add|remove)\s+(.+))?$/i.exec(trimmed);
  if (edit) {
    const list = edit[1]!.toLowerCase() as "skip" | "keep";
    const action = edit[2]?.toLowerCase() as "add" | "remove" | undefined;
    return action ? { kind: "senders", list, action, name: edit[3]!.trim() } : { kind: "senders", list };
  }

  // Before the link check: a link inside /skill run is that skill's input, not an import.
  if (/^\/skill(?:\s|$)/i.test(trimmed)) {
    if (/^\/skill\s+list$/i.test(trimmed)) return { kind: "skill", action: "list" };
    const run = /^\/skill\s+run\s+([A-Za-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (run) return { kind: "skill", action: "run", slug: run[1]!.toLowerCase(), text: run[2] ?? "" };
    return { kind: "skill", action: "usage" };
  }

  const last30 = /^\/last30days(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (last30) return { kind: "last30", text: (last30[1] ?? "").replace(/\s+/g, " ").trim() };

  if (/^\/(?:brief|routine)(?:\s|$)/i.test(trimmed)) return { kind: "brief", brief: parseBrief(trimmed) };

  if (/^\/build(?:\s|$)/i.test(trimmed)) {
    const publish = /^\/build\s+publish\s+(\S+)\s+([0-9a-f]{8,64})$/i.exec(trimmed);
    if (publish && JOB_ID.test(publish[1]!)) return { kind: "build", action: "publish", id: publish[1]!, digest: publish[2]!.toLowerCase() };
    const follow = /^\/build\s+(status|cancel|diff)(?:\s+(\S+))?$/i.exec(trimmed);
    if (follow) {
      const id = follow[2] && JOB_ID.test(follow[2]) ? follow[2] : undefined;
      return id ? { kind: "build", action: follow[1]!.toLowerCase() as "status" | "cancel" | "diff", id } : { kind: "build", action: "usage" };
    }
    const ask = trimmed.replace(/^\/build\s*/i, "").replace(/\s+/g, " ").trim();
    // A word that names a subcommand is never an ask, so a mistyped one starts nothing.
    if (!ask || /^(status|cancel|diff|publish)\b/i.test(ask)) return { kind: "build", action: "usage" };
    if (ask.length > BUILD_LIMITS.askChars) return { kind: "build", action: "long" };
    return { kind: "build", action: "start", ask };
  }

  const model = /^\/?model(?:\s+(\S+[:/]\S+|anthropic|openai|google|xai|auto))?$/i.exec(trimmed);
  if (model) return { kind: "model", spec: model[1] };

  const deletion = /^\/?delete\s+(\S+)$/i.exec(trimmed);
  const id = deletion ? COMMAND_TARGET.exec(deletion[1]!)?.[1] : undefined;
  if (id) return { kind: "delete", id };

  const repair = /^\/?repair\b:?\s*(\S+)$/i.exec(trimmed);
  const target = repair ? REPAIR_TARGET.exec(repair[1]!) : null;
  const broken = target?.[1] ?? target?.[2];
  if (broken) return { kind: "repair", id: broken };

  // "Inter" is a common mistyping of "Import" on a phone.
  const urls = extractUrls(trimmed);
  let rest = trimmed.replace(/^(import|inter)\b:?/i, "");
  for (const url of urls) rest = rest.replace(url, "");
  if (urls.length > 0 && !rest.replace(/[\s.,;:!]+/g, "")) return { kind: "import", urls };

  return { kind: "free", text: trimmed };
}
