import assert from "node:assert/strict";
import { test } from "node:test";
import { NoTranscript } from "../src/sources/document.js";
import { chooseInvidious, chooseTrack, youtubeDocument, type YouTubeDeps } from "../src/sources/youtube.js";
import { failing, fixture, web, ytDlp } from "./sources.js";

// Intent: the agent's spec, "YouTube transcripts by yt-dlp with Deno,
// Invidious as fallback, never invented". The recordings are yt-dlp's and
// Invidious's answers for public videos, cut to the parts that are read.

const INSTANCE = "https://invidious.example.net";
const oembed = JSON.stringify({ title: "Me at the zoo", author_name: "jawed" });

function deps(run: YouTubeDeps["run"], routes: Record<string, string> = {}): YouTubeDeps {
  return { run, toolsDir: "/nonexistent", invidiousUrls: [INSTANCE], fetch: web(routes).fetch };
}

test("auto-generated captions in the spoken language are read once through", async () => {
  const { run, ran } = ytDlp("youtube-nasa-info.json", "youtube-nasa.en-orig.vtt");
  const { title, markdown, gist } = await youtubeDocument("9Hghkv-ti3w", deps(run));

  assert.equal(title, "Astronaut Jessica Watkins Answers Kentucky Student Questions - Aug. 22, 2022");
  assert.equal(gist, "NASA Video · 21:42 · transcript from auto-generated captions");
  assert.deepEqual(ran[1]!.slice(ran[1]!.indexOf("--write-auto-subs")), [
    "--write-auto-subs", "--sub-langs", "en-orig", "--sub-format", "vtt", "--output", "captions",
  ]);
  // Each rolling line once, with no timing tags left in it.
  assert.match(
    markdown,
    /> Transcript from the video's auto-generated captions \(en\)\.\n\n## Opening and voice check\n\n\[0:34\] Station, this is Houston\. Are you ready for the event\? Station is ready for the event\. Houston ACR, this is Mission Control Houston\. Please call station for a voice check\. Station, /,
  );
});

test("a person's captions are preferred, and chapters head their parts", async () => {
  // A video that has both in the language spoken, as YouTube lists them.
  const listed = { "en": [], "de-DE": [], "ja": [] };
  assert.deepEqual(chooseTrack({ language: "en", subtitles: listed, automatic_captions: { "en-orig": [], "en": [] } }), {
    language: "en",
    auto: false,
  });

  const { run, ran } = ytDlp("youtube-zoo-info.json", "youtube-zoo.en.vtt");
  const { markdown } = await youtubeDocument("jNQXAC9IVRw", deps(run));

  assert.ok(ran[1]!.includes("--write-subs"));
  assert.match(markdown, /## Intro\n\n\[0:01\] All right, so here we are, in front of the elephants\n\n## The cool thing\n\n\[0:05\] the cool thing/);
});

test("a machine translation is never taken for the transcript", () => {
  assert.deepEqual(chooseTrack({ language: "es", automatic_captions: { en: [], "es-orig": [], es: [] } }), {
    language: "es-orig",
    auto: true,
  });
  assert.equal(chooseTrack({ language: "es", automatic_captions: { en: [], de: [] } }), null);
});

// Intent: an English video that YouTube dubbed into nineteen languages was staged
// with the Bengali transcript of one dub; the transcript of its own English is
// wanted. The recording is that video's.
test("a dubbed video is read in its original language, not its first dub's", async () => {
  const { run, ran } = ytDlp("youtube-dubbed-info.json", "youtube-dubbed.en-orig.vtt");
  const { markdown } = await youtubeDocument("0F5zG1RQ4Ig", deps(run));

  assert.equal(ran[1]![ran[1]!.indexOf("--sub-langs") + 1], "en-orig");
  assert.match(
    markdown,
    /> Transcript from the video's auto-generated captions \(en\)\.\n\n\[0:00\] There's a new apparent trend where people who get way too into the AI /,
  );
});

test("for a dubbed video only yt-dlp's mark on the original audio names its language", () => {
  const info = JSON.parse(fixture("youtube-dubbed-info.json"));
  const formats: { format_id: string; language: string; language_preference: number }[] = info.formats;
  const english = { language: "en-orig", auto: true };
  // A format whose audio track YouTube did not name gets the first dub's
  // language, and yt-dlp reports that language when it picks such a format.
  const firstDub = formats.find((format) => format.format_id === "18")!.language;

  assert.deepEqual(chooseTrack({ ...info, language: firstDub }), english);
  const unmarked = formats.filter((format) => format.language_preference !== 10);
  assert.deepEqual(chooseTrack({ ...info, language: firstDub, formats: unmarked }), english);
});

test("Invidious, which does not name the original, gives a dubbed video's English", () => {
  const { captions } = JSON.parse(fixture("invidious-dubbed-captions.json"));

  assert.equal(chooseInvidious(captions)?.label, "English (auto-generated)");
});

test("when yt-dlp fails, Invidious gives the transcript and says where it came from", async () => {
  const { title, markdown } = await youtubeDocument(
    "jNQXAC9IVRw",
    deps(failing("yt-dlp failed: Sign in to confirm you're not a bot"), {
      "label=English": fixture("youtube-zoo.en.vtt"),
      "/api/v1/captions/jNQXAC9IVRw": fixture("invidious-zoo-captions.json"),
      "youtube.com/oembed": oembed,
    }),
  );

  assert.equal(title, "Me at the zoo");
  assert.match(markdown, /captions \(en\), via invidious\.example\.net\./);
  assert.match(markdown, /in front of the elephants/);
});

test("a video yt-dlp read and found uncaptioned has no transcript", async () => {
  const run: YouTubeDeps["run"] = async () => JSON.stringify({ title: "Silent", subtitles: {}, automatic_captions: {} });

  await assert.rejects(youtubeDocument("jNQXAC9IVRw", deps(run)), NoTranscript);
});

test("when yt-dlp fails, an instance with nothing does not prove there is no transcript", async () => {
  const reading = youtubeDocument("jNQXAC9IVRw", deps(failing("yt-dlp failed: HTTP Error 429"), { "/api/v1/captions/": '{"captions":[]}' }));

  await assert.rejects(reading, (err: Error) => !(err instanceof NoTranscript) && /HTTP Error 429/.test(err.message));
});
