import type { CalendarReader } from "../src/digest/calendar.js";
import { GoogleError } from "../src/google.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.js";
import type { Mailbox, Message } from "../src/gmail.js";
import { Ledger } from "../src/ledger.js";
import { ReadingLiteError, type InboxItem, type ListedReading, type Reading, type ReadingLite } from "../src/readinglite.js";
import type { Chat, TelegramUpdate } from "../src/telegram.js";
import type { GoogleCalls } from "../src/videos.js";

export const OWNER = 512004417;

// A library that behaves as reading-lite does where the agent depends on it:
// lookup matches the exact URL, and submitting a saved URL answers with it.
export class Library implements ReadingLite {
  readonly readings = new Map<string, Reading>();
  readonly submitted: string[] = [];
  readonly deleted: string[] = [];
  inbox: InboxItem[] = [];
  // What get_diagnostics answers for a reading; others get a plain fetch refusal.
  readonly diagnostics = new Map<string, Record<string, unknown>>();
  // Text staged for an inbox item, by its id.
  readonly staged = new Map<string, string>();
  // Statuses a newly submitted reading passes through, one per read.
  processing: Reading["status"][] = ["pending", "ready"];
  // Why a reading that ends up failed says it did.
  failure: string | undefined;
  // What list_readings adds for a failed reading: its error, last attempt and dates.
  readonly listing = new Map<string, Pick<ListedReading, "error" | "lastAttemptId" | "createdAt" | "updatedAt">>();
  private readonly steps = new Map<string, Reading["status"][]>();
  private next = 1;

  add(reading: Reading): Reading {
    this.readings.set(reading.id, reading);
    return reading;
  }

  // A reading as reading-lite lists it once it failed: status failed with the error of its last attempt.
  fail(
    id: string,
    url: string,
    error: NonNullable<ListedReading["error"]>,
    when: { attempt?: string; createdAt: string; updatedAt?: string },
  ): Reading {
    this.listing.set(id, { error, lastAttemptId: when.attempt, createdAt: when.createdAt, updatedAt: when.updatedAt });
    this.diagnostics.set(id, { manifest: { status: "failed", error: { code: error.code, message: error.message } }, attempts: [] });
    return this.add({ id, url, status: "failed", error: error.message });
  }

  // As list_readings does: newest first, a page at a time, has_more while rows remain, every status included.
  async listReadings(offset: number, limit: number): Promise<{ readings: ListedReading[]; hasMore: boolean }> {
    const rows: ListedReading[] = [...this.readings.values()].map((reading) => ({
      id: reading.id,
      status: reading.status,
      url: reading.url,
      title: reading.title,
      createdAt: undefined,
      updatedAt: undefined,
      error: undefined,
      lastAttemptId: undefined,
      ...(reading.status === "failed" ? this.listing.get(reading.id) : {}),
    }));
    const newest = rows.map((row, order) => ({ row, order })).sort((a, b) => (b.row.createdAt ?? "").localeCompare(a.row.createdAt ?? "") || b.order - a.order);
    const page = newest.slice(offset, offset + limit).map(({ row }) => row);
    return { readings: page, hasMore: offset + page.length < rows.length };
  }

  async lookup(url: string): Promise<string | null> {
    return [...this.readings.values()].find((reading) => reading.url === url)?.id ?? null;
  }

  async search(query: string): Promise<{ id: string; url: string }[]> {
    return [...this.readings.values()].flatMap(({ id, url }) => (url?.includes(query) ? [{ id, url }] : []));
  }

  async submitUrl(url: string): Promise<{ id: string; existing: boolean }> {
    this.submitted.push(url);
    const saved = await this.lookup(url);
    const id = saved ?? `rd_new${this.next++}`;
    const retried = saved !== null && this.readings.get(id)!.status === "failed";
    if (!saved || retried) {
      this.add({ id, url, status: "pending", title: "How to do great work", tldr: "Pick work you are curious about." });
      this.steps.set(id, [...this.processing]);
    }
    // reading-lite answers a retried failed reading as accepted, not as existing.
    return { id, existing: saved !== null && !retried };
  }

  async getReading(id: string): Promise<Reading | null> {
    const reading = this.readings.get(id);
    if (!reading) return null;
    const status = this.steps.get(id)?.shift();
    if (status) reading.status = status;
    if (status === "failed" && this.failure) reading.error = this.failure;
    return { ...reading };
  }

  // As reading-lite does: a ready or pending reading owns its address, nothing
  // is staged and an item staged there earlier is discarded; otherwise the item
  // for that address is made, or replaced under its own id.
  async importMarkdown(sourceUrl: string, markdown: string, title?: string): Promise<Record<string, unknown>> {
    if (Buffer.byteLength(JSON.stringify({ source_url: sourceUrl, title, markdown })) > 128_000 - 1_024) {
      throw new ReadingLiteError(413, "content_too_large");
    }
    const owner = [...this.readings.values()].find((reading) => reading.url === sourceUrl);
    if (owner && owner.status !== "failed") {
      this.inbox = this.inbox.filter((item) => item.url !== sourceUrl);
      return { existing: true, reading: { id: owner.id } };
    }
    const before = this.inbox.find((item) => item.url === sourceUrl);
    const id = before?.id ?? `in_new${this.inbox.length + 1}`;
    this.inbox = this.inbox.filter((item) => item !== before);
    this.inbox.unshift({ id, url: sourceUrl, title: title ?? null, markdown_bytes: Buffer.byteLength(markdown) });
    this.staged.set(id, markdown);
    return { inbox_item_id: id, replaced: Boolean(before), ...(owner ? { corpus_reading: { id: owner.id, status: "failed" } } : {}) };
  }

  // The text staged for an address, whichever item holds it.
  stagedFor(sourceUrl: string): string | undefined {
    const item = this.inbox.find((entry) => entry.url === sourceUrl);
    return item && this.staged.get(item.id);
  }

  async listInbox(): Promise<InboxItem[]> {
    return this.inbox;
  }

  async getInboxItem(id: string): Promise<Record<string, unknown>> {
    return { id, title: "The Sunday letter", url: "https://newsletter.example.com/p/sunday", markdown: "Dear reader, the body." };
  }

  async getDiagnostics(id: string): Promise<Record<string, unknown>> {
    return this.diagnostics.get(id) ?? { manifest: { status: "failed", error: { message: "fetch failed: HTTP 403" } }, attempts: [] };
  }

  async deleteReading(id: string): Promise<void> {
    this.deleted.push(id);
    this.readings.delete(id);
  }

  async whoami(): Promise<{ email: string }> {
    return { email: "reader@example.com" };
  }
}

// Gmail where the agent depends on it: a search finds messages by inbox state,
// sender and words, newest first, and archiving takes both labels off.
export class Gmail implements Mailbox {
  private readonly held: Message[] = [];
  readonly archived: string[] = [];
  readonly fetched: string[] = [];
  readonly searched: string[] = [];

  deliver(...messages: Message[]): this {
    this.held.push(...messages.map((message) => ({ ...message, labelIds: ["INBOX", "UNREAD"] })));
    return this;
  }

  private find(id: string): Message {
    const found = this.held.find((message) => message.id === id);
    if (!found) throw new Error(`Google answered HTTP 404: no message ${id}`);
    return found;
  }

  async search(query: string, limit: number): Promise<string[]> {
    this.searched.push(query);
    const header = (message: Message, name: string) =>
      message.payload?.headers?.find((entry) => entry.name === name)?.value.toLowerCase() ?? "";
    const has = (text: string, words: string) => words.toLowerCase().split(/\s+/).every((word) => text.includes(word));
    const matches = (message: Message): boolean => {
      if (query.startsWith("in:inbox")) return message.labelIds!.includes("INBOX");
      const subject = /^subject:\((.*)\)$/.exec(query)?.[1];
      if (subject) return has(header(message, "Subject"), subject);
      const from = /^from:(\S+)$/.exec(query)?.[1];
      if (from) return header(message, "From").includes(from);
      return has(`${header(message, "Subject")} ${header(message, "List-Post")}`.replace(/-/g, " "), query);
    };
    return this.held.filter(matches).map((message) => message.id).reverse().slice(0, limit);
  }

  async headers(id: string): Promise<Message> {
    const { payload, labelIds } = this.find(id);
    return { id, labelIds: labelIds!, payload: { headers: payload!.headers! } };
  }

  async message(id: string): Promise<Message> {
    this.fetched.push(id);
    return this.find(id);
  }

  async archive(id: string): Promise<void> {
    const message = this.find(id);
    message.labelIds = message.labelIds!.filter((label) => label !== "INBOX" && label !== "UNREAD");
    this.archived.push(id);
  }

  async address(): Promise<string> {
    return "reader@example.com";
  }
}

export class FakeChat implements Chat {
  readonly sent: { chatId: number; text: string; messageId: number; plain: boolean; html?: boolean; replyTo?: number }[] = [];
  // Telegram numbers both sides of a chat from one counter.
  messageId = 100;

  async getUpdates(_offset?: number, _signal?: AbortSignal, _waitSeconds?: number): Promise<TelegramUpdate[]> {
    return [];
  }

  async sendMessage(chatId: number, text: string, options: { plain?: boolean; html?: boolean; ids?: number[]; replyTo?: number } = {}): Promise<number> {
    const messageId = ++this.messageId;
    options.ids?.push(messageId);
    this.sent.push({ chatId, text, messageId, plain: options.plain === true, ...(options.html ? { html: true } : {}), ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }) });
    return messageId;
  }

  async sendTyping(): Promise<void> {}

  says(text: string, from = OWNER, type = "private"): TelegramUpdate {
    const messageId = ++this.messageId;
    return { update_id: messageId, message: { message_id: messageId, chat: { id: from, type }, from: { id: from }, text } };
  }

  get texts(): string[] {
    return this.sent.map((message) => message.text);
  }
}

// The owner's playlists as YouTube's Data API answers for them: listed a page at
// a time, and an entry removed by its own id rather than the video's.
export class FakeYouTube implements GoogleCalls {
  readonly playlists: { id: string; title: string; privacy: string; items: { id: string; videoId: string; title: string }[] }[] = [];
  pageSize = 50;
  // Removals fail with this while it is set.
  refuseRemoval: string | undefined;

  save(playlist: string, videoId: string, title: string): void {
    let held = this.playlists.find((p) => p.title === playlist);
    if (!held) this.playlists.push((held = { id: `PL${this.playlists.length + 1}`, title: playlist, privacy: "private", items: [] }));
    held.items.push({ id: `item-${held.id}-${videoId}`, videoId, title });
  }

  videos(playlist: string): string[] {
    return this.playlists.find((p) => p.title === playlist)!.items.map((item) => item.videoId);
  }

  async call<T>(address: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const url = new URL(address);
    const resource = url.pathname.split("/").at(-1);
    if (init.method === "POST") {
      const body = init.body as { snippet: { title: string }; status: { privacyStatus: string } };
      this.playlists.push({ id: `PL${this.playlists.length + 1}`, title: body.snippet.title, privacy: body.status.privacyStatus, items: [] });
      return {} as T;
    }
    if (init.method === "DELETE") {
      if (this.refuseRemoval) throw new Error(this.refuseRemoval);
      for (const playlist of this.playlists) {
        playlist.items = playlist.items.filter((item) => item.id !== url.searchParams.get("id"));
      }
      return {} as T;
    }
    const items =
      resource === "playlists"
        ? this.playlists.map(({ id, title }) => ({ id, snippet: { title } }))
        : this.playlists
            .find((p) => p.id === url.searchParams.get("playlistId"))!
            .items.map(({ id, videoId, title }) => ({ id, snippet: { title }, contentDetails: { videoId } }));
    const from = Number(url.searchParams.get("pageToken") ?? 0);
    const next = from + this.pageSize;
    return { items: items.slice(from, next), ...(next < items.length ? { nextPageToken: String(next) } : {}) } as T;
  }
}

// The owner's Google calendars as the Calendar API answers for them: events carry the fields the real API sends (a description, a
// location, guests with addresses) unless the request names the fields wanted, as the API honours it, so a read that asks for no more
// than it keeps leaves them out. A calendar's id that is not held answers 404, as Google does when an id stops resolving.
export class FakeCalendar implements CalendarReader {
  readonly calendars = new Map<string, { summary: string; events: Record<string, unknown>[]; primary?: boolean }>();
  // Every address asked for, in order; the stand-in takes no method, so it can only be read.
  readonly asked: string[] = [];

  hold(id: string, summary: string, events: Record<string, unknown>[] = [], primary = false): void {
    this.calendars.set(id, { summary, events, ...(primary ? { primary } : {}) });
  }

  async call<T>(address: string): Promise<T> {
    this.asked.push(address);
    const url = new URL(address);
    const path = decodeURIComponent(url.pathname.replace("/calendar/v3", ""));
    if (path === "/users/me/calendarList") return { items: [...this.calendars].map(([id, { summary, primary }]) => ({ id, summary, ...(primary ? { primary } : {}) })) } as T;
    const entry = /^\/users\/me\/calendarList\/(.+)$/.exec(path);
    if (entry) {
      const held = this.calendars.get(entry[1]!);
      if (!held) throw new GoogleError(404, "Google answered HTTP 404: Not Found");
      return { id: entry[1], summary: held.summary } as T;
    }
    const events = /^\/calendars\/(.+)\/events$/.exec(path);
    if (!events) throw new GoogleError(404, "Google answered HTTP 404: Not Found");
    const held = this.calendars.get(events[1]!);
    if (!held) throw new GoogleError(404, "Google answered HTTP 404: Not Found");
    const min = Date.parse(url.searchParams.get("timeMin")!);
    const max = Date.parse(url.searchParams.get("timeMax")!);
    const at = (when: { date?: string; dateTime?: string } | undefined) => Date.parse(when?.dateTime ?? `${when?.date}T00:00:00-05:00`);
    const within = held.events.filter((event) => at(event.start as never) < max && at(event.end as never) > min);
    const wanted = /items\((.*)\)/.exec(url.searchParams.get("fields") ?? "")?.[1];
    const keep = wanted ? new Set(wanted.replace(/\([^)]*\)/g, "").split(",")) : undefined;
    const shown = within.map((event) =>
      keep
        ? Object.fromEntries(
            Object.entries(event)
              .filter(([key]) => keep.has(key))
              .map(([key, value]) => [key, key === "attendees" ? (value as { self?: boolean; responseStatus?: string }[]).map(({ self, responseStatus }) => ({ ...(self ? { self } : {}), responseStatus })) : value]),
          )
        : event,
    );
    return { items: shown } as T;
  }
}

export function ledger(): Ledger {
  return Ledger.open(mkdtempSync(join(tmpdir(), "tuber-test-")));
}

export function config(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000", TUBER_STATUS_DIR: mkdtempSync(join(tmpdir(), "tuber-status-")), ...env });
}
