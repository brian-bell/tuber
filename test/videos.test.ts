import assert from "node:assert/strict";
import { test } from "node:test";
import { GoogleAuth } from "../src/google.js";
import { Importer } from "../src/importer.js";
import { Fetchers } from "../src/sources/index.js";
import type { Run } from "../src/sources/run.js";
import { PLAYLIST_TITLE, sweepVideos } from "../src/videos.js";
import { FakeYouTube, ledger, Library } from "./fakes.js";
import { failing, ytDlp } from "./sources.js";

// Intent: the agent's spec, "Saved videos: noon New York time, YouTube Data API.
// Only videos with a real transcript are imported and removed."

const NASA = "9Hghkv-ti3w";
const NASA_TITLE = "Astronaut Jessica Watkins Answers Kentucky Student Questions - Aug. 22, 2022";
const ZOO = "jNQXAC9IVRw";
const NASA_LINK = `[${NASA_TITLE}](https://www.youtube.com/watch?v=${NASA})`;

const captioned = () => ytDlp("youtube-nasa-info.json", "youtube-nasa.en-orig.vtt").run;
const uncaptioned: Run = async () => JSON.stringify({ title: "Me at the zoo", subtitles: {}, automatic_captions: {} });

function setup(run: Run) {
  const youtube = new FakeYouTube();
  const library = new Library();
  const notes = ledger();
  const sources = new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => "no model", run });
  const importer = new Importer(library, notes, { baseUrl: "https://readinglite.ai", sources });
  return { youtube, library, sweep: () => sweepVideos({ google: youtube, importer, ledger: notes }) };
}

test("a video with a transcript is staged, then removed from the playlist", async () => {
  const { youtube, library, sweep } = setup(captioned());
  youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  youtube.save("Music", ZOO, "Me at the zoo");

  const { lines } = await sweep();

  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.startsWith(`[${NASA_TITLE}](https://readinglite.ai/inbox/in_new1) (staged in your inbox`), lines[0]);
  assert.match(library.staged.get("in_new1")!, /Station, this is Houston\./);
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), []);
  assert.deepEqual(youtube.videos("Music"), [ZOO]);
});

// Intent: the status records count each run by what happened to each video.
test("a run counts its videos by what happened to each", async () => {
  const made = setup(captioned());
  assert.deepEqual((await made.sweep()).counts, { "playlist-made": 1 });
  made.youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  assert.deepEqual((await made.sweep()).counts, { imported: 1 });

  const bare = setup(uncaptioned);
  bare.youtube.save(PLAYLIST_TITLE, ZOO, "Me at the zoo");
  assert.deepEqual((await bare.sweep()).counts, { "no-transcript": 1 });
  // The same trouble again adds no line, and is still counted.
  const again = await bare.sweep();
  assert.deepEqual([again.lines, again.counts], [[], { "no-transcript": 1 }]);

  const stuck = setup(captioned());
  stuck.youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  stuck.youtube.refuseRemoval = "Google answered HTTP 503: backend error";
  const stuckRun = await stuck.sweep();
  // The import is counted beside the failed removal, not instead of it.
  assert.deepEqual(stuckRun.counts, { imported: 1, "not-removed": 1 });
  // The chat gets the reading's summary line; the record gets only the title, the link and a bounded reason.
  assert.match(stuckRun.lines[0]!, /staged in your inbox/);
  assert.deepEqual(stuckRun.status, [`Staged, but removing it from the playlist failed: ${NASA_LINK} (status 503)`]);

  const gone = setup(captioned());
  gone.youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  assert.deepEqual((await gone.sweep()).status, [`Staged and removed from the playlist: ${NASA_LINK}`]);

  // Saved again after it was imported: reading-lite already has it, so nothing was staged.
  gone.youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  const twice = await gone.sweep();
  assert.deepEqual(twice.counts, { "already-saved": 1 });
  assert.deepEqual(twice.status, [`Already saved and removed from the playlist: ${NASA_LINK}`]);
});

test("a video with no transcript stays, and is reported once", async () => {
  const { youtube, library, sweep } = setup(uncaptioned);
  youtube.save(PLAYLIST_TITLE, ZOO, "Me at the zoo");

  assert.deepEqual((await sweep()).lines, [
    `No transcript, so it stays in your playlist: [Me at the zoo](https://www.youtube.com/watch?v=${ZOO})`,
  ]);
  assert.deepEqual((await sweep()).lines, []);
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), [ZOO]);
  assert.equal(library.staged.size, 0);
});

test("a video that could not be read for now stays for the next sweep", async () => {
  const { youtube, sweep } = setup(failing("yt-dlp failed: HTTP Error 429"));
  youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);

  assert.deepEqual((await sweep()).lines, [
    `Could not import yet, so it stays in your playlist: ${NASA_LINK} (yt-dlp failed: HTTP Error 429)`,
  ]);
  assert.deepEqual((await sweep()).lines, []);
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), [NASA]);
});

test("a removal that failed is retried without staging the video again", async () => {
  const { youtube, library, sweep } = setup(captioned());
  youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  youtube.refuseRemoval = "Google answered HTTP 503: backend error";

  const [first] = (await sweep()).lines;
  assert.match(first!, /still in your playlist, because removing it failed: Google answered HTTP 503/);
  assert.deepEqual((await sweep()).lines, []);

  youtube.refuseRemoval = undefined;
  const [last] = (await sweep()).lines;
  assert.match(last!, /\(already in your inbox\)/);
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), []);
  assert.equal(library.inbox.length, 1);
});

test("every page of the playlist is swept", async () => {
  const { youtube, sweep } = setup(captioned());
  youtube.pageSize = 1;
  youtube.save("Music", "dQw4w9WgXcQ", "Never Gonna Give You Up");
  youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  youtube.save(PLAYLIST_TITLE, ZOO, "Me at the zoo");

  assert.equal((await sweep()).lines.length, 2);
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), []);
});

test("the playlist is made, private, when the owner has none", async () => {
  const { youtube, sweep } = setup(captioned());

  assert.deepEqual((await sweep()).lines, [`I made a private YouTube playlist named "Tuber". Save videos to it and I import them at noon.`]);
  assert.deepEqual(youtube.playlists.map(({ title, privacy }) => ({ title, privacy })), [{ title: "Tuber", privacy: "private" }]);
  assert.deepEqual((await sweep()).lines, []);
});

// Intent: YouTube answers a removal with 204 and no body, and the owner's one
// Google sign-in makes every call; neither may fail a sweep that worked.
test("a removal answered with no body counts as removed, through the Google sign-in", async () => {
  const { youtube, library } = setup(captioned());
  youtube.save(PLAYLIST_TITLE, NASA, NASA_TITLE);
  const asked: string[] = [];
  const send = (async (address: string, init: RequestInit = {}) => {
    const url = new URL(address);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.access", expires_in: 3599 });
    asked.push(`${init.method ?? "GET"} ${url.pathname} ${(init.headers as Record<string, string>).authorization}`);
    const answer = await youtube.call(address, { method: init.method ?? "GET" });
    return init.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(answer);
  }) as typeof fetch;
  const google = new GoogleAuth({ clientId: "123-abc", clientSecret: "GOCSPX-test-000000", refreshToken: "1//refresh" }, send);
  const sources = new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => "no model", run: captioned() });
  const notes = ledger();
  const importer = new Importer(library, notes, { baseUrl: "https://readinglite.ai", sources });

  const { lines } = await sweepVideos({ google, importer, ledger: notes });

  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!, /removing it failed/);
  assert.equal(notes.video(NASA), "removed");
  assert.deepEqual(youtube.videos(PLAYLIST_TITLE), []);
  assert.deepEqual(asked.at(-1), "DELETE /youtube/v3/playlistItems Bearer ya29.access");
});
