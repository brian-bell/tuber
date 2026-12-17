// Takes the videos the owner saved to one YouTube playlist into reading-lite.
// YouTube's API cannot read Watch Later, so the playlist is one of their own.
// A video leaves it only once its transcript is staged or already saved.
import { formatImport, markdownLink, type Importer } from "./importer.js";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { reasonOf, reasonText, Tally, type SweepResult } from "./record.js";

export const PLAYLIST_TITLE = "Tuber";

const API = "https://www.googleapis.com/youtube/v3";

// A JSON call to a Google API as the signed-in owner. A removal is answered
// with no body, which the caller has to accept.
export interface GoogleCalls {
  call<T>(url: string, init?: { method?: string; body?: unknown }): Promise<T>;
}

export interface VideoSweepDeps {
  google: GoogleCalls;
  importer: Pick<Importer, "importYouTube">;
  ledger: Ledger;
  playlistTitle?: string;
}

interface Page<T> {
  items?: T[];
  nextPageToken?: string;
}

interface Playlist {
  id: string;
  snippet: { title: string };
}

interface Saved {
  // Names the entry in the playlist, which is what gets removed.
  id: string;
  snippet: { title: string };
  contentDetails: { videoId: string };
}

async function all<T>(google: GoogleCalls, resource: string, query: Record<string, string>): Promise<T[]> {
  const items: T[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ ...query, maxResults: "50", ...(pageToken ? { pageToken } : {}) });
    const page = await google.call<Page<T>>(`${API}/${resource}?${params}`);
    items.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return items;
}

async function findPlaylist(google: GoogleCalls, title: string): Promise<string | undefined> {
  const playlists = await all<Playlist>(google, "playlists", { part: "snippet", mine: "true" });
  return playlists.find((playlist) => playlist.snippet.title.trim().toLowerCase() === title.toLowerCase())?.id;
}

// Returns a line for each thing that changed or newly failed; none means silence.
export async function sweepVideos(deps: VideoSweepDeps, tally = new Tally()): Promise<SweepResult> {
  const { google, importer, ledger } = deps;
  const title = deps.playlistTitle ?? PLAYLIST_TITLE;
  const playlistId = await findPlaylist(google, title);
  if (!playlistId) {
    await google.call(`${API}/playlists?part=snippet,status`, {
      method: "POST",
      body: { snippet: { title }, status: { privacyStatus: "private" } },
    });
    return {
      lines: [`I made a private YouTube playlist named "${title}". Save videos to it and I import them at noon.`],
      counts: { "playlist-made": 1 },
      status: [`Made the private playlist "${title}"`],
    };
  }

  const lines: string[] = [];
  // Read whole before any removal, which would shift the pages.
  const saved = await all<Saved>(google, "playlistItems", { part: "snippet,contentDetails", playlistId });
  for (const item of saved) {
    const { videoId } = item.contentDetails;
    const video = markdownLink(item.snippet.title, `https://www.youtube.com/watch?v=${videoId}`);
    // The same trouble at the next sweep is not news.
    const before = ledger.video(videoId);
    const report = (trouble: string, line: string) => {
      if (before !== trouble) lines.push(line);
      ledger.recordVideo(videoId, trouble);
    };

    const imported = await importer.importYouTube(videoId);
    if (imported.outcome === "no-transcript") {
      tally.add("no-transcript", `No transcript, left in the playlist: ${video}`);
      report(imported.outcome, `No transcript, so it stays in your playlist: ${video}`);
      continue;
    }
    if (imported.outcome === "temporary-failure") {
      tally.add("temporary-failure", `Not imported yet, left in the playlist: ${video} (${reasonText(imported.reason)})`);
      report(imported.outcome, `Could not import yet, so it stays in your playlist: ${video} (${imported.reason})`);
      continue;
    }
    // Whether reading-lite already had it is told apart, so a status never says an
    // import happened when it did not.
    const fresh = !imported.result.existing;
    const did = fresh ? "Staged" : "Already saved";
    try {
      await google.call(`${API}/playlistItems?${new URLSearchParams({ id: item.id })}`, { method: "DELETE" });
      lines.push(formatImport(imported.result));
      ledger.recordVideo(videoId, "removed");
      tally.add(fresh ? "imported" : "already-saved", `${did} and removed from the playlist: ${video}`);
    } catch (err) {
      // The import happened and is counted as one; the failed removal is counted beside it.
      tally.count(fresh ? "imported" : "already-saved");
      tally.add("not-removed", `${did}, but removing it from the playlist failed: ${video} (${reasonOf(err)})`);
      report(
        "not-removed",
        `${formatImport(imported.result)}\nIt is still in your playlist, because removing it failed: ${errorText(err)}`,
      );
    }
  }
  return { lines, counts: tally.counts, status: tally.status };
}
