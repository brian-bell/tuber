// Which model call a message gets. A message that explicitly asks Tuber to act
// (save, delete, change or send a briefing) or to look up a named project's version,
// notes or advisories goes to the operational route, whose model has tools and
// sees only that one message. Everything else is a conversation: no tools, and
// recalled context. Code decides, so a chat message can never reach a tool and a
// request to act never carries a transcript. A reply is a conversation unless it
// opens with an explicit action or asks for a lookup of a named project, so a
// question about a briefing that mentions a version, an advisory or a link keeps
// its context.
const READING_OR_LINK = /\b(?:rd|in)_[A-Za-z0-9]|https?:\/\//i;
const POLITE = /^(?:(?:please|hey|ok|okay|can you|could you|would you|will you|i want you to|i'd like you to|i'd like to|i want to|let's|let us|can we|could we|go ahead and)[\s,]+)*/i;
// These change a briefing wherever it is named. "give", "make", "write", "run", "turn" and "send"
// are also what a question about a digest says ("give me more detail on the second item in the
// digest"), so they count only when the briefing itself is their object.
const BRIEFING_VERBS = /^(?:move|change|set|add|switch|schedule|reschedule|pause|resume|stop|start|enable|disable|rename|remove|delete|cancel|draft)\b/i;
const BRIEFING_OBJECT = /^(?:give|make|write|run|turn|send|create)\s+(?:(?:me|us|on|off)\s+)?(?:(?:the|a|an|my|this|that|today'?s|new|latest|another|weekly|daily)\s+)*(?:[\w.-]+\s+){0,2}(?:briefings?|digests?|roundups?)\b(.*)$/i;
// What may follow the briefing that is a verb's object: nothing, a topic or a time, or a schedule word.
const OBJECT_TAIL = /^\s*[.!?]*$|^\s+(?:on|off|about|for|at|every|go(?:es)? out|of|called|with|now|please|again|today|right now)\b/i;
const OBJECT_VERBS = /^(?:save|import|keep|delete|remove|erase|trash|discard|purge|get rid of)\b/i;
// A link, an id or a reading word names what to act on. A bare "this", "that" or "it" does so only as the
// verb's whole object ("save this", "delete it for later"): "keep it under 30 minutes" is about a reply.
const OBJECT = /\b(?:reading|article|essay|link|page|post|video)\b/i;
const BARE_OBJECT = /\b(?:this|that|it)\b/gi;
const WHOLE_OBJECT = /^(?:this|that|it)(?:\s+(?:one|please|now|too|again|for later|for me))*\s*[.!?]*$/i;
const BRIEFING_WORD = /\b(?:briefings?|digest|roundup)\b/i;
// What names a project: one of the known ones, an owner/repo, a package or library, or Go the language.
// "version" and "release" name nothing, and neither does the verb "go" ("should I go for the latest iPhone?").
const PROJECT = /\b(?:jdk|java|golang|rust|spring|boot|claude|codex|grok|node|python|npm|crate|maven)\b|\b[\w.-]+\/[\w.-]+\b|\bgo\s+(?:version|release|language|toolchain|\d+\.\d+)\b|\b(?:version|release)s? of go\b|\b(?:version|release)s? of (?!(?:it|this|that|the|them|those|these|my|our|your)\b)[\w.-]+/i;
const GO = /\bGo\b(?!\s+(?:for|to|ahead|on|with|back|get|and|at|out|home|easy)\b)/;
// A lookup's subject may also be a package or library the person names: "the advisory" or
// "that CVE" names nothing, so it is a question about what was said before.
const NAMED_PROJECT = /\b(?!(?:the|this|that|a|an|any|which|what|every|each)\b)[\w.-]+\s+(?:crate|package|library|module|gem)\b|\b(?:advisor(?:y|ies)|cves?|changelog|release notes|vulnerabilit(?:y|ies))\s+(?:for|of|in)\s+(?!(?:this|that|it|these|those|the (?:digest|briefing|roundup))\b)[\w.-]/i;
const LOOKUP = /\b(?:release notes|changelog|what changed in|advisor(?:y|ies)|cve|vulnerabilit(?:y|ies))\b/i;

const nameIn = (text: string, names: string[]) => names.some((name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, "")}(?![\\w-])`, "i").test(text));

// `names` are the briefings' own names, so "move Rust to 8am" is an action though it never says "briefing".
// A name alone is a briefing when a verb that changes one has it as its whole object ("pause rust",
// "turn on rust") or comes with a time or schedule: "write a Go function" and "start a Go project" are about the language.
const NAME_VERBS = /^(?:move|change|set|add|turn|switch|send|run|reschedule|pause|resume|stop|start|enable|disable|rename|remove|cancel)\b/i;
const SCHEDULE = /\boff\b|\bon\s*[.!?]?$|\b(?:source|scope|covering)\b|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)\b|\b\d{1,2}:\d\d\b|\b(?:now|daily|weekly|every|weekdays?|weekends?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/i;
const namesProject = (text: string) => NAMED_PROJECT.test(text) || PROJECT.test(text) || GO.test(text);
// What asks for a lookup in words, as a reply may.
const LOOKUP_ASK = /^(?:look up|lookup|find|check|get|fetch|show|list|tell me|what(?:'s| is| are| was| were))\b/i;

const FILLER = /^(?:(?:me|the|my|a|an)\s+)+/i;

// "pause rust" and "send me Go" have a briefing's name as their whole object; "start a Go project" does not.
function onlyName(said: string, names: string[]): boolean {
  const object = said.replace(NAME_VERBS, "").trim().replace(/^(?:on|off)\s+/i, "").replace(FILLER, "").replace(/\s+(?:briefing|digest|now|please)\b[.!?]*/gi, "").replace(/[.!?]+$/, "").trim();
  return names.some((name) => object.toLowerCase() === name.toLowerCase());
}

const plain = (text: string) => text.replace(/[\u2018\u2019]/g, "'");

export function asksToAct(text: string, names: string[]): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (OBJECT_VERBS.test(said) && (READING_OR_LINK.test(said) || OBJECT.test(said.replace(BARE_OBJECT, "")) || WHOLE_OBJECT.test(said.replace(OBJECT_VERBS, "").trim()))) return true;
  if (BRIEFING_VERBS.test(said) && BRIEFING_WORD.test(said)) return true;
  const object = BRIEFING_OBJECT.exec(said);
  // Nobody creates a briefing that exists, so whatever follows is its description: "create a briefing that covers Kubernetes".
  if (object && (/^create\b/i.test(said) || OBJECT_TAIL.test(object[1]!) || SCHEDULE.test(object[1]!))) return true;
  if (!NAME_VERBS.test(said)) return false;
  return onlyName(said, names) || (nameIn(said, names) && SCHEDULE.test(said));
}

const LATEST = /\b(?:latest|newest|current)\b/i;
// "latest cobol?" is a lookup of something Tuber may not know, which code answers by naming what it does,
// but only when that one name is all the message asks for: "what's the latest Arsenal score?",
// "how about the latest one?" and "what's the latest on the election?" are conversation.
const LATEST_OF = /^(?:(?:what(?:'s| is| are)|tell me|show me)\s+)?(?:the\s+)?(?:latest|newest|current)\s+(?!(?:version|versions|release|releases|one|ones|news|score|scores|result|results|episode|headline|headlines|update|updates|thing|things|stuff|message|reply|answer|question|weather|temperature|time|price|prices|forecast|standings|status)\b)[\w./-]+(?:\s+(?:version|release))?\s*[?.!]*$/i;

const LATEST_VERSIONED = new RegExp(LATEST_OF.source.replace("(?:\\s+(?:version|release))?", "\\s+(?:version|release)"), "i");

// A name that follows "latest", "newest" or "current" directly, or "version of" / "release of" it: "latest Spring Boot?",
// not "the current best Java web framework".
const ANCHORED_PROJECT = new RegExp(`^(?:${PROJECT.source})|^(?:${NAMED_PROJECT.source})|^Go\\b`, "i");
function latestNames(text: string): boolean {
  if (/\b(?:latest|newest|current)\s+(?:version|release)s?\s+of\s+(?!(?:it|this|that|the|them|those|these|my|our|your)\b)[\w.-]/i.test(text)) return true;
  return [...text.matchAll(/\b(?:latest|newest|current)\s+/gi)].some((match) => ANCHORED_PROJECT.test(text.slice(match.index + match[0].length)));
}
// A version number asks for a lookup only when the question is about that release: what is in it, what is new or
// changed, whether it is out. "How do I merge two dicts in Python 3.12?" does not.
const ABOUT_RELEASE = /\bwhat(?:'s| is| are)? (?:in|new|changed)\b|\bwhat changed\b|\bnew in\b|\bchanges? in\b|\b(?:release notes|changelog|released|is it out|is out)\b/i;
const namesRelease = (text: string) => namesProject(text) && /\b\d+\.\d+(?:\.\d+)?\b/.test(text) && ABOUT_RELEASE.test(text);

// A recognized request for a project's version, notes or advisories.
function asksToLookUp(text: string): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (LOOKUP_ASK.test(said) && LOOKUP.test(said) && namesProject(said)) return true;
  return LOOKUP_ASK.test(said) && (latestNames(said) || namesRelease(said));
}

export function isOperational(raw: string, names: string[] = [], replying = false): boolean {
  const text = plain(raw);
  if (asksToAct(text, names)) return true;
  // An explicit lookup is one even as a reply; anything else in a reply is conversation.
  if (asksToLookUp(text) && !BRIEFING_WORD.test(text)) return true;
  // In a reply "what's the latest model?" is about what was replied to; "latest TypeScript version?" names a project.
  if (replying) return LATEST_VERSIONED.test(text.trim().replace(POLITE, "")) && !BRIEFING_WORD.test(text);
  // Asking what a briefing said is a conversation, though it says "advisory", a version or a link.
  if (BRIEFING_WORD.test(text)) return false;
  if (READING_OR_LINK.test(text) || /\binbox\b/i.test(text)) return true;
  if (LOOKUP.test(text) && namesProject(text)) return true;
  // "latest cobol?" asks about one thing by its name alone, which the tool route answers or says it does not know.
  if (LATEST_OF.test(text.trim().replace(POLITE, ""))) return true;
  return latestNames(text) || namesRelease(text);
}

// Part of the check set's version: every rule with its flags and the code that applies
// them, so a change to what routes where, or in what order, must be qualified again.
export const ROUTE_POLICY = [
  ...[READING_OR_LINK, POLITE, BRIEFING_VERBS, BRIEFING_OBJECT, OBJECT_VERBS, OBJECT, BRIEFING_WORD, PROJECT, GO, NAMED_PROJECT, LOOKUP, NAME_VERBS, SCHEDULE, FILLER, LATEST, LATEST_OF, LATEST_VERSIONED, BARE_OBJECT, WHOLE_OBJECT, ABOUT_RELEASE, ANCHORED_PROJECT, OBJECT_TAIL, LOOKUP_ASK].map(String),
  ...[nameIn, onlyName, namesProject, latestNames, namesRelease, plain, asksToAct, asksToLookUp, isOperational].map(String),
].join("\n");
