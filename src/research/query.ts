// Search words come from the chooser or the established current-question rules and pass code's privacy checks.
// A follow-up may use a previously stored public subject; a transcript, briefing, link, id or secret never reaches search.
import { terms } from "../chat/context.js";

export const MAX_QUERY_CHARS = 200;
// The most words any one search may hold, whoever wrote them.
export const MAX_QUERY_WORDS = 12;

const KEY = /\b[A-Za-z0-9_-]{24,}\b/;

const PRIVATE: [RegExp, string][] = [
  [/https?:\/\/|\bwww\.|\b[a-z0-9-]+\.[a-z]{2,}\/\S/i, "a web address"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}\b|\blocalhost\b|\b[a-z0-9-]+\.(?:local|internal|lan|home|corp|intranet)\b/i, "a network address"],
  [/(?:^|\s)(?:~|\.{1,2})?\/[\w.-]+\/[\w./-]+|\b[A-Za-z]:\\/, "a file path"],
  [/[^\s@]+@[^\s@]+\.[^\s@]+/, "an email address"],
  [/\b(?:rd|in|ch|msg|tok|sk|pk)_[A-Za-z0-9]{3,}/i, "a reading or inbox id"],
  [KEY, "something that looks like a key"],
  [/\d[\d\s().-]{8,}\d/, "a long number"],
  [/\b(?:my|mine|our|ours|myself|i'm|i've|i'll)\b|\bI\b/, "something about you"],
  [/\b(?:password|passcode|passphrase|api key|token|credential|private key|secret|my (?:home )?address|my (?:account|ssn)|social security)\b/i, "something private"],
];

export type Query = { query: string } | { refused: string };

export function privateQueryReason(text: string): string | undefined {
  return PRIVATE.find(([pattern]) => pattern.test(text))?.[1];
}

// The chooser can remove personal phrasing, but a message with an identifier or credential never reaches search.
export function privateMessageReason(text: string): string | undefined {
  return PRIVATE.filter(([, what]) => what !== "something about you").find(([pattern]) => pattern.test(text))?.[1];
}

// An address without https:// is not opened as a link, so the way to have that page read is said with the refusal.
export function notSearched(reason: string, said: string): string {
  const link = reason === "a web address" && !/https:\/\//i.test(said) ? " To have that page read, ask again with its full link, starting with https://." : "";
  return `Your message has ${reason} in it, so I did not send it to a search.${link}`;
}

// Stops at the separators of a web address, so "medium.com/@name" and "react@18.2.0" are not taken for mailboxes.
const LINK_EMAIL = /[^\s@/?#&=:]+@[^\s@/?#&=:]+\.[a-z]{2,}/i;
// Lower case only, unlike PRIVATE's: an address often holds a title, and "In_Rainbows" is not an id.
const LINK_ID = /\b(?:rd|in|ch|msg|tok|sk|pk)_[A-Za-z0-9]{3,}/;
const LINK_SECRET = /[?&#][^=&#]*(?:key|token|secret|password|passcode|passphrase|credential|signature)=[^&#]/i;

// What the owner's link holds that keeps its message from being searched; the page itself is opened either way. A long article
// title in the path reads like a key, so keys are looked for only in the name=value part after ? or #.
export function privateLinkReason(link: string): string | undefined {
  const said = link.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  if (LINK_EMAIL.test(said)) return "an email address";
  if (LINK_ID.test(said)) return "a reading or inbox id";
  const values = /[?#][^?#=]*=.*/s.exec(said)?.[0] ?? "";
  return KEY.test(values) || LINK_SECRET.test(values) ? "something that looks like a key" : undefined;
}

export function chosenQuery(text: string): Query {
  const said = text.replace(/\s+/g, " ").trim();
  const reason = privateQueryReason(said);
  if (reason) return { refused: `The proposed search contains ${reason}, so I did not send it.` };
  if (!said || said.length > MAX_QUERY_CHARS || said.split(/\s+/).length > MAX_QUERY_WORDS) return { refused: "The proposed search was not a short public query, so I did not send it." };
  return { query: said };
}

// Words that give the reason for a question or who it is for: context about the owner that no search needs.
const CONTEXT = /\b(?:because|since|so that|in case|asking for|on behalf of|for a friend|for someone|for a client)\b/i;
// A public question is a subject and a few search words; more than this carries context that cannot be told from the subject.
export const MAX_QUERY_TERMS = 6;
// "for", "with", "to", "from", "about" or "by" before anything but a time word says who the question is for or about, which a
// search cannot tell from a public subject, in any casing: "is github down for dana whitfield?". A place follows in, at or near.
const FOR_WHOM = /\b(?:for|with|to|from|about|by)\s+(?!(?:today|tonight|tomorrow|yesterday|now|the (?:week|weekend|day)|this|next|last|a (?:week|day|while))\b)\S/i;
// The words a question about something that changes is made of. Whatever is left is its subject (a place, a team, a service); a
// question with more than SUBJECT_TERMS of those, outside a place, cannot be told from a name and is asked again.
const QUESTION_WORDS = new Set(
  "weather forecast temperature rain raining snow snowing score scores standings won win wins lose lost play played news headlines headline breaking outage status page incident incidents game match race fight result results price prices rate rates value level cost current currently live latest newest today tonight tomorrow yesterday last night week weekend morning afternoon evening down up back working broken open closed available happening again ok okay ongoing continuing persisting affected active still yet fixed resolved update updated changed official feed link search web find version release released notes advisories advisory kickoff fixtures fixture time close closes opens right moment".split(" "),
);
export const SUBJECT_TERMS = 2;
const PLACE_TERMS = /\b(?:in|at|near|around)\s+([^?.!]+)/i;
// The words of the subject must be one run of at most SUBJECT_TERMS ("manchester united"), not scattered among the question's own
// words ("github down dana"): a name that stands apart from the subject is context about the owner.
function subjectTooLoose(said: string): boolean {
  const place = PLACE_TERMS.exec(said);
  const unknown = (text: string) => terms(text).filter((word) => !QUESTION_WORDS.has(word));
  const runs: number[] = [];
  const seen = new Set<string>();
  let run = 0;
  for (const word of (place ? said.slice(0, place.index) : said).split(/[^\p{L}\p{N}'._-]+/u).filter(Boolean)) {
    if (unknown(word).length > 0) {
      if (!seen.has(word.toLowerCase())) run++;
      seen.add(word.toLowerCase());
    } else if (run > 0) {
      runs.push(run);
      run = 0;
    }
  }
  if (run > 0) runs.push(run);
  // A place after in, at or near may be a few words ("new york city").
  return runs.length > 1 || (runs[0] ?? 0) > SUBJECT_TERMS || (place ? unknown(place[1]!).length > 3 : false);
}
const ASK_AGAIN = "Ask again with only the public subject in a few words, such as a place, a team or a service's name.";

// What is sent is never the owner's wording: it is the content words of the one question (and of the topic it follows up or the
// site a replacement is for), at most MAX_QUERY_TERMS of the owner's own. A question that holds more is refused, not trimmed.
export function publicQuery(text: string, extra: string[] = []): Query {
  const said = text.replace(/\s+/g, " ").trim();
  for (const [pattern, what] of PRIVATE) if (pattern.test(said)) return { refused: `Your message has ${what} in it, so I did not send it to a search. Ask again with only public words, such as a place, a team or a service's name.` };
  const own = terms(said);
  if (own.length === 0) return { refused: "There is nothing there I can look up." };
  if (own.length > MAX_QUERY_TERMS || CONTEXT.test(said) || FOR_WHOM.test(said) || subjectTooLoose(said)) return { refused: `That has more in it than a search needs, and I cannot tell the subject from the rest, so I did not send it. ${ASK_AGAIN}` };
  // The owner's own words are always sent whole: a stored subject too long to go with them loses its last words instead.
  const subject = extra.flatMap(terms);
  const joined = () => [...new Set([...subject, ...own])];
  while (subject.length > 0 && (joined().length > MAX_QUERY_WORDS || joined().join(" ").length > MAX_QUERY_CHARS)) subject.pop();
  return { query: joined().join(" ").slice(0, MAX_QUERY_CHARS).trim() };
}

// What a 30-day question sends out: the PRIVATE patterns above, then the topic's own content words, at most MAX_QUERY_TERMS of them.
// Unlike a current question it is a topic and not a sentence, so the context and subject rules do not apply; a topic with more
// words than that is cut, never sent as written.
export function publicTopic(text: string): Query {
  const said = text.replace(/\s+/g, " ").trim();
  for (const [pattern, what] of PRIVATE) if (pattern.test(said)) return { refused: `Your topic has ${what} in it, so I did not send it anywhere. Ask again with only public words, such as a product, a team or a place.` };
  const own = terms(said).slice(0, MAX_QUERY_TERMS);
  if (own.length === 0) return { refused: "There is no topic there I can look up." };
  return { query: own.join(" ").slice(0, MAX_QUERY_CHARS).trim() };
}

// A question about this moment, whose answer a forecast or an old page cannot be. Tonight, today and tomorrow ask for a forecast or a schedule, and are not this. Carried to the reader beside the terms that were sent.
// "the current forecast" is still a request for a forecast.
export const asksForForecast = (text: string): boolean => /\b(?:forecast|tomorrow|kick-?off|schedule|fixtures?|will|going to)\b/i.test(text);
export const asksForNow = (text: string): boolean => /\b(?:right now|currently|at the moment|as of now|current|now)\b/i.test(text) && !asksForForecast(text);

// "is it fixed now?" names nothing by itself: after a lookup it is about that lookup's topic.
const FOLLOW = /\b(?:still|yet|now|fixed|resolved|update|updated|anymore|tomorrow|tonight|today|latest|newer|changed)\b/i;

// It is one only when it names nothing else: "weather in Paris tomorrow?" has its own subject and is searched as it stands.
const STATE = /\b(?:down|up|back|working|broken|open|closed|available|happening|again|ok|okay|ongoing|continuing|persisting|affected|active)\b/i;
export const isFollowUp = (text: string): boolean => FOLLOW.test(text) && terms(text.replace(new RegExp(`${FOLLOW.source}|${STATE.source}`, "gi"), " ")).length === 0;

export function withTopic(text: string, topic: string | undefined): string {
  return topic && isFollowUp(text) ? `${topic} ${text}` : text;
}

// Part of the check set's version: the words that decide what may be sent and what a follow-up is, with the code that applies them.
export const QUERY_POLICY = [...PRIVATE.map(([pattern, what]) => `${pattern}${what}`), String(FOLLOW), String(STATE), String(MAX_QUERY_CHARS), String(MAX_QUERY_WORDS), String(asksForNow), String(asksForForecast), String(MAX_QUERY_TERMS), String(CONTEXT), String(FOR_WHOM), String([...QUESTION_WORDS]), String(SUBJECT_TERMS), String(PLACE_TERMS), String(subjectTooLoose), String(publicQuery), String(privateQueryReason), String(privateMessageReason), String(LINK_EMAIL), String(LINK_ID), String(LINK_SECRET), String(privateLinkReason), String(chosenQuery), String(isFollowUp), String(withTopic), String(publicTopic)].join("\n");
