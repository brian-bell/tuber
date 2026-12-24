import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { VERSION } from "./version.js";

export interface Reading {
  id: string;
  status: "pending" | "ready" | "failed";
  url?: string;
  title?: string;
  tldr?: string;
  error?: string;
}

export interface InboxItem {
  id: string;
  url: string;
  title: string | null;
  markdown_bytes: number;
}

// One row of reading-lite's list_readings, as far as a repair needs it.
export interface ListedReading {
  id: string;
  status: "pending" | "ready" | "failed";
  url: string | undefined;
  title: string | undefined;
  createdAt: string | undefined;
  updatedAt: string | undefined;
  // What reading-lite recorded; for a stale pending reading, its read-time overlay.
  error: { code: string; message: string; stage?: string; httpStatus?: number; retryable: boolean } | undefined;
  // The attempt that left the failure, which names it.
  lastAttemptId: string | undefined;
}

export class ReadingLiteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ReadingLiteError";
  }
}

// What the rest of the agent may do with reading-lite. Promoting is absent on
// purpose: the owner promotes inbox items on the website.
export interface ReadingLite {
  lookup(url: string): Promise<string | null>;
  // Readings whose title, summary, address or keywords contain the text.
  search(query: string): Promise<{ id: string; url: string }[]>;
  submitUrl(url: string): Promise<{ id: string; existing: boolean }>;
  importMarkdown(sourceUrl: string, markdown: string, title?: string): Promise<Record<string, unknown>>;
  getReading(id: string): Promise<Reading | null>;
  // One page of the library, newest first.
  listReadings(offset: number, limit: number): Promise<{ readings: ListedReading[]; hasMore: boolean }>;
  listInbox(): Promise<InboxItem[]>;
  getInboxItem(id: string): Promise<Record<string, unknown>>;
  getDiagnostics(id: string): Promise<Record<string, unknown>>;
  deleteReading(id: string): Promise<void>;
  whoami(): Promise<{ email: string }>;
  // Names the library this client reads and deletes from, without holding its credential: the same address under another sign-in is another library.
  libraryId?(): string;
}

const USER_AGENT = `tuber/${VERSION}`;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export class ReadingLiteClient implements ReadingLite {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  libraryId(): string {
    return createHash("sha256").update(`${this.baseUrl}\n${this.token}`).digest("hex");
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "user-agent": USER_AGENT };
  }

  // reading-lite's MCP server is stateless, so each call opens its own session;
  // nothing is left to go stale between sweeps.
  private async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = new Client({ name: "tuber", version: VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(`${this.baseUrl}/mcp`), {
      requestInit: { headers: this.headers() },
      fetch: this.fetchImpl,
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      const first = (result.content as { type: string; text?: string }[])[0];
      let body: unknown;
      try {
        body = JSON.parse(first?.text ?? "null");
      } catch {
        throw new ReadingLiteError(0, `${name}: ${first?.text ?? "empty answer"}`);
      }
      if (result.isError) {
        const failed = record(body);
        throw new ReadingLiteError(Number(failed.http_status) || 0, text(failed.error) ?? `${name} failed`);
      }
      return record(body);
    } catch (err) {
      // A rejected token is refused at the HTTP layer, before any tool runs.
      const code = (err as { code?: unknown }).code;
      if (!(err instanceof ReadingLiteError) && (code === 401 || code === 403)) {
        throw new ReadingLiteError(code, "bad or missing token");
      }
      throw err;
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async rest(path: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async lookup(url: string): Promise<string | null> {
    const res = await this.rest(`/api/readings/lookup?url=${encodeURIComponent(url)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new ReadingLiteError(res.status, `lookup failed with HTTP ${res.status}`);
    return text(record(await res.json()).id) ?? null;
  }

  async search(query: string): Promise<{ id: string; url: string }[]> {
    const found: { id: string; url: string }[] = [];
    for (let offset = 0; ; ) {
      const out = await this.call("search_readings", { q: query, limit: 50, offset });
      const readings = Array.isArray(out.readings) ? out.readings.map(record) : [];
      for (const reading of readings) {
        const id = text(reading.id);
        const url = text(reading.url);
        if (id && url) found.push({ id, url });
      }
      // Newest come first, so the reading sought may be many pages in.
      if (out.has_more !== true || readings.length === 0) return found;
      offset += readings.length;
    }
  }

  async whoami(): Promise<{ email: string }> {
    const res = await this.rest("/api/whoami");
    if (!res.ok) throw new ReadingLiteError(res.status, `whoami failed with HTTP ${res.status}`);
    return { email: text(record(await res.json()).email) ?? "" };
  }

  async submitUrl(url: string): Promise<{ id: string; existing: boolean }> {
    const out = await this.call("submit_url", { url });
    const id = text(out.id);
    if (!id) throw new ReadingLiteError(0, "submit_url returned no reading id");
    return { id, existing: out.existing === true };
  }

  async importMarkdown(sourceUrl: string, markdown: string, title?: string): Promise<Record<string, unknown>> {
    return this.call("import_markdown", { source_url: sourceUrl, markdown, ...(title ? { title } : {}) });
  }

  async getReading(id: string): Promise<Reading | null> {
    let out: Record<string, unknown>;
    try {
      out = await this.call("get_reading", { id });
    } catch (err) {
      if (err instanceof ReadingLiteError && err.status === 404) return null;
      throw err;
    }
    const status = out.status === "ready" || out.status === "failed" ? out.status : "pending";
    const reading: Reading = { id, status };
    const url = text(out.url);
    const title = text(out.title);
    const tldr = text(out.tldr);
    const error = text(record(out.error).message);
    if (url) reading.url = url;
    if (title) reading.title = title;
    if (tldr) reading.tldr = tldr;
    if (error) reading.error = error;
    return reading;
  }

  async listReadings(offset: number, limit: number): Promise<{ readings: ListedReading[]; hasMore: boolean }> {
    const out = await this.call("list_readings", { limit, offset });
    const rows = Array.isArray(out.readings) ? out.readings.map(record) : [];
    const readings: ListedReading[] = [];
    for (const row of rows) {
      const id = text(row.id);
      if (!id) continue;
      const status = row.status === "ready" || row.status === "failed" ? row.status : "pending";
      const failure = record(row.error ?? record(row.last_attempt).error);
      const code = text(failure.code);
      readings.push({
        id,
        status,
        url: text(row.url),
        title: text(row.title),
        createdAt: text(row.created_at),
        updatedAt: text(row.updated_at),
        error: code
          ? {
              code,
              message: text(failure.message) ?? "no reason was recorded",
              ...(text(failure.stage) ? { stage: text(failure.stage)! } : {}),
              ...(typeof failure.http_status === "number" ? { httpStatus: failure.http_status } : {}),
              retryable: failure.retryable === true,
            }
          : undefined,
        lastAttemptId: text(record(row.last_attempt).id),
      });
    }
    return { readings, hasMore: out.has_more === true && rows.length > 0 };
  }

  async listInbox(): Promise<InboxItem[]> {
    const out = await this.call("list_inbox", {});
    return Array.isArray(out.items) ? (out.items as InboxItem[]) : [];
  }

  async getInboxItem(id: string): Promise<Record<string, unknown>> {
    return this.call("get_inbox_item", { id });
  }

  async getDiagnostics(id: string): Promise<Record<string, unknown>> {
    return this.call("get_diagnostics", { id });
  }

  async deleteReading(id: string): Promise<void> {
    await this.call("delete_reading", { id });
  }
}
