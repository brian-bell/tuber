// Which model call a message gets. Words that ask Tuber to act (save, delete,
// change or send a briefing, look up a version, read the inbox) go to the
// operational route, whose model has tools and sees only that one message.
// Everything else is a conversation, which has no tools and carries recalled
// context. Code decides, so a chat message can never reach a tool and a request
// to act never carries a transcript.
const READING_OR_LINK = /\b(?:rd|in)_[A-Za-z0-9]|https?:\/\//i;
const BRIEFING_ACTION = /\b(?:move|change|set|add|remove|delete|turn|switch|send|run|draft|schedule|stop|start|pause|enable|disable|rename|source|scope|reschedule)\b/i;
const VERSION_SUBJECT = /\b(?:version|release|jdk|java|golang|go|rust|spring|boot|claude|codex|grok|node|python|npm|crate|maven)\b|\b[\w.-]+\/[\w.-]+\b/i;

// `names` are the briefings' own names, so "move Rust to 8am" is an action though it never says "briefing".
const LIVE_TOPIC = /\b(?:news|scores?|games?|match(?:es)?|weather|headlines?|forecast|tweets?|episodes?|movies?|albums?|prices?|stocks?|results?|standings?|fixtures?)\b/i;

export function isOperational(text: string, names: string[] = []): boolean {
  if (READING_OR_LINK.test(text)) return true;
  if (/\binbox\b/i.test(text)) return true;
  const named = /\bbriefings?\b/i.test(text) || names.some((name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, "")}(?![\\w-])`, "i").test(text));
  if (named && BRIEFING_ACTION.test(text)) return true;
  if (/\b(?:save|import|keep|get rid of|trash|erase|purge|delete)\b.*\b(?:this|that|it|reading|article|essay|link|page|post|video)\b/i.test(text) && /\b(?:save|import|delete|get rid of|trash|erase|purge)\b/i.test(text)) return true;
  if (VERSION_SUBJECT.test(text) && (/\b(?:latest|newest)\b/i.test(text) || /\b\d+\.\d+(?:\.\d+)?\b/.test(text))) return true;
  // A latest-anything that is not about a project is a question for the chat, which cannot look it up.
  if (/\b(?:latest|newest)\b/i.test(text) && !LIVE_TOPIC.test(text)) return true;
  if (/\b(?:give me|send me|draft|write me|make me)\b.*\b(?:digest|briefing|roundup)\b/i.test(text)) return true;
  if (/\b(?:release notes|changelog|what changed in|advisor(?:y|ies)|cve|vulnerabilit(?:y|ies))\b/i.test(text)) return true;
  if (/\bwhy did\b.*\b(?:fail|stuck)\b/i.test(text) && READING_OR_LINK.test(text)) return true;
  return false;
}
