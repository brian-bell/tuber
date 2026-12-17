import { setTimeout as delay } from "node:timers/promises";
import type { Ledger } from "./ledger.js";
import { errorText } from "./log.js";
import { parseLink, type Link } from "./links.js";
import type { Reading, ReadingLite } from "./readinglite.js";
import { fitToInbox, NoTranscript, type Document } from "./sources/document.js";
import type { Sources } from "./sources/index.js";

export interface ImportResult extends Omit<Reading, "status"> {
  // "staged": an inbox item, which is not in the library until it is promoted.
  status: Reading["status"] | "staged";
  publicUrl: string;
  existing: boolean;
  gist?: string;
  notices?: string[];
  // What was done about a page that could not be read in full.
  note?: string;
}

// What a sweep may do with a saved video afterwards: only "saved" lets it go.
export type TranscriptImport =
  | { outcome: "saved"; result: ImportResult }
  | { outcome: "no-transcript"; reason: string }
  | { outcome: "temporary-failure"; reason: string };

export interface ImporterOptions {
  baseUrl: string;
  // Without these, every link is left to reading-lite to fetch.
  sources?: Sources;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  // Looks for the full text of a page reading-lite could not read: see recover.ts.
  recover?: ((raw: string, result: ImportResult) => Promise<string | undefined>) | undefined;
}

export function publicReadingUrl(baseUrl: string, id: string): string {
  return `${baseUrl}/readings/${id}`;
}

const OWN_HOSTS = new Set(["readinglite.ai", "www.readinglite.ai", "readinglite.app", "www.readinglite.app"]);

// The id a reading-lite page address is about.
function readingIdIn(path: string): string | null {
  return /\/readings\/(rd_[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/.exec(path)?.[1] ?? null;
}

export class Importer {
  private readonly inFlight = new Map<string, Promise<ImportResult>>();

  constructor(
    private readonly client: ReadingLite,
    private readonly ledger: Ledger,
    private readonly options: ImporterOptions,
  ) {}

  import(raw: string): Promise<ImportResult> {
    const link = parseLink(raw);
    if (!link) return Promise.reject(new Error(`not a web link: ${raw}`));
    // Two copies of one link sent together must not both submit it.
    let running = this.inFlight.get(link.key);
    if (!running) {
      running = this.run(raw, link)
        .then((result) => this.complete(raw, result))
        .finally(() => this.inFlight.delete(link.key));
      this.inFlight.set(link.key, running);
    }
    return running;
  }

  // The text of a source this agent reads itself; null for an address that is
  // left to reading-lite to fetch.
  gather(address: string): Promise<Document> | null {
    const link = parseLink(address);
    const sources = this.options.sources;
    return link && sources?.handles(link) ? sources.document(link) : null;
  }

  // For a sweep of saved videos.
  async importYouTube(videoId: string): Promise<TranscriptImport> {
    try {
      const url = `https://www.youtube.com/watch?v=${videoId}`;
      if (parseLink(url)?.key !== `youtube:${videoId}`) throw new Error(`not a YouTube video id: ${videoId}`);
      const result = await this.import(url);
      if (result.status === "staged" || result.status === "ready") return { outcome: "saved", result };
      // A reading still processing may yet fail, and leave no transcript.
      return { outcome: "temporary-failure", reason: result.error ?? `the reading is ${result.status}` };
    } catch (err) {
      return { outcome: err instanceof NoTranscript ? "no-transcript" : "temporary-failure", reason: errorText(err) };
    }
  }

  private async complete(raw: string, result: ImportResult): Promise<ImportResult> {
    if (!this.options.recover) return result;
    let note: string | undefined;
    try {
      note = await this.options.recover(raw, result);
    } catch (err) {
      // The import itself stands whatever Gmail does.
      note = `I could not get the full text from Gmail: ${errorText(err)}`;
    }
    return note ? { ...result, note } : result;
  }

  private async run(raw: string, link: Link): Promise<ImportResult> {
    const url = new URL(raw);
    const ownId = OWN_HOSTS.has(url.hostname) ? readingIdIn(url.pathname) : null;
    if (ownId) {
      const own = await this.client.getReading(ownId);
      if (!own) throw new Error(`there is no reading ${ownId}`);
      return this.result(own, true);
    }

    const remembered = this.ledger.readingFor(link.key);
    let found = remembered ? await this.client.getReading(remembered) : null;
    if (remembered && !found) this.ledger.forgetReading(remembered);
    let failedUrl = found?.status === "failed" ? found.url : undefined;

    if (!found) {
      for (const variant of link.variants) {
        const id = await this.client.lookup(variant);
        found = id ? await this.client.getReading(id) : null;
        if (found) {
          if (found.status === "failed") failedUrl = variant;
          break;
        }
      }
    }

    // A video or post saved under an address no spelling guesses is still found
    // by its id, which is then read back out of that reading's own address.
    const sourceId = /^(?:youtube|x):(.+)$/.exec(link.key)?.[1];
    if (!found && sourceId) {
      const match = (await this.client.search(sourceId)).find((reading) => parseLink(reading.url)?.key === link.key);
      found = match ? await this.client.getReading(match.id) : null;
      if (match && found?.status === "failed") failedUrl = match.url;
    }

    if (found && found.status !== "failed") {
      this.ledger.remember(link.key, found.id);
      return this.settle(found.id, true);
    }

    // Submitting the exact URL a failed reading holds retries it under the same id.
    const address = failedUrl ?? link.submitUrl;
    if (this.options.sources?.handles(link)) return this.stage(link, address, this.options.sources);
    const submitted = await this.client.submitUrl(address);
    this.ledger.remember(link.key, submitted.id);
    return this.settle(submitted.id, submitted.existing);
  }

  private async stage(link: Link, address: string, sources: Sources): Promise<ImportResult> {
    const waiting = (await this.client.listInbox()).find((item) => parseLink(item.url)?.key === link.key);
    if (waiting) return this.staged(waiting.id, waiting.title ?? undefined, true);

    const document = fitToInbox(address, await sources.document(link));
    const out = await this.client.importMarkdown(address, document.markdown, document.title);
    // A reading took the address while the text was being gathered.
    if (out.existing === true) {
      const id = (out.reading as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string") throw new Error("import_markdown returned no reading id");
      this.ledger.remember(link.key, id);
      return this.settle(id, true);
    }
    if (typeof out.inbox_item_id !== "string") throw new Error("import_markdown returned no inbox item id");
    return {
      ...this.staged(out.inbox_item_id, document.title, false),
      ...(document.gist ? { gist: document.gist } : {}),
      notices: document.notices,
    };
  }

  private staged(id: string, title: string | undefined, existing: boolean): ImportResult {
    return { id, status: "staged", existing, publicUrl: `${this.options.baseUrl}/inbox/${id}`, ...(title ? { title } : {}) };
  }

  private async settle(id: string, existing: boolean): Promise<ImportResult> {
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? ((ms: number) => delay(ms));
    const deadline = now() + (this.options.timeoutMs ?? 5 * 60_000);
    let wait = 2_000;
    for (;;) {
      const reading = await this.client.getReading(id);
      if (!reading) throw new Error(`reading ${id} disappeared while it was processing`);
      if (reading.status !== "pending" || now() >= deadline) return this.result(reading, existing);
      await sleep(wait);
      wait = Math.min(wait * 1.5, 10_000);
    }
  }

  private result(reading: Reading, existing: boolean): ImportResult {
    return { ...reading, existing, publicUrl: publicReadingUrl(this.options.baseUrl, reading.id) };
  }
}

// Titles are other people's words; brackets and newlines would break the link.
export function markdownLink(title: string | undefined, url: string): string {
  const label = (title ?? url).replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim();
  return `[${label}](${url})`;
}

export function formatImport(result: ImportResult): string {
  const reply = formatReading(result);
  return result.note ? `${reply}\n${result.note}` : reply;
}

function formatReading(result: ImportResult): string {
  const link = markdownLink(result.title, result.publicUrl);
  if (result.status === "failed") return `Failed: ${link}${result.error ? ` (${result.error})` : ""}`;
  if (result.status === "pending") return `Still processing: ${link}`;
  if (result.status === "staged") {
    const where = result.existing ? "already in your inbox" : "staged in your inbox; promote it on the website";
    return [`${link} (${where})`, ...(result.gist ? [result.gist] : []), ...(result.notices ?? [])].join("\n");
  }
  const lines = [result.existing ? `${link} (already in your library)` : link];
  if (result.tldr) lines.push(result.tldr.replace(/\s+/g, " ").trim());
  return lines.join("\n");
}
