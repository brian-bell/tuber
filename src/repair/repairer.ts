import { formatImport, markdownLink, publicReadingUrl, type Importer } from "../importer.js";
import { errorText } from "../log.js";
import type { ReadingLite } from "../readinglite.js";
import { fitToInbox } from "../sources/document.js";
import type { Fetch } from "./browser.js";
import { fetchDiscourse } from "./discourse.js";
import { extractArticle, type Article } from "./extract.js";
import { fetchHn } from "./hn.js";
import { pickFix, type Failure, type Fix } from "./pick.js";

export interface RepairDeps {
  client: ReadingLite;
  importer: Importer;
  baseUrl: string;
  fetchPage: Fetch;
  fetchImpl?: typeof fetch;
  // Asks a model to name a fix for a failure with no rule. null: none helps.
  pickUnknown: (failure: Failure) => Promise<Fix | null>;
}

export interface RepairResult {
  repaired: boolean;
  reply: string;
}

type Fetched = Article & { gist?: string; notices?: string[] };
type Fetcher = (url: string) => Promise<Fetched>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function failureIn(url: string, diagnostics: Record<string, unknown>): Failure {
  const error = record(record(diagnostics.manifest).error);
  return {
    url,
    code: typeof error.code === "string" ? error.code : "unknown",
    message: typeof error.message === "string" ? error.message : "no reason was recorded",
    stage: typeof error.stage === "string" ? error.stage : undefined,
    httpStatus: typeof error.http_status === "number" ? error.http_status : undefined,
    retryable: error.retryable === true,
  };
}

export class Repairer {
  constructor(private readonly deps: RepairDeps) {}

  private async browser(url: string): Promise<Article> {
    const page = await this.deps.fetchPage(url);
    if (page.status >= 400) throw new Error(`the site answered the browser with HTTP ${page.status}`);
    if (page.contentType === "text/plain") return { markdown: page.body };
    if (page.contentType !== "text/html" && page.contentType !== "application/xhtml+xml") {
      throw new Error(`it is a ${page.contentType || "file"}, not a page`);
    }
    return extractArticle(page.body, page.url);
  }

  // X and YouTube are read the way an import of their link reads them.
  private async own(url: string): Promise<Fetched> {
    const gathered = this.deps.importer.gather(url);
    if (!gathered) throw new Error("the address is not an X post or a YouTube video");
    return gathered;
  }

  private fetcher(fix: Exclude<Fix, "retry">): Fetcher {
    const fetchers: Record<Exclude<Fix, "retry">, Fetcher> = {
      browser: (url) => this.browser(url),
      // A topic-shaped address need not be a forum's.
      discourse: async (url) => (await fetchDiscourse(url, this.deps.fetchPage)) ?? this.browser(url),
      hn: (url) => fetchHn(url, this.deps.fetchImpl),
      x: (url) => this.own(url),
      youtube: (url) => this.own(url),
    };
    return fetchers[fix];
  }

  // Staged on the address the text came from: reading-lite ties it to a failed
  // reading there, and replaces an item already staged there, keeping its id.
  private async stage(url: string, fetched: Fetched, known: string | undefined) {
    const title = fetched.title ?? known;
    const article = fitToInbox(url, {
      markdown: fetched.markdown,
      notices: fetched.notices ?? [],
      ...(title ? { title } : {}),
    });
    const out = await this.deps.client.importMarkdown(url, article.markdown, article.title);
    return { out, title, notices: article.notices };
  }

  // An inbox item has no reading and no recorded failure to pick a fix by, so
  // only a source this agent reads itself can give it its text again.
  private async restage(id: string): Promise<RepairResult> {
    const { client, baseUrl } = this.deps;
    const no = (reply: string) => ({ repaired: false, reply });
    const item = (await client.listInbox()).find((waiting) => waiting.id === id);
    if (!item) return no(`There is no inbox item ${id}.`);
    const itemUrl = `${baseUrl}/inbox/${id}`;
    const link = markdownLink(item.title ?? item.url, itemUrl);
    try {
      const fetched = await this.own(item.url);
      const { out, title, notices } = await this.stage(item.url, fetched, item.title ?? undefined);
      if (out.existing === true) {
        const owner = record(out.reading).id;
        const reading = typeof owner === "string" ? markdownLink("a reading", publicReadingUrl(baseUrl, owner)) : "a reading";
        return no(`Nothing was staged: ${reading} already holds ${item.url}, and reading-lite took ${link} out of the inbox.`);
      }
      const staged = out.inbox_item_id;
      if (typeof staged !== "string") throw new Error("reading-lite did not say it staged anything");
      // A new id: the item was discarded while its text was being read.
      const done =
        staged === id
          ? `Restaged ${markdownLink(title ?? item.url, itemUrl)} from its source; promote it on the website.`
          : `Staged ${markdownLink(title ?? item.url, `${baseUrl}/inbox/${staged}`)} as a new item, because ${id} had left the inbox.`;
      return { repaired: true, reply: [done, ...(fetched.gist ? [fetched.gist] : []), ...notices].join("\n") };
    } catch (err) {
      return no(`Could not restage ${link}: ${errorText(err)}`);
    }
  }

  // known: the failure as reading-lite's list gave it, which a sweep already holds
  // and which, for a stale pending reading, diagnostics do not show.
  async repair(id: string, known?: Failure): Promise<RepairResult> {
    if (id.startsWith("in_")) return this.restage(id);
    const { client, baseUrl } = this.deps;
    const no = (reply: string) => ({ repaired: false, reply });
    const reading = await client.getReading(id);
    if (!reading) return no(`There is no reading ${id}.`);
    const publicUrl = publicReadingUrl(baseUrl, id);
    // A failed reading has no title, and its source address says which one it is.
    const link = markdownLink(reading.title ?? reading.url, publicUrl);
    if (reading.status === "ready") {
      return no(`Nothing to repair: ${link} is ready, and reading-lite takes no new text for a ready reading.`);
    }
    if (reading.status === "pending") return no(`Still processing: ${link}`);

    let fix: Fix | undefined;
    try {
      if (!reading.url) throw new Error("it has no source address");
      const failure = known ?? failureIn(reading.url, await client.getDiagnostics(id));
      const picked = pickFix(failure);
      if ("refuse" in picked) return no(`Could not repair ${link}: ${picked.refuse}.`);
      if ("fix" in picked) fix = picked.fix;
      else {
        const chosen = await this.deps.pickUnknown(failure);
        if (!chosen) return no(`Could not repair ${link}: no fix for ${failure.code} (${failure.message}).`);
        fix = chosen;
      }

      if (fix === "retry") {
        const result = await this.deps.importer.import(reading.url);
        return { repaired: result.status === "ready", reply: formatImport(result) };
      }
      const fetched = await this.fetcher(fix)(reading.url);
      // The reading's own address, so that promoting the item fills that reading.
      const { out, title, notices } = await this.stage(reading.url, fetched, reading.title);
      if (out.existing === true) return no(`Nothing was staged: a reading already holds the text for ${link}.`);
      const item = out.inbox_item_id;
      if (typeof item !== "string") throw new Error("reading-lite did not say it staged anything");
      const inbox = markdownLink("the staged text", `${baseUrl}/inbox/${item}`);
      const keeps = record(out.corpus_reading).id === id;
      const done = keeps
        ? `Repaired ${markdownLink(title ?? reading.url, publicUrl)}: promote ${inbox} and the reading keeps its link.`
        : `Staged ${inbox} for ${link}, but reading-lite did not tie it to that reading.`;
      return { repaired: true, reply: [done, ...(fetched.gist ? [fetched.gist] : []), ...notices].join("\n") };
    } catch (err) {
      return no(`Could not repair ${link}${fix ? ` (${fix})` : ""}: ${errorText(err)}`);
    }
  }
}
