// X posts, threads and articles as FixTweet (api.fxtwitter.com) returns them.

import { clock, oneLine, type Document } from "./document.js";
import { USER_AGENT } from "./web.js";

interface Author {
  screen_name?: string;
  name?: string;
}

interface Format {
  container?: string | null;
  bitrate?: number | null;
  url?: string;
}

interface Video {
  type?: string;
  url?: string;
  duration?: number;
  formats?: Format[];
}

interface Block {
  type?: string;
  text?: string;
  entityRanges?: { key: number; offset: number; length: number }[];
}

interface Entity {
  type?: string;
  data?: { url?: string; markdown?: string; tweetId?: string; mediaItems?: { mediaId?: string }[] };
}

interface Article {
  title?: string;
  preview_text?: string;
  content?: { blocks?: Block[]; entityMap?: { key: string; value: Entity }[] | Record<string, Entity> };
  media_entities?: { media_id?: string; media_info?: { original_img_url?: string } }[];
}

export interface Post {
  type?: string;
  id?: string;
  url?: string;
  text?: string;
  created_at?: string;
  author?: Author;
  media?: { photos?: { url?: string; altText?: string }[]; videos?: Video[] };
  quote?: Post & { message?: string };
  article?: Article;
  poll?: { choices?: { label?: string; percentage?: number }[]; total_votes?: number };
  community_note?: { text?: string } | null;
}

export interface Thread {
  status: Post;
  posts: Post[];
}

// Each round may add a page of the thread; a thread longer than this is far past
// what the inbox holds.
const MAX_ROUNDS = 10;

async function conversation(id: string, send: typeof fetch): Promise<Thread> {
  const res = await send(`https://api.fxtwitter.com/2/thread/${id}`, {
    headers: { "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(60_000),
  });
  const body = (await res.json().catch(() => null)) as { code?: number; status?: Post; thread?: Post[] | null } | null;
  const status = body?.status;
  if (!res.ok || !status || status.type === "tombstone" || !status.author) {
    const code = body?.code ?? res.status;
    const why = code === 404 ? "it does not exist or is not public" : `HTTP ${code}`;
    throw new Error(`FixTweet could not read the post (${why})`);
  }
  const posts = (body?.thread ?? []).filter((post) => post.type !== "tombstone" && post.author);
  return { status, posts: posts.some((post) => post.id === status.id) ? posts : [status] };
}

// Asked from a long thread's first post, FixTweet stops part way down it; asked
// again from the last post it gave, it carries on.
export async function fetchThread(id: string, send: typeof fetch = fetch): Promise<Thread> {
  const { status, posts } = await conversation(id, send);
  let asked = id;
  for (let round = 1; round < MAX_ROUNDS; round++) {
    const last = posts.at(-1)!;
    if (posts.length < 2 || !last.id || last.id === asked) break;
    asked = last.id;
    const next = (await conversation(asked, send)).posts;
    const at = next.findIndex((post) => post.id === asked);
    const more = at < 0 ? [] : next.slice(at + 1).filter((post) => !posts.some((have) => have.id === post.id));
    if (!more.length) break;
    posts.push(...more);
  }
  return { status, posts };
}

// A video a post or its quote carries. GIFs hold no captions worth reading.
export interface VideoRef {
  url: string;
  seconds: number;
}

// The sharpest variant up to 720p's usual bitrate: captions stay legible and the
// mini PC does not decode more than it needs.
const MAX_BITRATE = 2_500_000;

function videoUrl(video: Video): string | undefined {
  const mp4 = (video.formats ?? [])
    .filter((format) => format.container === "mp4" && format.url)
    .sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
  const fitting = mp4.filter((format) => (format.bitrate ?? 0) <= MAX_BITRATE).pop();
  return (fitting ?? mp4[0])?.url ?? video.url;
}

export function videosOf(thread: Thread): VideoRef[] {
  const seen = new Map<string, VideoRef>();
  for (const post of thread.posts.flatMap((post) => [post, ...(post.quote ? [post.quote] : [])])) {
    for (const video of post.media?.videos ?? []) {
      const url = video.type === "gif" ? undefined : videoUrl(video);
      if (url) seen.set(url, { url, seconds: video.duration ?? 0 });
    }
  }
  return [...seen.values()];
}

// Single newlines are line breaks in a post and nothing in Markdown.
function prose(text: string): string {
  return text.trim().replace(/([^\n])\n(?!\n)/g, "$1  \n");
}

function quoted(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function day(createdAt: string | undefined): string | undefined {
  const time = Date.parse(createdAt ?? "");
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().slice(0, 10);
}

const handle = (post: Post) => `@${post.author?.screen_name ?? "unknown"}`;

function entities(article: Article): Map<string, Entity> {
  const map = article.content?.entityMap ?? {};
  if (Array.isArray(map)) return new Map(map.map((entry) => [String(entry.key), entry.value]));
  return new Map(Object.entries(map));
}

const PREFIXES: Record<string, string> = {
  "header-one": "## ",
  "header-two": "### ",
  "header-three": "#### ",
  "unordered-list-item": "- ",
  "ordered-list-item": "1. ",
  blockquote: "> ",
};

export function articleMarkdown(article: Article): string {
  const known = entities(article);
  const images = new Map((article.media_entities ?? []).map((media) => [media.media_id, media.media_info?.original_img_url]));
  const parts: { text: string; list: boolean }[] = [];
  for (const block of article.content?.blocks ?? []) {
    let text = block.text ?? "";
    if (block.type === "atomic") {
      for (const range of block.entityRanges ?? []) {
        const entity = known.get(String(range.key));
        const data = entity?.data ?? {};
        if (data.markdown) parts.push({ text: data.markdown.trim(), list: false });
        if (data.url) parts.push({ text: data.url, list: false });
        if (data.tweetId) parts.push({ text: `https://x.com/i/status/${data.tweetId}`, list: false });
        for (const item of data.mediaItems ?? []) {
          const url = images.get(item.mediaId);
          if (url) parts.push({ text: `![image](${url})`, list: false });
        }
      }
      continue;
    }
    // From the end, so earlier offsets still hold.
    for (const range of [...(block.entityRanges ?? [])].sort((a, b) => b.offset - a.offset)) {
      const url = known.get(String(range.key))?.data?.url;
      if (!url) continue;
      const end = range.offset + range.length;
      text = `${text.slice(0, range.offset)}[${text.slice(range.offset, end)}](${url})${text.slice(end)}`;
    }
    if (!text.trim()) continue;
    if (block.type === "code-block") parts.push({ text: `\`\`\`\n${text}\n\`\`\``, list: false });
    else parts.push({ text: `${PREFIXES[block.type ?? ""] ?? ""}${text}`, list: block.type?.endsWith("list-item") ?? false });
  }
  return parts.map((part, i) => (i === 0 ? "" : part.list && parts[i - 1]!.list ? "\n" : "\n\n") + part.text).join("");
}

function postMarkdown(post: Post): string {
  const parts: string[] = [];
  // A post that only carries an article has the article's own link as its text.
  if (post.text?.trim() && !(post.article && /^https:\/\/t\.co\/\S+$/.test(post.text.trim()))) parts.push(prose(post.text));
  if (post.article) {
    if (post.article.title) parts.push(`## ${post.article.title}`);
    parts.push(articleMarkdown(post.article));
  }
  for (const photo of post.media?.photos ?? []) {
    if (photo.url) parts.push(`![${oneLine(photo.altText ?? "image", 500).replace(/[\[\]]/g, "")}](${photo.url})`);
  }
  for (const video of post.media?.videos ?? []) {
    const url = videoUrl(video);
    if (url) parts.push(`[${video.type === "gif" ? "GIF" : `Video (${clock(video.duration ?? 0)})`}](${url})`);
  }
  if (post.poll?.choices?.length) {
    const votes = post.poll.total_votes === undefined ? "" : ` (${post.poll.total_votes} votes)`;
    parts.push([`Poll${votes}:`, "", ...post.poll.choices.map((choice) => `- ${choice.label}: ${choice.percentage}%`)].join("\n"));
  }
  if (post.quote) {
    const quote = post.quote;
    parts.push(
      quote.type === "tombstone"
        ? quoted(`Quoted post unavailable${quote.message ? `: ${quote.message}` : ""}.`)
        : quoted(`Quoting ${quote.author?.name ?? handle(quote)} (${handle(quote)}), ${quote.url}:\n\n${postMarkdown(quote)}`),
    );
  }
  if (post.community_note?.text) parts.push(quoted(`Community note: ${prose(post.community_note.text)}`));
  return parts.join("\n\n");
}

export function threadDocument(thread: Thread): Document {
  const { status, posts } = thread;
  const first = posts[0]!;
  const author = status.author!;
  const who = `${author.name ?? handle(status)} (${handle(status)})`;
  const own = posts.filter((post) => post.author?.screen_name === author.screen_name);
  const opening = status.article?.preview_text || own.find((post) => post.text?.trim())?.text || "";
  const title = status.article?.title || (opening.trim() ? `${handle(status)}: ${oneLine(opening, 80)}` : `Post by ${who}`);
  const body = posts.map((post) => {
    // Another account's post is named, so its words are not read as the author's.
    const name = post.author?.screen_name === author.screen_name ? "" : `**${handle(post)}:**\n\n`;
    return name + postMarkdown(post);
  });
  const posted = day(first.created_at);
  const header = [`${who} on X${posted ? `, ${posted}` : ""}`, status.url ?? ""].filter(Boolean).join("  \n");
  return {
    title: oneLine(title, 200),
    markdown: `${header}\n\n${body.join("\n\n---\n\n")}\n`,
    ...(opening.trim() ? { gist: oneLine(opening, 160) } : {}),
    notices: [],
  };
}
