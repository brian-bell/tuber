// What leaves this machine to a search provider: public words only, chosen by code from the
// owner's one message and, for a follow-up, the topic of an earlier lookup (itself a query that
// was public when it was sent). Never a transcript, a briefing, a link, an id or a secret.
import { terms } from "../chat/context.js";
import { FACTS_HEADER } from "../chat/facts.js";
import { TOPIC_MARK } from "./limits.js";

export const MAX_QUERY_CHARS = 200;

const PRIVATE: [RegExp, string][] = [
  [/https?:\/\/|\bwww\.|\b[a-z0-9-]+\.[a-z]{2,}\/\S/i, "a web address"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}\b|\blocalhost\b|\b[a-z0-9-]+\.(?:local|internal|lan|home|corp|intranet)\b/i, "a network address"],
  [/(?:^|\s)(?:~|\.{1,2})?\/[\w.-]+\/[\w./-]+|\b[A-Za-z]:\\/, "a file path"],
  [/[^\s@]+@[^\s@]+\.[^\s@]+/, "an email address"],
  [/\b(?:rd|in|ch|msg|tok|sk|pk)_[A-Za-z0-9]{3,}/i, "a reading or inbox id"],
  [/\b[A-Za-z0-9_-]{24,}\b/, "something that looks like a key"],
  [/\d[\d\s().-]{8,}\d/, "a long number"],
  [/\b(?:my|mine|our|ours|myself|i'm|i've|i'll)\b|\bI\b/, "something about you"],
  [/\b(?:password|passcode|passphrase|api key|token|credential|private key|secret|my (?:home )?address|my (?:account|ssn)|social security)\b/i, "something private"],
];

export type Query = { query: string } | { refused: string };

// Words that give the reason for a question or who it is for: context about the owner that no search needs.
const CONTEXT = /\b(?:because|since|so that|in case|asking for|on behalf of|for a friend|for someone|for a client)\b/i;
// A public question is a subject and a few search words; more than this carries context that cannot be told from the subject.
export const MAX_QUERY_TERMS = 6;
const ASK_AGAIN = "Ask again with only the public subject in a few words, such as a place, a team or a service's name.";

// What is sent is never the owner's wording: it is the content words of the one question (and of the topic it follows up or the
// site a replacement is for), at most MAX_QUERY_TERMS of the owner's own. A question that holds more is refused, not trimmed.
export function publicQuery(text: string, extra: string[] = []): Query {
  const said = text.replace(/\s+/g, " ").trim();
  for (const [pattern, what] of PRIVATE) if (pattern.test(said)) return { refused: `Your message has ${what} in it, so I did not send it to a search. Ask again with only public words, such as a place, a team or a service's name.` };
  const own = terms(said);
  if (own.length === 0) return { refused: "There is nothing there I can look up." };
  if (own.length > MAX_QUERY_TERMS || CONTEXT.test(said)) return { refused: `That has more in it than a search needs, and I cannot tell the subject from the rest, so I did not send it. ${ASK_AGAIN}` };
  return { query: [...new Set([...extra.flatMap(terms), ...own])].join(" ").slice(0, MAX_QUERY_CHARS).trim() };
}

// "is it fixed now?" names nothing by itself: after a lookup it is about that lookup's topic.
const FOLLOW = /\b(?:still|yet|now|fixed|resolved|update|updated|anymore|tomorrow|tonight|today|latest|newer|changed)\b/i;

// It is one only when it names nothing else: "weather in Paris tomorrow?" has its own subject and is searched as it stands.
const STATE = /\b(?:down|up|back|working|broken|open|closed|available|happening|again|ok|okay)\b/i;
export const isFollowUp = (text: string): boolean => FOLLOW.test(text) && terms(text.replace(new RegExp(`${FOLLOW.source}|${STATE.source}`, "gi"), " ")).length === 0;

export function withTopic(text: string, topic: string | undefined): string {
  return topic && isFollowUp(text) ? `${topic} ${text}` : text;
}

// The subject a lookup left, read only from the first fact line of an exchange that code wrote as facts; a line in a
// model's own reply is prose, never a subject.
export function topicOf(replies: string[]): string | undefined {
  for (const reply of [...replies].reverse()) {
    const found = new RegExp(`^${FACTS_HEADER.replace(/[()]/g, "\\$&")}\n${TOPIC_MARK} "([^"\n]+)"`).exec(reply);
    if (found) return found[1];
  }
  return undefined;
}

// Part of the check set's version: the words that decide what may be sent and what a follow-up is, with the code that applies them.
export const QUERY_POLICY = [...PRIVATE.map(([pattern, what]) => `${pattern}${what}`), String(FOLLOW), String(STATE), String(MAX_QUERY_CHARS), String(MAX_QUERY_TERMS), String(CONTEXT), String(publicQuery), String(isFollowUp), String(withTopic), String(topicOf)].join("\n");
