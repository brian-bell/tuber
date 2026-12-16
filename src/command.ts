import { readingIdIn } from "./importer.js";
import { extractUrls } from "./links.js";

export type Command =
  | { kind: "import"; urls: string[] }
  | { kind: "delete"; id: string }
  | { kind: "status" }
  | { kind: "model"; spec: string | undefined }
  | { kind: "help" }
  | { kind: "free"; text: string };

// Fixed commands need no model. Anything with words of its own goes to it.
export function parseCommand(text: string): Command {
  const trimmed = text.trim();
  if (/^\/(start|help)$/i.test(trimmed)) return { kind: "help" };
  if (/^\/?status$/i.test(trimmed)) return { kind: "status" };

  const model = /^\/?model(?:\s+(\S+:\S+|anthropic|openai|google|xai))?$/i.exec(trimmed);
  if (model) return { kind: "model", spec: model[1] };

  const deletion = /^\/?delete\s+(\S+)$/i.exec(trimmed);
  const id = deletion ? readingIdIn(deletion[1]!) : null;
  if (id) return { kind: "delete", id };

  // "Inter" is a common mistyping of "Import" on a phone.
  const urls = extractUrls(trimmed);
  let rest = trimmed.replace(/^(import|inter)\b:?/i, "");
  for (const url of urls) rest = rest.replace(url, "");
  if (urls.length > 0 && !rest.replace(/[\s.,;:!]+/g, "")) return { kind: "import", urls };

  return { kind: "free", text: trimmed };
}
