import type { Fetch } from "./browser.js";
import type { Article } from "./extract.js";
import { discourseTopic } from "./pick.js";

// A raw page holds 100 posts; an empty one is past the end.
const MAX_PAGES = 20;

// The topic's posts as their authors wrote them, or null when the address does
// not answer the way a Discourse forum does.
export async function fetchDiscourse(address: string, fetchPage: Fetch): Promise<Article | null> {
  const topic = discourseTopic(new URL(address));
  if (!topic) return null;
  const pages: string[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const answer = await fetchPage(`${topic.base}/raw/${topic.id}?page=${page}`);
    if (answer.status !== 200 || answer.contentType !== "text/plain") {
      if (page === 1) return null;
      // Part of a topic must not pass for the whole of it.
      throw new Error(`the forum stopped answering at page ${page} (HTTP ${answer.status})`);
    }
    const text = answer.body.trim();
    if (!text) break;
    pages.push(text);
  }
  return pages.length ? { markdown: pages.join("\n\n") } : null;
}
