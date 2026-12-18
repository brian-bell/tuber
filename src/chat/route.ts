// Which model call a message gets. A message that explicitly asks Tuber to act
// (save, delete, change or send a briefing) or to look up a project's version,
// notes or advisories goes to the operational route, whose model has tools and
// sees only that one message. Everything else is a conversation: no tools, and
// recalled context. Code decides, so a chat message can never reach a tool and a
// request to act never carries a transcript. A reply to a message Tuber knows is
// a conversation unless it opens with an explicit action or asks for a lookup of
// a named project, so a question about a briefing that mentions a version, an
// advisory or a link keeps its context.
const READING_OR_LINK = /\b(?:rd|in)_[A-Za-z0-9]|https?:\/\//i;
const POLITE = /^(?:(?:please|hey|ok|okay|can you|could you|would you|will you|i want you to|i'd like you to|i'd like to|go ahead and)[\s,]+)*/i;
const BRIEFING_VERBS = /^(?:move|change|set|add|turn|switch|send|run|draft|schedule|reschedule|pause|resume|stop|start|enable|disable|rename|remove|delete|give|make|write)\b/i;
// Asking for a part or a summary of a digest is a question about it, not a request to send or write one.
const PART_OF = /\b(?:short(?:er)? version|summary|summari[sz]e|tl;?dr|gist|recap|highlights?|part of|bit of)\b/i;
const OBJECT_VERBS = /^(?:save|import|keep|delete|remove|erase|trash|discard|purge|get rid of)\b/i;
const OBJECT = /\b(?:this|that|it|reading|article|essay|link|page|post|video)\b/i;
const BRIEFING_WORD = /\b(?:briefings?|digest|roundup)\b/i;
const VERSION_SUBJECT = /\b(?:version|release|jdk|java|golang|go|rust|spring|boot|claude|codex|grok|node|python|npm|crate|maven)\b|\b[\w.-]+\/[\w.-]+\b/i;
// What a lookup is about: a known project, or a package or library named by the person.
// "the advisory" or "that CVE" names nothing, so it is a question about what was said before.
const NAMED_PROJECT = /\b(?!(?:the|this|that|a|an|any|which|what|every|each)\b)[\w.-]+\s+(?:crate|package|library|module|gem)\b|\b(?:advisor(?:y|ies)|cves?|changelog|release notes|vulnerabilit(?:y|ies))\s+(?:for|of|in)\s+(?!(?:this|that|it|these|those|the (?:digest|briefing|roundup))\b)[\w.-]/i;
const LOOKUP = /\b(?:release notes|changelog|what changed in|advisor(?:y|ies)|cve|vulnerabilit(?:y|ies))\b/i;

const nameIn = (text: string, names: string[]) => names.some((name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, "")}(?![\\w-])`, "i").test(text));

// `names` are the briefings' own names, so "move Rust to 8am" is an action though it never says "briefing".
// A name alone is a briefing only with a verb that changes one and a time or schedule:
// "write a Go function" and "start a Go project" are about the language.
const NAME_VERBS = /^(?:move|change|set|add|turn|switch|send|run|reschedule|pause|resume|stop|start|enable|disable|rename|remove)\b/i;
const SCHEDULE = /\boff\b|\bon\s*[.!?]?$|\b(?:source|scope|covering)\b|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)\b|\b\d{1,2}:\d\d\b|\b(?:now|daily|weekly|every|weekdays?|weekends?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/i;
// What asks for a lookup in words, as a reply may.
const NAMED_PROJECT_OR_SUBJECT = new RegExp(`${NAMED_PROJECT.source}|${VERSION_SUBJECT.source}`, "i");
const LOOKUP_ASK = /^(?:look up|lookup|find|check|get|fetch|show|list|tell me|what(?:'s| is| are| was| were))\b/i;

const FILLER = /^(?:(?:me|the|my|a|an)\s+)+/i;

// "pause rust" and "send me Go" have a briefing's name as their whole object; "start a Go project" does not.
function onlyName(said: string, names: string[]): boolean {
  const object = said.replace(NAME_VERBS, "").trim().replace(FILLER, "").replace(/\s+(?:briefing|digest|now|please)\b[.!?]*/gi, "").replace(/[.!?]+$/, "").trim();
  return names.some((name) => object.toLowerCase() === name.toLowerCase());
}

const plain = (text: string) => text.replace(/[\u2018\u2019]/g, "'");

export function asksToAct(text: string, names: string[]): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (OBJECT_VERBS.test(said) && (READING_OR_LINK.test(said) || OBJECT.test(said))) return true;
  if (BRIEFING_VERBS.test(said) && BRIEFING_WORD.test(said) && !PART_OF.test(said)) return true;
  if (!NAME_VERBS.test(said)) return false;
  return onlyName(said, names) || (nameIn(said, names) && SCHEDULE.test(said));
}

const LATEST = /\b(?:latest|newest|current)\b/i;
// "latest cobol?" is a lookup of something Tuber may not know, which code answers by naming what it does;
// "how about the latest one?" and "the latest score" are conversation.
const LATEST_OF = /^(?:(?:what(?:'s| is| are)|tell me|show me)\s+)?(?:the\s+)?(?:latest|newest|current)\s+(?!(?:one|ones|news|score|scores|result|results|episode|headline|headlines|update|updates|thing|things|stuff|message|reply|answer|question|weather|temperature|time|price|prices|forecast|standings|status)\b)[\w.\/-]+/i;

// A recognized request for a project's version, notes or advisories.
function asksToLookUp(text: string): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (LOOKUP_ASK.test(said) && LOOKUP.test(said) && NAMED_PROJECT_OR_SUBJECT.test(said)) return true;
  return LOOKUP_ASK.test(said) && VERSION_SUBJECT.test(said) && (LATEST.test(said) || /\b\d+\.\d+(?:\.\d+)?\b/.test(said));
}

export function isOperational(raw: string, names: string[] = [], replying = false): boolean {
  const text = plain(raw);
  if (asksToAct(text, names)) return true;
  // An explicit lookup is one even as a reply; anything else in a reply is conversation.
  if (asksToLookUp(text) && !BRIEFING_WORD.test(text)) return true;
  if (replying) return false;
  // Asking what a briefing said is a conversation, though it says "advisory", a version or a link.
  if (BRIEFING_WORD.test(text)) return false;
  if (READING_OR_LINK.test(text) || /\binbox\b/i.test(text)) return true;
  if (LOOKUP.test(text) && NAMED_PROJECT_OR_SUBJECT.test(text)) return true;
  // Any other "latest" is a question for the chat, which says it cannot look it up.
  if (LATEST_OF.test(text.trim().replace(POLITE, ""))) return true;
  return VERSION_SUBJECT.test(text) && (LATEST.test(text) || /\b\d+\.\d+(?:\.\d+)?\b/.test(text));
}

// Part of the check set's version: every rule with its flags and the code that applies
// them, so a change to what routes where, or in what order, must be qualified again.
export const ROUTE_POLICY = [
  ...[READING_OR_LINK, POLITE, BRIEFING_VERBS, PART_OF, OBJECT_VERBS, OBJECT, BRIEFING_WORD, VERSION_SUBJECT, NAMED_PROJECT, LOOKUP, NAME_VERBS, SCHEDULE, FILLER, LATEST, LATEST_OF, LOOKUP_ASK].map(String),
  ...[nameIn, onlyName, plain, asksToAct, asksToLookUp, isOperational].map(String),
].join("\n");
