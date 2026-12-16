import { setTimeout as delay } from "node:timers/promises";
import type { Ledger } from "./ledger.js";
import { parseLink, type Link } from "./links.js";
import { log } from "./log.js";
import type { Reading, ReadingLite } from "./readinglite.js";

export interface ImportResult extends Reading {
  publicUrl: string;
  existing: boolean;
}

export interface ImporterOptions {
  baseUrl: string;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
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
      running = this.run(raw, link).finally(() => this.inFlight.delete(link.key));
      this.inFlight.set(link.key, running);
    }
    return running;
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
    const submitted = await this.client.submitUrl(address);
    this.ledger.remember(link.key, submitted.id);
    // The record of what an import added, for a cleanup that deletes nothing
    // else. A retried reading was there before, though it is not reported so.
    if (!submitted.existing && !failedUrl) log(`added to the library: ${submitted.id}`);
    return this.settle(submitted.id, submitted.existing);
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
  const link = markdownLink(result.title, result.publicUrl);
  if (result.status === "failed") return `Failed: ${link}${result.error ? ` (${result.error})` : ""}`;
  if (result.status === "pending") return `Still processing: ${link}`;
  const lines = [result.existing ? `${link} (already in your library)` : link];
  if (result.tldr) lines.push(result.tldr.replace(/\s+/g, " ").trim());
  return lines.join("\n");
}
