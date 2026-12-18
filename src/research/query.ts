// What leaves this machine to a search provider: public words only, chosen by code from the
// owner's one message and, for a follow-up, the topic of an earlier lookup (itself a query that
// was public when it was sent). Never a transcript, a briefing, a link, an id or a secret.
import { terms } from "../chat/context.js";
import { TOPIC_MARK } from "./limits.js";

export const MAX_QUERY_CHARS = 200;

const PRIVATE: [RegExp, string][] = [
  [/https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|org|net|io|dev|ai)\/\S/i, "a web address"],
  [/[^\s@]+@[^\s@]+\.[^\s@]+/, "an email address"],
  [/\b(?:rd|in)_[A-Za-z0-9]{4,}/, "a reading or inbox id"],
  [/\b[A-Za-z0-9_-]{24,}\b/, "something that looks like a key"],
  [/\d[\d\s().-]{8,}\d/, "a long number"],
  [/\b(?:password|passcode|api key|secret|my (?:home )?address|my (?:account|ssn)|social security)\b/i, "something private"],
];

export type Query = { query: string } | { refused: string };

export function publicQuery(text: string): Query {
  const said = text.replace(/\s+/g, " ").trim();
  for (const [pattern, what] of PRIVATE) if (pattern.test(said)) return { refused: `Your message has ${what} in it, so I did not send it to a search. Ask again with only public words, such as a place, a team or a service's name.` };
  if (terms(said).length === 0) return { refused: "There is nothing there I can look up." };
  if (said.length <= MAX_QUERY_CHARS) return { query: said };
  const cut = said.slice(0, MAX_QUERY_CHARS);
  return { query: cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).trim() };
}

// "is it fixed now?" names nothing by itself: after a lookup it is about that lookup's topic.
const FOLLOW = /\b(?:still|yet|now|fixed|resolved|update|updated|anymore|tomorrow|tonight|today|latest|newer|changed)\b/i;

export const isFollowUp = (text: string): boolean => terms(text).length <= 4 && FOLLOW.test(text);

export function withTopic(text: string, topic: string | undefined): string {
  return topic && isFollowUp(text) ? `${topic} ${text}` : text;
}

// The topic of the newest lookup the conversation holds, read from the facts it left.
export function topicOf(replies: string[]): string | undefined {
  for (const reply of [...replies].reverse()) {
    const found = new RegExp(`${TOPIC_MARK} "([^"\\n]+)"`).exec(reply);
    if (found) return found[1];
  }
  return undefined;
}
