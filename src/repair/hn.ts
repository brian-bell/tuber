import { htmlToMarkdown, type Article } from "./extract.js";
import { hnItemId } from "./pick.js";

export const ALGOLIA_URL = "https://hn.algolia.com/api/v1/items";
export const FIREBASE_URL = "https://hacker-news.firebaseio.com/v0/item";

// One request per comment on Firebase, so a huge thread is cut short and says so.
const MAX_FIREBASE_ITEMS = 500;

interface Item {
  author?: string;
  title?: string;
  url?: string;
  text?: string;
  children: Item[];
}

type Raw = Record<string, unknown>;

async function getJson(fetchImpl: typeof fetch, url: string): Promise<Raw | null> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as unknown;
  return body && typeof body === "object" ? (body as Raw) : null;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function item(raw: Raw, author: string | undefined, children: Item[]): Item {
  const title = text(raw.title);
  const url = text(raw.url);
  const body = text(raw.text);
  return {
    ...(author ? { author } : {}),
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    ...(body ? { text: body } : {}),
    children,
  };
}

function fromAlgolia(raw: Raw): Item {
  const children = Array.isArray(raw.children) ? (raw.children as Raw[]) : [];
  return item(raw, text(raw.author), children.map(fromAlgolia));
}

async function fromFirebase(fetchImpl: typeof fetch, id: string): Promise<{ root: Item; cut: boolean }> {
  let left = MAX_FIREBASE_ITEMS;
  let cut = false;
  const read = async (itemId: string): Promise<Item | null> => {
    if (left-- <= 0) {
      cut = true;
      return null;
    }
    const raw = await getJson(fetchImpl, `${FIREBASE_URL}/${itemId}.json`);
    if (!raw) return null;
    const kids = Array.isArray(raw.kids) ? (raw.kids as number[]) : [];
    const children: Item[] = [];
    // In turn, so that the limit keeps whole conversations from the top.
    for (const kid of kids) {
      const child = await read(String(kid));
      if (child) children.push(child);
    }
    const gone = raw.deleted === true || raw.dead === true;
    return item(gone ? {} : raw, gone ? undefined : text(raw.by), children);
  };
  const root = await read(id);
  if (!root) throw new Error("there is no such item");
  return { root, cut };
}

function comments(items: Item[], depth: number): string[] {
  return items.flatMap((comment) => {
    const quote = "> ".repeat(depth);
    const own = comment.text
      ? [`**${comment.author ?? "someone"}**:\n\n${htmlToMarkdown(comment.text)}`.replace(/^/gm, quote).trimEnd()]
      : [];
    return [...own, ...comments(comment.children, depth + 1)];
  });
}

function markdown(root: Item): Article {
  const parts = [
    ...(root.author ? [`Posted by ${root.author} on Hacker News.`] : []),
    ...(root.url ? [`Link: ${root.url}`] : []),
    ...(root.text ? [htmlToMarkdown(root.text)] : []),
  ];
  const thread = comments(root.children, 0);
  if (thread.length) parts.push("## Comments", ...thread);
  if (!root.text && thread.length === 0) throw new Error("the item has no text and no comments");
  return { markdown: parts.join("\n\n"), ...(root.title ? { title: root.title } : {}) };
}

export async function fetchHn(address: string, fetchImpl: typeof fetch = fetch): Promise<Article> {
  const id = hnItemId(new URL(address));
  if (!id) throw new Error("not a Hacker News item");
  let algolia: string;
  try {
    const raw = await getJson(fetchImpl, `${ALGOLIA_URL}/${id}`);
    if (!raw) throw new Error("an empty answer");
    return markdown(fromAlgolia(raw));
  } catch (err) {
    algolia = err instanceof Error ? err.message : String(err);
  }
  try {
    const { root, cut } = await fromFirebase(fetchImpl, id);
    const article = markdown(root);
    if (cut) article.markdown += "\n\n[Truncated: the thread has more comments than were fetched.]";
    return article;
  } catch (err) {
    throw new Error(`Algolia said ${algolia}, and Firebase ${err instanceof Error ? err.message : String(err)}`);
  }
}
