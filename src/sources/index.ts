// The sources whose text this agent gathers itself and stages, instead of
// asking reading-lite to fetch the address.

import type { Link } from "../links.js";
import type { Model } from "../model/providers.js";
import { errorText } from "../log.js";
import { MAX_VIDEO_SECONDS, readCaptions } from "./captions.js";
import { clock, type Document } from "./document.js";
import { runner, type Run } from "./run.js";
import { fetchThread, threadDocument, videosOf } from "./x.js";
import { youtubeDocument } from "./youtube.js";

export interface SourcesDeps {
  toolsDir: string;
  invidiousUrls: string[];
  // The model that reads frames, or why there is none.
  captionModel: () => Model | string;
  fetch?: typeof fetch;
  run?: Run;
}

export interface Sources {
  handles(link: Link): boolean;
  document(link: Link): Promise<Document>;
}

const OWN = /^(x|youtube):(.+)$/;
const MAX_VIDEOS = 4;

export class Fetchers implements Sources {
  private readonly run: Run;
  // Decoding video is this small machine's heaviest work, so one at a time.
  private media: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SourcesDeps) {
    this.run = deps.run ?? runner(deps.toolsDir);
  }

  handles(link: Link): boolean {
    return OWN.test(link.key);
  }

  document(link: Link): Promise<Document> {
    const [, kind, id] = OWN.exec(link.key)!;
    if (kind === "x") return this.thread(id!);
    return this.oneAtATime(() =>
      youtubeDocument(id!, {
        run: this.run,
        toolsDir: this.deps.toolsDir,
        invidiousUrls: this.deps.invidiousUrls,
        ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      }),
    );
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const done = this.media.then(work);
    this.media = done.catch(() => {});
    return done;
  }

  private async thread(id: string): Promise<Document> {
    const thread = await fetchThread(id, this.deps.fetch ?? fetch);
    const document = threadDocument(thread);
    const videos = videosOf(thread);
    if (!videos.length) return document;
    return this.oneAtATime(() => this.withCaptions(document, videos));
  }

  // A video that cannot be read for now fails the whole import, so that sending
  // the link again reads it. One this agent never can read is said so in both
  // the item and the reply.
  private async withCaptions(document: Document, videos: { url: string; seconds: number }[]): Promise<Document> {
    const sections: string[] = [];
    const notices = [...document.notices];
    const unread = (label: string, why: string) => {
      sections.push(`${label}: its captions were not read, because ${why}.`);
      notices.push(`Captions of ${label.toLowerCase()} were not read: ${why}.`);
    };
    let seconds = 0;
    for (const [index, video] of videos.entries()) {
      const label = `Video ${index + 1} (${clock(video.seconds)})`;
      seconds += video.seconds;
      if (index >= MAX_VIDEOS || seconds > MAX_VIDEO_SECONDS) {
        unread(label, `at most ${MAX_VIDEOS} videos and ${MAX_VIDEO_SECONDS / 60} minutes are read per post`);
        continue;
      }
      const model = this.deps.captionModel();
      if (typeof model === "string") {
        unread(label, model);
        continue;
      }
      let captions: string | null;
      try {
        captions = await readCaptions(video.url, video.seconds, {
          run: this.run,
          model,
          ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
        });
      } catch (err) {
        throw new Error(`could not read the video's captions, so nothing was staged; send the link again later (${errorText(err)})`);
      }
      sections.push(
        captions === null
          ? `${label} has no burned-in captions, so there is no transcript of it.`
          : `### ${label}: burned-in captions\n\n> Read from the video's frames by a model, so it may hold reading errors.\n\n${captions}`,
      );
    }
    return { ...document, markdown: `${document.markdown}\n---\n\n${sections.join("\n\n")}\n`, notices };
  }
}
