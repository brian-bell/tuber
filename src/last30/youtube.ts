// YouTube for a 30-day question, through the Data API as the owner's own Google sign-in (the one the saved-video sweep
// uses; its permission covers search, video statistics and comments). One search for videos published in the window,
// their view counts, and the top comments of the most viewed few. Transcripts are not read. Tuber's own code holds the
// sign-in; the 30-day engine never does.
import { GoogleError } from "../google.js";
import type { GoogleCalls } from "../videos.js";
import { DAY_MS, LAST30_LIMITS } from "./limits.js";
import type { Found, SourceNote } from "./types.js";

const API = "https://www.googleapis.com/youtube/v3";

interface Searched {
  items?: { id?: { videoId?: string } }[];
}
interface Videos {
  items?: { id: string; snippet?: { title?: string; channelTitle?: string; publishedAt?: string }; statistics?: { viewCount?: string } }[];
}
interface Comments {
  items?: { snippet?: { topLevelComment?: { snippet?: { textDisplay?: string; likeCount?: number } } } }[];
}

const plain = (text: string, max: number) => text.replace(/<[^>]*>/g, " ").replace(/&(?:amp|quot|#39|lt|gt);/g, (entity) => ({ "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">" })[entity] ?? entity).replace(/\s+/g, " ").trim().slice(0, max);

export function whyNotReached(err: unknown): string {
  if (err instanceof GoogleError) {
    if (err.status === 403 && /quota/i.test(err.message)) return "its daily quota is used";
    return `Google answered HTTP ${err.status}`;
  }
  return err instanceof Error ? err.message.slice(0, 120) : "no answer";
}

export async function readYouTube(topic: string, now: number, google: GoogleCalls | undefined): Promise<{ found: Found[]; note: SourceNote }> {
  if (!google) return { found: [], note: { source: "youtube", state: "not-reached", count: 0, why: "no Google sign-in" } };
  try {
    const after = new Date(now - LAST30_LIMITS.windowDays * DAY_MS).toISOString();
    const search = await google.call<Searched>(`${API}/search?${new URLSearchParams({ part: "snippet", type: "video", q: topic, publishedAfter: after, order: "relevance", maxResults: String(LAST30_LIMITS.youtubeItems) })}`);
    const ids = [...new Set((search.items ?? []).flatMap((entry) => (entry.id?.videoId ? [entry.id.videoId] : [])))];
    if (ids.length === 0) return { found: [], note: { source: "youtube", state: "empty", count: 0 } };
    const videos = await google.call<Videos>(`${API}/videos?${new URLSearchParams({ part: "snippet,statistics", id: ids.join(","), maxResults: String(ids.length) })}`);
    const rows = (videos.items ?? []).flatMap((video) => {
      const date = video.snippet?.publishedAt ? Date.parse(video.snippet.publishedAt) : NaN;
      const title = plain(video.snippet?.title ?? "", 200);
      if (!title || !Number.isFinite(date) || date > now + DAY_MS || date < now - LAST30_LIMITS.windowDays * DAY_MS) return [];
      const views = Number(video.statistics?.viewCount);
      return [{ id: video.id, title, date, channel: plain(video.snippet?.channelTitle ?? "", 80), views: Number.isFinite(views) ? views : undefined }];
    });
    rows.sort((a, b) => (b.views ?? -1) - (a.views ?? -1));
    const found: Found[] = [];
    for (const [rank, row] of rows.entries()) {
      let said = "";
      if (rank < LAST30_LIMITS.commentedVideos) {
        // Comments may be off for a video, which is a 403; the video is still an item.
        const comments = await google.call<Comments>(`${API}/commentThreads?${new URLSearchParams({ part: "snippet", videoId: row.id, order: "relevance", maxResults: String(LAST30_LIMITS.commentsPerVideo), textFormat: "plainText" })}`).catch(() => ({}) as Comments);
        const tops = (comments.items ?? []).flatMap((entry) => {
          const comment = entry.snippet?.topLevelComment?.snippet;
          return comment?.textDisplay ? [`"${plain(comment.textDisplay, 160)}"${typeof comment.likeCount === "number" ? ` (${comment.likeCount.toLocaleString("en-US")} likes)` : ""}`] : [];
        });
        if (tops.length > 0) said = ` Top comments: ${tops.join(" ")}`;
      }
      found.push({
        source: "youtube",
        title: row.title,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(row.id)}`,
        date: new Date(row.date).toISOString(),
        text: `${row.channel ? `Channel: ${row.channel}. ` : ""}${row.views === undefined ? "" : `${row.views.toLocaleString("en-US")} views.`}${said}`.trim(),
        rank: -rank,
      });
    }
    return { found, note: { source: "youtube", state: found.length > 0 ? "read" : "empty", count: found.length } };
  } catch (err) {
    return { found: [], note: { source: "youtube", state: "not-reached", count: 0, why: whyNotReached(err) } };
  }
}
