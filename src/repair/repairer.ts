import { formatImport, markdownLink, publicReadingUrl, type Importer } from "../importer.js";
import { errorText } from "../log.js";
import type { ReadingLite } from "../readinglite.js";
import type { Fetch } from "./browser.js";
import { fetchDiscourse } from "./discourse.js";
import { extractArticle, type Article } from "./extract.js";
import { fetchHn } from "./hn.js";
import { pickFix, type Failure, type Fix } from "./pick.js";
import { fitToInbox } from "./stage.js";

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

type Fetcher = (url: string) => Promise<Article>;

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

  private fetcher(fix: Exclude<Fix, "retry">): Fetcher | undefined {
    const fetchers: Partial<Record<Fix, Fetcher>> = {
      browser: (url) => this.browser(url),
      // A topic-shaped address need not be a forum's.
      discourse: async (url) => (await fetchDiscourse(url, this.deps.fetchPage)) ?? this.browser(url),
      hn: (url) => fetchHn(url, this.deps.fetchImpl),
    };
    return fetchers[fix];
  }

  async repair(id: string): Promise<RepairResult> {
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
      const failure = failureIn(reading.url, await client.getDiagnostics(id));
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
      const fetcher = this.fetcher(fix);
      if (!fetcher) return no(`Could not repair ${link}: ${fix} repair is not built yet.`);
      const fetched = await fetcher(reading.url);
      const title = fetched.title ?? reading.title;
      const article = fitToInbox(reading.url, { markdown: fetched.markdown, ...(title ? { title } : {}) });
      // The reading's own address, so that promoting the item fills that reading.
      const out = await client.importMarkdown(reading.url, article.markdown, article.title);
      if (out.existing === true) return no(`Nothing was staged: a reading already holds the text for ${link}.`);
      const item = out.inbox_item_id;
      if (typeof item !== "string") throw new Error("reading-lite did not say it staged anything");
      const inbox = markdownLink("the staged text", `${baseUrl}/inbox/${item}`);
      const keeps = record(out.corpus_reading).id === id;
      return {
        repaired: true,
        reply: keeps
          ? `Repaired ${markdownLink(title ?? reading.url, publicUrl)}: promote ${inbox} and the reading keeps its link.`
          : `Staged ${inbox} for ${link}, but reading-lite did not tie it to that reading.`,
      };
    } catch (err) {
      return no(`Could not repair ${link}${fix ? ` (${fix})` : ""}: ${errorText(err)}`);
    }
  }
}
