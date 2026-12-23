// Captions burned into a video's picture, read from its frames by the model.
// Speech-to-text is never used: it garbles names and numbers.

import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ask } from "../model/call.js";
import type { Model } from "../model/providers.js";
import type { Run } from "./run.js";
import { USER_AGENT } from "./web.js";

export const MAX_VIDEO_SECONDS = 15 * 60;
const MAX_VIDEO_BYTES = 400 * 1024 * 1024;
// Strips of one frame each, this many to an image, this many images to a request.
const STRIPS = 10;
const IMAGES = 10;

export interface CaptionDeps {
  run: Run;
  model: Model;
  fetch?: typeof fetch;
}

export interface Band {
  top: number;
  bottom: number;
}

const LOCATE = `These are nine frames of one video, in order. Are captions of the speech burned into the picture: subtitle text that changes as people talk?
Titles, name labels, logos, watermarks, slides and on-screen interfaces are not captions.
Answer with JSON only. With captions: {"captions":true,"top":0.78,"bottom":0.95}, the top and bottom of the band that holds every caption line, as fractions of one frame's height. Without: {"captions":false}.`;

const TRANSCRIBE = `These images are the caption band cut from one video, a strip per moment, in order from top to bottom and image after image.
Transcribe the captions exactly as written. A caption stays on screen over several strips, or grows word by word: write its words once.
Write only text you can read. Never guess, complete or add words. Leave out logos, watermarks and names on screen.
Answer with the transcript as plain paragraphs and nothing else, or NONE if the strips hold no captions.`;

// The model is shown pictures and given no tools: whatever the frames say, the
// only thing it can do with them is answer with text.
async function look(model: Model, instructions: string, images: Buffer[], maxOutputTokens: number): Promise<string> {
  const request = {
    system: instructions,
    content: images.map((data) => ({ type: "image" as const, mimeType: "image/jpeg", data: data.toString("base64") })),
    maxTokens: maxOutputTokens,
  };
  // The frames are the one request that is tried a second time, inside the one deadline: a failure that
  // may pass is retried once, and a limit that ran out, a refusal or an answer from outside the checked
  // pool is not, because the same frames would meet the same answer.
  const signal = AbortSignal.timeout(3 * 60_000);
  const send = () => ask(model, { ...request, signal });
  const result = await send().catch((error: unknown) => (mayPass(error) ? send() : Promise.reject(error)));
  if (result.cutOff) throw new Error("the model's answer was cut off");
  if (result.stopReason !== "stop") throw new Error(`the model did not answer (${result.stopReason})`);
  // A refusal can reach here as a normal stop with no words; an empty answer is rejected whatever its cause, and no captions are staged.
  if (!result.text.trim()) throw new Error("the model gave no answer");
  return result.text.trim();
}

// A failure of the service that a second request may get past: not the gateway's or the checked pool's
// refusal, not a provider's content filter, and not a client error other than a timeout, a conflict or a
// rate limit. pi puts "Connection error.: " before what a failed fetch threw.
function mayPass(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Connection error\.: /, "");
  if (/^not used:|content_filter/.test(message)) return false;
  const status = /^(\d{3})\b/.exec(message)?.[1];
  return status === undefined || !status.startsWith("4") || ["408", "409", "429"].includes(status);
}

export function parseBand(answer: string): Band | null {
  const found = /\{[^{}]*\}/.exec(answer)?.[0];
  const parsed = found ? (JSON.parse(found) as { captions?: unknown; top?: unknown; bottom?: unknown }) : {};
  if (parsed.captions === false) return null;
  const { top, bottom } = parsed;
  if (parsed.captions !== true || typeof top !== "number" || typeof bottom !== "number" || !(top < bottom)) {
    throw new Error("the model did not say where the captions are");
  }
  // A second line, or a looser box than the model saw, must not be cut through.
  return { top: Math.max(0, top - 0.05), bottom: Math.min(1, bottom + 0.05) };
}

async function download(url: string, file: string, send: typeof fetch): Promise<void> {
  const res = await send(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`the video could not be downloaded (HTTP ${res.status})`);
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > MAX_VIDEO_BYTES ? new Error("the video file is too large to read") : null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), limit, createWriteStream(file));
}

// ffmpeg reads another person's file: only that file, never an address in it.
const INPUT = ["-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-i", "video.mp4"];

// A caption still on screen where one request's strips end is read again by the
// next: the words that both hold are kept once, in the later, fuller part.
function joinParts(parts: string[]): string {
  const plain = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const joined: string[] = [];
  for (const part of parts) {
    const before = joined.pop();
    if (before !== undefined) {
      const ending = [...before.matchAll(/\S+/g)];
      const opening = (part.match(/\S+/g) ?? []).map(plain);
      let shared = Math.min(ending.length, opening.length, 60);
      // Fewer than three words can repeat by chance.
      while (shared >= 3 && !ending.slice(-shared).every((word, i) => plain(word[0]) === opening[i])) shared--;
      const kept = shared >= 3 ? before.slice(0, ending.at(-shared)!.index).trimEnd() : before;
      if (kept) joined.push(kept);
    }
    joined.push(part);
  }
  return joined.join("\n\n");
}

// null: the video has no burned-in captions.
export async function readCaptions(url: string, seconds: number, deps: CaptionDeps): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "tuber-video-"));
  const ffmpeg = (args: string[]) => deps.run("ffmpeg", [...INPUT, ...args], { cwd: dir, timeoutMs: 5 * 60_000 });
  const images = async (prefix: string) =>
    Promise.all(
      (await readdir(dir))
        .filter((name) => name.startsWith(prefix))
        .sort()
        .map((name) => readFile(join(dir, name))),
    );
  try {
    await download(url, join(dir, "video.mp4"), deps.fetch ?? fetch);
    await ffmpeg(["-vf", `fps=9/${Math.max(seconds, 1)},scale=480:-2,tile=3x3`, "-frames:v", "1", "sample.jpg"]);
    const samples = await images("sample");
    if (!samples.length) throw new Error("no frame could be read from the video");
    const band = parseBand(await look(deps.model, LOCATE, samples, 300));
    if (!band) return null;

    // Word-by-word captions need two looks a second; a long video gets one.
    const rate = seconds > 5 * 60 ? 1 : 2;
    const crop = `crop=iw:ih*${(band.bottom - band.top).toFixed(3)}:0:ih*${band.top.toFixed(3)}`;
    // Frames whose band has not changed are dropped before they cost anything.
    await ffmpeg([
      "-vf",
      `fps=${rate},${crop},scale=640:-2,mpdecimate=hi=64*24:lo=64*10:frac=0.1,tile=1x${STRIPS}`,
      "-fps_mode",
      "vfr",
      "-q:v",
      "4",
      "strips-%04d.jpg",
    ]);
    const strips = await images("strips-");
    const parts: string[] = [];
    for (let at = 0; at < strips.length; at += IMAGES) {
      const answer = await look(deps.model, TRANSCRIBE, strips.slice(at, at + IMAGES), 4_000);
      if (answer !== "NONE") parts.push(answer);
    }
    return parts.length ? joinParts(parts) : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
