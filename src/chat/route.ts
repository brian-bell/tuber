// Which model call a message gets. A message that explicitly asks Tuber to act
// (save, delete, change or send a briefing) or to look up a project's version,
// notes or advisories goes to the operational route, whose model has tools and
// sees only that one message. Everything else is a conversation: no tools, and
// recalled context. Code decides, so a chat message can never reach a tool and a
// request to act never carries a transcript. A reply to a message Tuber knows is
// a conversation unless it opens with an explicit action, so a question about a
// briefing that mentions a version, an advisory or a link keeps its context.
const READING_OR_LINK = /\b(?:rd|in)_[A-Za-z0-9]|https?:\/\//i;
const POLITE = /^(?:(?:please|hey|ok|okay|can you|could you|would you|will you|i want you to|i'd like you to|i'd like to|go ahead and)[\s,]+)*/i;
const BRIEFING_VERBS = /^(?:move|change|set|add|turn|switch|send|run|draft|schedule|reschedule|pause|stop|start|enable|disable|rename|remove|give|make|write)\b/i;
const OBJECT_VERBS = /^(?:save|import|keep|delete|remove|erase|trash|discard|purge|get rid of)\b/i;
const OBJECT = /\b(?:this|that|it|reading|article|essay|link|page|post|video)\b/i;
const BRIEFING_WORD = /\b(?:briefings?|digest|roundup)\b/i;
const VERSION_SUBJECT = /\b(?:version|release|jdk|java|golang|go|rust|spring|boot|claude|codex|grok|node|python|npm|crate|maven)\b|\b[\w.-]+\/[\w.-]+\b/i;
const LIVE_TOPIC = /\b(?:news|scores?|games?|match(?:es)?|weather|headlines?|forecast|tweets?|episodes?|movies?|albums?|prices?|stocks?|results?|standings?|fixtures?)\b/i;
const LOOKUP = /\b(?:release notes|changelog|what changed in|advisor(?:y|ies)|cve|vulnerabilit(?:y|ies))\b/i;

// Part of the check set's version: a change to what routes where must be qualified again.
export const ROUTE_RULES = [READING_OR_LINK, POLITE, BRIEFING_VERBS, OBJECT_VERBS, OBJECT, BRIEFING_WORD, VERSION_SUBJECT, LIVE_TOPIC, LOOKUP].map((rule) => rule.source).join("\n");

const nameIn = (text: string, names: string[]) => names.some((name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, "")}(?![\\w-])`, "i").test(text));

// `names` are the briefings' own names, so "move Rust to 8am" is an action though it never says "briefing".
function asksToAct(text: string, names: string[]): boolean {
  const said = text.trim().replace(POLITE, "");
  if (OBJECT_VERBS.test(said) && (READING_OR_LINK.test(said) || OBJECT.test(said))) return true;
  return BRIEFING_VERBS.test(said) && (BRIEFING_WORD.test(said) || nameIn(said, names));
}

export function isOperational(text: string, names: string[] = [], replying = false): boolean {
  if (asksToAct(text, names)) return true;
  if (replying) return false;
  if (READING_OR_LINK.test(text) || /\binbox\b/i.test(text)) return true;
  // Asking what a briefing said is a conversation, though it says "advisory" or a version.
  if (BRIEFING_WORD.test(text)) return false;
  if (LOOKUP.test(text)) return true;
  if (VERSION_SUBJECT.test(text) && (/\b(?:latest|newest)\b/i.test(text) || /\b\d+\.\d+(?:\.\d+)?\b/.test(text))) return true;
  // A latest-anything that is not about a project is a question for the chat, which cannot look it up.
  return /\b(?:latest|newest)\b/i.test(text) && !LIVE_TOPIC.test(text);
}
