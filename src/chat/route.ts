import { isFollowUp } from "../research/query.js";
import { STOP, terms } from "./context.js";

// Which model call a message tries first. A message that may ask Tuber to act (save,
// delete, change or send a briefing) or to look up a project's version, notes or advisories
// goes first to the operational route, whose model has tools and sees only that one message.
// The rules here are rough on purpose: when that model calls no tool the same message goes
// on to the chat with its context, so a message sorted wrongly still gets a real answer.
// A message with a link, a reading id or the word inbox goes there first too. Everything else is a
// conversation: no tools, and recalled context. A request to act never carries a transcript.
// A reply is a conversation unless it opens with an explicit action or names a project or
// version to look up.
const READING_OR_LINK = /\b(?:rd|in)_[A-Za-z0-9]|https?:\/\//i;
const POLITE = /^(?:(?:please|hey|ok|okay|can you|could you|would you|will you|i want you to|i'd like you to|i'd like to|i want to|let's|let us|can we|could we|go ahead and)[\s,]+)*/i;
// These change a briefing wherever it is named. "give", "make", "write", "run", "turn" and "send"
// are also what a question about a digest says ("give me more detail on the second item in the
// digest"), so they count only when the briefing itself is their object.
const BRIEFING_VERBS = /^(?:move|change|set|add|switch|schedule|reschedule|pause|resume|stop|start|enable|disable|rename|remove|delete|cancel|draft)\b/i;
const BRIEFING_OBJECT = /^(?:give|make|write|run|turn|send|create)\s+(?:(?:me|us|on|off)\s+)?(?:(?:the|a|an|my|this|that|today'?s|new|latest|another|weekly|daily)\s+)*(?:[\w.-]+\s+){0,2}(?:briefings?|routines?|digests?|roundups?)\b(.*)$/i;
// What may follow the briefing that is a verb's object: nothing, a topic or a time, or a schedule word.
const OBJECT_TAIL = /^\s*[.!?]*$|^\s+(?:on|off|about|for|at|every|go(?:es)? out|of|called|with|now|please|again|today|right now)\b/i;
const OBJECT_VERBS = /^(?:save|import|keep|delete|remove|erase|trash|discard|purge|get rid of)\b/i;
// The verb governs the request only when what it acts on comes right after it: "save time by reading rd_9" acts on nothing.
const ACTS_ON = /^(?:save|import|keep|delete|remove|erase|trash|discard|purge|get rid of)\s+(?:(?:me|us|the|a|an|my|this|that|these|those|all|both|every|old|new|duplicate)\s+)*(?:(?:readings?|articles?|essays?|links?|pages?|posts?|videos?)\b|https?:\/\/|(?:rd|in)_[A-Za-z0-9])/i;
// A link, an id or a reading word names what to act on. A bare "this", "that" or "it" does so only as the
// verb's whole object ("save this", "delete it for later"): "keep it under 30 minutes" is about a reply.
const OBJECT = /\b(?:reading|article|essay|link|page|post|video)\b/i;
const WHOLE_OBJECT = /^(?:this|that|it)(?:\s+(?:one|please|now|too|again|for later|for me))*\s*[.!?]*$/i;
export const BRIEFING_WORD = /\b(?:briefings?|routines?|digest|roundup)\b/i;
// The verb governs the briefing when only plain words stand between them ("add the rust feed at example.org to the rust briefing"),
// not when a preposition or a second verb does: "start by explaining the Rust briefing".
const EXPLAINING = "explain|summari[sz]e|describe|show|tell|read|list|review|understand|check|see|look|learn|compare|analy[sz]e|discuss|outline";
const NOT_OBJECT_WORD = new RegExp(`^(?:by|how|why|what|when|whether|if|about|from|so|and|then|${EXPLAINING})$|(?<!morn|even)ing$`, "i");
// "to" asks for an explanation only before one of these verbs; "to testing and benchmarking" is a scope value.
const EXPLAINING_VERB = new RegExp(`^(?:${EXPLAINING})$`, "i");
// Only the words between the verb and the briefing's name tell what the verb governs; what follows the name is the change asked for
// ("change Rust scope to include async programming"). After the name, "by" followed by an explaining word, or "to" followed by an explaining verb, still makes the
// request an explanation: "start Rust programming by explaining ownership now".
const explains = (said: string, names: string[]): boolean => {
  const words = said.split(/\s+/).slice(1).map((word) => word.replace(/[^\w'-]/g, ""));
  const at = words.findIndex((word) => nameIn(word, names));
  const before = words.slice(0, at >= 0 ? at : words.length);
  const purpose = words.some((word, i) => (/^by$/i.test(word) && NOT_OBJECT_WORD.test(words[i + 1] ?? "")) || (/^to$/i.test(word) && EXPLAINING_VERB.test(words[i + 1] ?? "")));
  return purpose || before.some((word) => NOT_OBJECT_WORD.test(word));
};
function governsBriefing(said: string): boolean {
  const words = said.split(/\s+/).slice(1);
  const at = words.findIndex((word) => BRIEFING_WORD.test(word));
  return at >= 0 && !words.slice(0, at).some((word) => NOT_OBJECT_WORD.test(word.replace(/[^\w']/g, "")));
}
// What names a project: one of the known ones, an owner/repo, a package or library, or Go the language.
// "version" and "release" name nothing, and neither does the verb "go" ("should I go for the latest iPhone?").
const PROJECT = /\b(?:jdk|java|golang|rust|spring|boot|claude|codex|grok|node|python|npm|crate|maven)\b|\b[\w.-]+\/[\w.-]+\b|\bgo\s+(?:version|release|language|toolchain|\d+\.\d+)\b|\b(?:version|release)s? of go\b|\b(?:version|release)s? of (?!(?:it|this|that|the|them|those|these|my|our|your)\b)[\w.-]+/i;
const GO = /\bGo\b(?!\s+(?:for|to|ahead|on|with|back|get|and|at|out|home|easy)\b)/;
// A lookup's subject may also be a package or library the person names: "the advisory" or
// "that CVE" names nothing, so it is a question about what was said before.
const NAMED_PROJECT = /\b(?!(?:the|this|that|a|an|any|which|what|every|each)\b)[\w.-]+\s+(?:crate|package|library|module|gem)\b|\b(?:advisor(?:y|ies)|cves?|changelog|release notes|vulnerabilit(?:y|ies))\s+(?:for|of|in)\s+(?!(?:this|that|it|these|those|the (?:digest|briefing|roundup))\b)[\w.-]/i;

const nameIn = (text: string, names: string[]) => names.some((name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, "")}(?![\\w-])`, "i").test(text));

// `names` are the briefings' own names, so "move Rust to 8am" is an action though it never says "briefing".
// A name alone is a briefing when a verb that changes one has it as its whole object ("pause rust",
// "turn on rust") or comes with a time or schedule: "write a Go function" and "start a Go project" are about the language.
const NAME_VERBS = /^(?:move|change|set|add|turn|switch|send|run|reschedule|pause|resume|stop|start|enable|disable|rename|remove|cancel)\b/i;
const SCHEDULE = /\boff\b|\bon\s*[.!?]?$|\b(?:source|scope|prompt|covering)\b|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)\b|\b\d{1,2}:\d\d\b|\b(?:now|daily|weekly|every|weekdays?|weekends?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/i;
const namesProject = (text: string) => NAMED_PROJECT.test(text) || PROJECT.test(text) || GO.test(text);

const FILLER = /^(?:(?:me|the|my|a|an)\s+)+/i;

// "pause rust" and "send me Go" have a briefing's name as their whole object; "start a Go project" does not.
function onlyName(said: string, names: string[]): boolean {
  const object = said.replace(NAME_VERBS, "").trim().replace(/^(?:on|off)\s+/i, "").replace(FILLER, "").replace(/\s+(?:briefing|routine|digest|now|please)\b[.!?]*/gi, "").replace(/[.!?]+$/, "").trim();
  return names.some((name) => object.toLowerCase() === name.toLowerCase());
}

const plain = (text: string) => text.replace(/[\u2018\u2019]/g, "'");

// A request for a scheduled message: a repeating time or a time of day, and a verb that asks for something to be sent or kept. A question
// about what a digest said never has both: "give me more detail on the second item" names no time.
const WEEKDAY_WORD = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?s?";
const REPEATING = new RegExp(`\\b(?:every|each)\\s+(?:day|morning|afternoon|evening|night|weekday|weekend|week|month|${WEEKDAY_WORD})\\b|\\b(?:daily|weekly|everyday|weekdays|weekends)\\b|\\bon\\s+${WEEKDAY_WORD}\\b`, "i");
const AT_A_TIME = /\bat\s+\d{1,2}(?::\d\d)?\s*(?:am|pm|a\.m\.|p\.m\.)?(?!\w)/i;
const ASKS_TO_SEND = /\b(?:send|give|tell|text|message|ping|remind|brief|set up|setup|create|make|schedule|start|i want|i need|i'?d like|i would like|have)\b/i;
const SCHEDULED_THING = /\b(?:digest|briefing|routine|roundup|summary|reminder|update|rundown|report|me)\b/i;
const QUESTION_START = /^(?:what|what's|whats|who|when|where|why|how|is|are|was|were|does|do|did|has|have|can|will|which)\b/i;
function asksForSchedule(said: string): boolean {
  if (QUESTION_START.test(said)) return false;
  const when = REPEATING.test(said) || (AT_A_TIME.test(said) && BRIEFING_WORD.test(said));
  return when && ASKS_TO_SEND.test(said) && SCHEDULED_THING.test(said);
}

// A change to what a routine reads: a verb that adds, drops or swaps a calendar, a place or a team, with the routine named by its name or as
// "the routine", "the briefing" or "the digest". "to", "from", "in" and the like put the routine after the thing changed ("remove the Pirates from the morning routine").
const EDIT_VERBS = /^(?:also\s+)?(?:add|include|follow|unfollow|drop|remove|stop following|stop reading|stop including|use|switch|replace|fix|change|update|swap|put)\b/i;
const NAMES_A_ROUTINE_AFTER = /\b(?:to|from|in|into|on|for|of|with|at)\s+(?:(?:the|my|our|that|this|your)\s+)*(?:[\w-]+\s+){0,2}(?:briefings?|routines?|digests?)\b/i;
function editsWhatItReads(said: string, names: string[]): boolean {
  if (!EDIT_VERBS.test(said) || QUESTION_START.test(said)) return false;
  const after = NAMES_A_ROUTINE_AFTER.test(said) || nameIn(said, names);
  const object = said.split(/\s+/).slice(1, 6).some((word) => BRIEFING_WORD.test(word) || nameIn(word, names));
  return after || object;
}

export function asksToAct(text: string, names: string[]): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (ACTS_ON.test(said) || (OBJECT_VERBS.test(said) && WHOLE_OBJECT.test(said.replace(OBJECT_VERBS, "").trim()))) return true;
  if (BRIEFING_VERBS.test(said) && governsBriefing(said)) return true;
  if (asksForSchedule(said) || editsWhatItReads(said, names)) return true;
  const object = BRIEFING_OBJECT.exec(said);
  // Nobody creates a briefing that exists, so whatever follows is its description: "create a briefing that covers Kubernetes".
  if (object && (/^create\b/i.test(said) || OBJECT_TAIL.test(object[1]!) || SCHEDULE.test(object[1]!))) return true;
  if (!NAME_VERBS.test(said)) return false;
  return !explains(said, names) && (onlyName(said, names) || (nameIn(said, names) && SCHEDULE.test(said)));
}

// What asks for a lookup: a project's version, notes, advisories or whether a release is out.
const LOOKUP_WORDS = /\b(?:latest|newest|current|version|release|released|out yet|is out|release notes|changelog|advisor(?:y|ies)|cves?|vulnerabilit(?:y|ies)|what changed|what(?:'s| is| are) (?:in|new)|new in|changes in)\b/i;
// "latest TypeScript version?": one name between latest and the word version or release, for a project Tuber may not list.
const NAMED_VERSION = /\b(?:latest|newest|current)\s+(?!(?:version|release|one|ones)s?\b)[\w.-]+\s+(?:version|release)s?\b/i;
// "latest cobol?": one name after latest and nothing else.
const LATEST_NAME = /\b(?:latest|newest)\s+(?!(?:version|release)s?\b)[\w.-]+\s*[?.!]*$/i;

// Words for notes, advisories and what changed: whatever else the message names is the subject to
// look up ("what's new in React 19?", "is tokio vulnerable?"), outside a reply. When the tools have none
// the message goes on to the chat, so a rough subject costs one model call.
const NOTES_WORDS = /\b(?:release notes|changelog|advisor(?:y|ies)|cves?|vulnerabilit(?:y|ies)|vulnerable|what changed|what(?:'s| is| are) (?:in|new)|new in|changes in)\b/i;
// "that vulnerability", "the changelog" and "it" name what was said before, not a subject.
const REFERS_BACK = /\b(?:the|this|that|these|those|its?)\s+(?:release notes|changelog|advisor(?:y|ies)|cves?|vulnerabilit(?:y|ies))\b/i;
const hasNotesSubject = (said: string): boolean => NOTES_WORDS.test(said) && !REFERS_BACK.test(said) && terms(said.replace(new RegExp(NOTES_WORDS.source, "gi"), " ")).length > 0;

// A recognized request for a project's version, notes or advisories.
// In a reply, "latest model" is about what was replied to, so only a named project or version counts.
function asksToLookUp(text: string, replying = false): boolean {
  const said = plain(text).trim().replace(POLITE, "");
  if (!replying && hasNotesSubject(said)) return true;
  return LOOKUP_WORDS.test(said) && (namesProject(said) || NAMED_VERSION.test(said) || (!replying && LATEST_NAME.test(said)));
}

// What asks for a fact that changes: the weather, a score, the news, whether a service is down, a price,
// anything "right now" or "latest", or an explicit request to search. The words are rough on purpose, as the
// route rules above are: a message sorted the wrong way is answered by the chat, which says what it cannot check.
const QUESTION = /^(?:what|what's|whats|who|when|where|why|how|is|are|was|were|does|do|did|has|have|can|will|any|which|show|tell|give)\b|\?\s*$/i;
const CREATIVE = /^(?:write|draft|compose|translate|summari[sz]e|rewrite|explain|code|implement|fix|debug|refactor|generate)\b/i;
// Subjects that are about now whenever they are asked about, and subjects that are about now only with a time beside them:
// "what is the weather in Boston?" is a lookup, "at what temperature does water boil?" is not, and "what time does the
// Louvre close today?" is one because of "today".
const LIVE_TOPIC = /\b(?:weather|forecast|scores?|standings|who (?:won|is winning|scored)|did (?:the )?[\w. ]{2,30} (?:win|lose|play)|news|headlines?|breaking|outage|status page|exchange rate|stock price|share price|election results?|kick-?off|(?:current|live|spot|latest) (?:price|rate|value|level|cost)s?|(?:bitcoin|btc|ethereum|gold|silver|oil) price|price of (?:bitcoin|btc|ethereum|eth|gold|silver|oil))\b/i;
const SOFT_TOPIC = /\b(?:temperature|rain(?:ing)?|snow(?:ing)?|incident|fixtures?|(?:game|match|race|fight)(?: result)?)\b/i;
const TIME_ANCHOR = /\b(?:today|tonight|tomorrow|yesterday|last night|right now|currently|at the moment|as of now|this (?:morning|afternoon|evening|week|weekend)|still|latest|newest|up to date)\b/i;
// "why does it rain" and "how does a forecast work" ask for an explanation, which stays with the chat.
const EXPLAINER = /^(?:why|how (?:do|does|did)|what causes|explain|define|what (?:is|are|does) (?:a|an)\b|what does .{1,40} mean|what(?:'s| is| are) the (?:difference|meaning|definition|origin|history|purpose)\b|(?:what|how) .{0,30}\bdifference between\b)/i;
// A place named after "in": what makes "the temperature in Boston" a question about now.
const PLACE = /\b(?:in|near|around)\s+(?!(?:general|winter|summer|spring|autumn|fall|theory|the (?:past|winter|summer|spring|autumn|fall))\b)[\w'-]{3,}/i;
// What is about the owner is not public: "what should I eat today?" or "when does my flight leave?".
const PERSONAL = /\b(?:i|i'm|i'll|my|we|our)\b/i;
const CURRENT_FACT = new RegExp(`${LIVE_TOPIC.source}|${SOFT_TOPIC.source}`, "i");
const IS_DOWN = /\b(?:is|are|was|were)\b.{1,40}\b(?:down|up|working|resolved|fixed|back up|unavailable|degraded)\b/i;
const EXPLICIT_SEARCH = /\b(?:search (?:the )?(?:web|online|internet|for)|look (?:it|that|this|them)? ?up online|google (?:it|that|this|for)|find (?:me )?(?:an? |the )?(?:official |new |current |working |replacement )+(?:link|page|site|url|feed|address)|official (?:link|page|site|feed))\b/i;

export function asksForCurrent(raw: string, replying = false): boolean {
  const said = plain(raw).trim().replace(POLITE, "");
  // What is about the owner is not public, however it is asked; the chat says what it cannot check.
  if (PERSONAL.test(said)) return false;
  if (CREATIVE.test(said) && !EXPLICIT_SEARCH.test(said)) return false;
  if (EXPLICIT_SEARCH.test(said)) return true;
  if (BRIEFING_WORD.test(said) || READING_OR_LINK.test(said)) return false;
  // In a reply "now" and "still" are about what was replied to, so a reply needs a fact that changes.
  if (replying && !CURRENT_FACT.test(said) && !IS_DOWN.test(said)) return false;
  const asking = QUESTION.test(said);
  const anchored = TIME_ANCHOR.test(said);
  if (asking && LIVE_TOPIC.test(said) && (anchored || !EXPLAINER.test(said))) return true;
  if (asking && SOFT_TOPIC.test(said) && (anchored || PLACE.test(said)) && !EXPLAINER.test(said)) return true;
  // "is it fixed now?" names nothing: only after a lookup, which gives it a topic, is it a question to search.
  if (IS_DOWN.test(said) && asking && terms(said).length >= 2) return true;
  // A time word with a subject of its own: "what time does the Louvre close today?", but not "what day is it today?".
  return asking && anchored && !EXPLAINER.test(said) && terms(said.replace(new RegExp(`${TIME_ANCHOR.source}|\\b(?:day|date|time|week|month|year)\\b`, "gi"), " ")).length >= 1;
}

// A question about what happened with a topic over the last 30 days: the time must be named, so "what's new with Rust" stays a
// chat or a lookup. Whatever else is left, once the question's own frame is taken away, is the topic.
const LAST_30 = /\b(?:(?:in|over|during|for|within)\s+)?(?:the\s+)?(?:last|past|previous)\s+(?:30|thirty)\s+days\b|\b(?:(?:in|over|during|for|within)\s+)?(?:the\s+)?(?:last|past|previous)\s+month\b|\bthis\s+past\s+month\b/gi;
const LAST_30_ASK = /^(?:what|what's|whats|who|how|has|have|did|any|anything|tell|give|show|catch|recap|summari[sz]e|news|updates?|research|find)\b|\?\s*$/i;
// The frame of such a question; a word here is never part of a topic.
const FRAME = new Set("what whats happened happen happening happens going been news anything everything latest recent recently lately catch recap summarize summarise summary update updates research find look looked far since".split(" "));
const WHATS_NEW = /\bwhat(?:'s|s| is| has been| have been)?\s+new\b/gi;

export function last30Topic(raw: string): string | undefined {
  const said = plain(raw).trim().replace(POLITE, "");
  if (!LAST_30_ASK.test(said) || !new RegExp(LAST_30.source, "i").test(said)) return undefined;
  const words = said.replace(LAST_30, " ").replace(WHATS_NEW, " ").split(/\s+/).map((word) => word.replace(/^[?.!,;:]+|[?.!,;:]+$/g, "")).filter(Boolean);
  return words.filter((word) => !FRAME.has(word.toLowerCase().replace(/'s$/, "s"))).join(" ");
}

// A request for the replacement of a source that failed: "find the official link for the Rust feed", "where did it move".
const REPLACEMENT = /\b(?:(?:official|new|working|replacement)\s+(?:link|page|site|url|feed|address)|replacement|replace|moved|(?:find|get)\b.*\b(?:link|feed|address))\b/i;
export const asksForReplacement = (raw: string): boolean => REPLACEMENT.test(plain(raw));

// Whether a message is one for a public lookup: it asks about something that changes, or it is a bare follow-up
// ("is it fixed now?") to the exchange just before it, whose lookup left `topic`.
export const asksForLookup = (raw: string, replying: boolean, topic: string | undefined): boolean => asksForCurrent(raw, replying) || (topic !== undefined && isFollowUp(raw));

export const BROWSE_CAPABILITY = /^\s*(?:can|do) you (?:browse|search|look up)(?:\s+(?:the )?(?:web|internet|online))?\s*[?.!]*\s*$/i;

export function isOperational(raw: string, names: string[] = [], replying = false): boolean {
  const text = plain(raw);
  if (asksToAct(text, names)) return true;
  // Asking what a briefing said is a conversation, though it says "advisory", a version or a link.
  if (BRIEFING_WORD.test(text)) return false;
  // In a reply only a lookup asked for in words is one: "what's the latest model?" is about what was replied to.
  if (replying) return asksToLookUp(text, true);
  return READING_OR_LINK.test(text) || /\binbox\b/i.test(text) || asksToLookUp(text);
}

// Whether the tool route may be given the tools that change something: only a request to act, in words. A message that only
// looks something up or mentions a link or an inbox item (a version, notes, advisories, a public question) gets the tools that read, so a model that is led astray has no
// saving, deleting, briefing or running tool to call.
export function mayAct(raw: string, names: string[] = []): boolean {
  return asksToAct(plain(raw), names);
}

// Part of the check set's version: every rule with its flags and the code that applies
// them, so a change to what routes where, or in what order, must be qualified again.
export const ROUTE_POLICY = [
  ...[QUESTION, CREATIVE, LIVE_TOPIC, SOFT_TOPIC, TIME_ANCHOR, EXPLAINER, PLACE, PERSONAL, CURRENT_FACT, IS_DOWN, EXPLICIT_SEARCH, READING_OR_LINK, ACTS_ON, REPEATING, AT_A_TIME, ASKS_TO_SEND, SCHEDULED_THING, QUESTION_START, EDIT_VERBS, NAMES_A_ROUTINE_AFTER, NOT_OBJECT_WORD, EXPLAINING_VERB, POLITE, BRIEFING_VERBS, BRIEFING_OBJECT, OBJECT_VERBS, OBJECT, BRIEFING_WORD, PROJECT, GO, NAMED_PROJECT, NAME_VERBS, SCHEDULE, FILLER, WHOLE_OBJECT, OBJECT_TAIL, LOOKUP_WORDS, NAMED_VERSION, LATEST_NAME, NOTES_WORDS, REFERS_BACK, REPLACEMENT, BROWSE_CAPABILITY].map(String),
  String(terms), [...STOP].sort().join(" "),
  ...[LAST_30, LAST_30_ASK, WHATS_NEW].map(String), [...FRAME].sort().join(" "), ...[last30Topic].map(String),
  ...[asksForSchedule, editsWhatItReads, explains, governsBriefing, nameIn, onlyName, namesProject, hasNotesSubject, plain, asksToAct, asksToLookUp, isOperational, mayAct, asksForCurrent, asksForLookup, isFollowUp].map(String),
].join("\n");
