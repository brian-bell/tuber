import type { Article } from "./extract.js";

// reading-lite refuses a staged message over this many bytes, counted as the JSON
// of its three fields (INBOX_STAGE_BUDGET_BYTES there).
export const STAGE_LIMIT_BYTES = 128_000 - 1024;
export const TRUNCATED = "\n\n[Truncated: the source is longer than reading-lite's inbox allows.]";

export function fitToInbox(sourceUrl: string, article: Article): Article {
  const size = (markdown: string) =>
    Buffer.byteLength(JSON.stringify({ source_url: sourceUrl, title: article.title, markdown }));
  if (size(article.markdown) <= STAGE_LIMIT_BYTES) return article;
  // Whole characters, so no half of one is left at the cut.
  const characters = [...article.markdown];
  let keep = 0;
  for (let high = characters.length; keep < high; ) {
    const middle = Math.ceil((keep + high) / 2);
    if (size(characters.slice(0, middle).join("") + TRUNCATED) <= STAGE_LIMIT_BYTES) keep = middle;
    else high = middle - 1;
  }
  return { ...article, markdown: characters.slice(0, keep).join("") + TRUNCATED };
}
