import { extractUrls } from "./links.js";

export type Command =
  | { kind: "import"; urls: string[] }
  | { kind: "delete"; id: string }
  // A reading's id (rd_) or an inbox item's (in_).
  | { kind: "repair"; id: string }
  | { kind: "status" }
  | { kind: "sweep" }
  | { kind: "senders"; list: "skip" | "keep"; action?: "add" | "remove"; name?: string }
  | { kind: "model"; spec: string | undefined }
  // Only the explicit /skill form: a skill never runs from ordinary words.
  | { kind: "skill"; action: "list" } | { kind: "skill"; action: "run"; slug: string; text: string } | { kind: "skill"; action: "usage" | "forwarded" }
  | { kind: "help" }
  | { kind: "free"; text: string };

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

// Fixed commands need no model. Anything with words of its own goes to it.
export function parseCommand(text: string): Command {
  const trimmed = text.trim();
  if (/^\/(start|help)$/i.test(trimmed)) return { kind: "help" };
  if (/^\/?status$/i.test(trimmed)) return { kind: "status" };

  if (/^\/?sweep(\s+newsletters)?$/i.test(trimmed)) return { kind: "sweep" };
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

  const model = /^\/?model(?:\s+(\S+:\S+|anthropic|openai|google|xai))?$/i.exec(trimmed);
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
