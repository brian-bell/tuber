// YouTube transcripts: the video's own captions, read by yt-dlp on this machine,
// or by a public Invidious instance when yt-dlp cannot.

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorText, log } from "../log.js";
import { clock, NoTranscript, oneLine, type Document } from "./document.js";
import type { Run } from "./run.js";
import { USER_AGENT } from "./web.js";

export interface YouTubeDeps {
  run: Run;
  toolsDir: string;
  invidiousUrls: string[];
  fetch?: typeof fetch;
}

interface Info {
  title?: string;
  channel?: string;
  uploader?: string;
  upload_date?: string;
  duration?: number;
  language?: string | null;
  live_status?: string;
  chapters?: { start_time: number; title: string }[] | null;
  subtitles?: Record<string, unknown> | null;
  automatic_captions?: Record<string, unknown> | null;
  formats?: { language?: string | null; language_preference?: number | null }[] | null;
}

export interface Track {
  language: string;
  auto: boolean;
}

const base = (language: string) => language.split("-")[0]!.toLowerCase();

// yt-dlp's language_preference for the audio track YouTube calls the original.
const ORIGINAL_AUDIO = 10;

// The video's own language first, as written by a person, then as YouTube heard
// it. A machine translation of captions is not a transcript and is never taken.
//
// A video YouTube dubbed into other languages lists what it heard in every dub,
// each marked -orig like the original's. yt-dlp's language is then no guide: it
// labels a format whose audio track YouTube did not name with the first of
// those YouTube lists. Only its mark on the original audio track is kept, and
// without that mark the English track is taken.
export function chooseTrack(info: Info): Track | null {
  const manual = Object.keys(info.subtitles ?? {}).filter((language) => language !== "live_chat");
  const auto = Object.keys(info.automatic_captions ?? {});
  const heard = auto.filter((language) => language.endsWith("-orig"));
  const heardIn = (language: string) => heard.find((h) => h === `${language}-orig`) ?? heard.find((h) => base(h) === base(language));
  const language = heard.length > 1 ? info.formats?.find((format) => format.language_preference === ORIGINAL_AUDIO)?.language : info.language;
  const original = (language ? heardIn(language) : undefined) ?? heardIn("en") ?? heard[0];
  const spoken = language ?? original?.replace(/-orig$/, "");
  const written = (language: string) => manual.find((m) => m === language) ?? manual.find((m) => base(m) === base(language));
  const own = spoken ? written(spoken) : undefined;
  if (own) return { language: own, auto: false };
  const asr = original ?? auto.find((language) => language === spoken);
  if (asr) return { language: asr, auto: true };
  const other = written("en") ?? manual[0];
  return other ? { language: other, auto: false } : null;
}

export interface Cue {
  start: number;
  lines: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', "#39": "'", lrm: "", rlm: "" };

export function parseVtt(vtt: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of vtt.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const timing = lines.findIndex((line) => line.includes("-->"));
    const time = timing < 0 ? null : /(?:(\d+):)?(\d\d):(\d\d)\.\d{3}/.exec(lines[timing]!);
    if (!time) continue;
    const text = lines
      .slice(timing + 1)
      .map((line) =>
        line
          .replace(/<[^>]*>/g, "")
          .replace(/&(amp|lt|gt|nbsp|quot|#39|lrm|rlm);/g, (_, name: string) => ENTITIES[name]!)
          .trim(),
      )
      .filter(Boolean);
    if (text.length) cues.push({ start: Number(time[1] ?? 0) * 3600 + Number(time[2]) * 60 + Number(time[3]), lines: text });
  }
  return cues;
}

const PARAGRAPH_SECONDS = 30;
const PARAGRAPH_CHARS = 600;

export function transcriptMarkdown(cues: Cue[], auto: boolean, chapters: { start_time: number; title: string }[] = []): string {
  const parts: string[] = [];
  let words: string[] = [];
  let began = 0;
  let previous = "";
  let chapter = 0;
  const flush = () => {
    if (words.length) parts.push(`[${clock(began)}] ${words.join(" ")}`);
    words = [];
  };
  for (const cue of cues) {
    while (chapter < chapters.length && cue.start >= Math.floor(chapters[chapter]!.start_time)) {
      flush();
      parts.push(`## ${chapters[chapter++]!.title}`);
    }
    for (const line of cue.lines) {
      // Auto captions roll: each cue shows the last line again above the new one.
      if (auto && line === previous) continue;
      previous = line;
      const length = words.join(" ").length;
      if (words.length && (cue.start - began >= PARAGRAPH_SECONDS || length >= PARAGRAPH_CHARS)) {
        if (/[.?!…]["')\]]?$/.test(words.at(-1)!) || cue.start - began >= 2 * PARAGRAPH_SECONDS || length >= 2 * PARAGRAPH_CHARS) flush();
      }
      if (!words.length) began = cue.start;
      words.push(line);
    }
  }
  flush();
  return parts.join("\n\n");
}

interface Video {
  id: string;
  title: string;
  channel: string | undefined;
  published: string | undefined;
  seconds: number | undefined;
}

function videoDocument(video: Video, track: Track, cues: Cue[], chapters: { start_time: number; title: string }[], via: string): Document {
  const source = `${track.auto ? "auto-generated captions" : "captions"} (${track.language.replace(/-orig$/, "")})${via}`;
  const facts = [video.channel, video.published, video.seconds ? clock(video.seconds) : undefined].filter(Boolean).join(" · ");
  const header = [facts, `https://www.youtube.com/watch?v=${video.id}`].filter(Boolean).join("  \n");
  return {
    title: oneLine(video.title, 200),
    markdown: `${header}\n\n> Transcript from the video's ${source}.\n\n${transcriptMarkdown(cues, track.auto, chapters)}\n`,
    gist: [video.channel, video.seconds ? clock(video.seconds) : undefined, `transcript from ${track.auto ? "auto-generated " : ""}captions`]
      .filter(Boolean)
      .join(" · "),
    notices: [],
  };
}

async function fromYtDlp(id: string, deps: YouTubeDeps, dir: string): Promise<Document> {
  const local = join(deps.toolsDir, "yt-dlp");
  const command = existsSync(local) ? local : "yt-dlp";
  const deno = join(deps.toolsDir, "deno");
  const common = [
    "--ignore-config",
    "--no-cache-dir",
    "--no-playlist",
    "--skip-download",
    ...(existsSync(deno) ? ["--js-runtimes", `deno:${deno}`] : []),
  ];
  const json = await deps.run(command, [...common, "--dump-single-json", "--", `https://www.youtube.com/watch?v=${id}`], {
    cwd: dir,
    timeoutMs: 120_000,
  });
  const info = JSON.parse(json) as Info;
  if (["is_live", "is_upcoming", "post_live"].includes(info.live_status ?? "")) {
    throw new Error("the stream has not finished, or its captions are not ready yet");
  }
  const track = chooseTrack(info);
  if (!track) throw new NoTranscript("this video has no captions, so there is no transcript");
  await writeFile(join(dir, "info.json"), json);
  await deps.run(
    command,
    [
      ...common,
      "--load-info-json",
      "info.json",
      track.auto ? "--write-auto-subs" : "--write-subs",
      "--sub-langs",
      track.language,
      "--sub-format",
      "vtt",
      "--output",
      "captions",
    ],
    { cwd: dir, timeoutMs: 120_000 },
  );
  const file = (await readdir(dir)).find((name) => name.startsWith("captions.") && name.endsWith(".vtt"));
  const cues = file ? parseVtt(await readFile(join(dir, file), "utf8")) : [];
  if (!cues.length) throw new Error("yt-dlp listed captions and returned none");
  const published = info.upload_date?.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
  const video = { id, title: info.title ?? id, channel: info.channel ?? info.uploader, published, seconds: info.duration };
  return videoDocument(video, track, cues, info.chapters ?? [], "");
}

interface InvidiousCaption {
  label: string;
  languageCode: string;
  url?: string;
}

// Invidious names no spoken language; an auto-generated track shows it. A dubbed
// video has one for every dub, and Invidious does not say which is the original,
// so English is taken among them.
export function chooseInvidious(captions: InvidiousCaption[]): InvidiousCaption | null {
  const isAuto = (caption: InvidiousCaption) => /auto-generated/i.test(caption.label);
  const manual = captions.filter((caption) => !isAuto(caption));
  const heard = captions.filter(isAuto);
  const auto = heard.find((caption) => base(caption.languageCode) === "en") ?? heard[0];
  const written = (language: string) => manual.find((caption) => base(caption.languageCode) === base(language));
  return (auto ? (written(auto.languageCode) ?? auto) : (written("en") ?? manual[0])) ?? null;
}

async function fromInvidious(instance: string, id: string, send: typeof fetch): Promise<Document | null> {
  const get = async (url: string) => {
    const res = await send(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };
  const list = (await (await get(`${instance}/api/v1/captions/${id}`)).json()) as { captions?: InvidiousCaption[] };
  const caption = chooseInvidious(list.captions ?? []);
  if (!caption) return null;
  const vtt = await (await get(`${instance}/api/v1/captions/${id}?label=${encodeURIComponent(caption.label)}`)).text();
  const cues = parseVtt(vtt);
  if (!cues.length) throw new Error("returned no captions");
  // YouTube's own embed endpoint names the video; without it the id has to do.
  const about = (await get(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`)
    .then((res) => res.json())
    .catch(() => ({}))) as { title?: string; author_name?: string };
  const video = { id, title: about.title ?? `YouTube video ${id}`, channel: about.author_name, published: undefined, seconds: undefined };
  const track = { language: caption.languageCode, auto: /auto-generated/i.test(caption.label) };
  return videoDocument(video, track, cues, [], `, via ${new URL(instance).hostname}`);
}

export async function youtubeDocument(id: string, deps: YouTubeDeps): Promise<Document> {
  const dir = await mkdtemp(join(tmpdir(), "tuber-youtube-"));
  let failure: unknown;
  try {
    return await fromYtDlp(id, deps, dir);
  } catch (err) {
    failure = err;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  log(`yt-dlp gave no transcript for ${id}: ${errorText(failure)}`);
  for (const instance of deps.invidiousUrls) {
    try {
      const document = await fromInvidious(instance, id, deps.fetch ?? fetch);
      if (document) return document;
    } catch (err) {
      log(`${instance} gave no transcript for ${id}: ${errorText(err)}`);
    }
  }
  // An instance with nothing to list proves nothing; only yt-dlp's own reading
  // of the video says there is no transcript.
  throw failure;
}
