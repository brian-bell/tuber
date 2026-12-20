export type SourceId = "reddit" | "hackernews" | "github" | "polymarket" | "news" | "youtube" | "x";

export const SOURCE_NAMES: Record<SourceId, string> = { reddit: "Reddit", hackernews: "Hacker News", github: "GitHub", polymarket: "Polymarket", news: "news", youtube: "YouTube", x: "X" };
export const SOURCE_ORDER: SourceId[] = ["reddit", "hackernews", "github", "polymarket", "news", "youtube", "x"];

// One thing a source returned, kept as it was said: the link is the source's own, never written by a model.
export interface Found {
  source: SourceId;
  title: string;
  url: string;
  // ISO time, always inside the window.
  date: string;
  text: string;
  // The source's own order, best first, so the cut to the writer's room keeps the most relevant.
  rank: number;
}

// What happened to one source: read with items, read with none, or not reached, and why.
export interface SourceNote {
  source: SourceId;
  state: "read" | "empty" | "not-reached" | "skipped";
  count: number;
  why?: string;
}
