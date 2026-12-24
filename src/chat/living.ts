// What the chat remembers between messages: one living pi durable conversation per bot, chat and gateway, in a file of its own. The
// model reads its real earlier turns from it; code adds only passive entries (the facts a tool or a lookup produced, which Telegram
// message an answer became) and never a model's sentences about a page. The file is deleted whole, never edited, because pi durable
// cannot erase what it stores: on /new, on a change of gateway, 24 hours after the last message, and when it holds 40 exchanges.
// There is no compaction and no model-written summary. The words live only in this file; the ledger holds the scope, the file's name
// and the time of the last message.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Conversation, type Cursor, type EntryId } from "@earendil-works/pi-durable";
import type { Ledger } from "../ledger.js";
import { errorText } from "../log.js";
import { openStore, runLoop, type RunStore } from "../model/loop.js";
import type { Model } from "../model/providers.js";
import { factsReply } from "./facts.js";

export const LIVING_LIMITS = {
  // Completed exchanges in one conversation; the next message starts a new one and says so.
  exchanges: 40,
  // The conversation is forgotten whole this long after its last message.
  quietMs: 24 * 3_600_000,
} as const;

const USER = "tuber.user";
const FACTS = "tuber.facts";
const SENT = "tuber.sent";
const OMIT = "tuber.omitted";
const HELD = "chat_living";
const SIDECARS = ["", "-wal", "-shm", "-journal"];
const context = BACKGROUND_CONTEXT;
// RAM-mode folders, removed when the process ends however the bot was left.
const ramFolders = new Set<string>();
process.once("exit", () => {
  for (const dir of ramFolders) rmSync(dir, { recursive: true, force: true });
});

export interface Turn {
  id: number;
  // The Telegram message number of the briefing this exchange replied to or named, if any.
  snapshot: number | null;
  // Telegram's numbers for the owner's message and for the reply that was sent.
  userMessage: number;
  replyMessage: number;
  user: string;
  reply: string;
  at: number;
  // The public subject of a lookup this exchange was, written by code from the query that was sent; null for any other exchange.
  subject: string | null;
  // An exchange about a morning digest, kept in chat/digest-turns.ts and never in the living conversation.
  digest?: true;
}

// What a slow answer must still match when it is written: nothing may be kept after /new or a change of gateway.
export interface Guard {
  epoch: number;
  scope: string;
  // The company set that may read what the answer fetches (a fixed model's company, or "any"). A lookup
  // that began under another is not sent on: the completed conversation is kept, the pending work is not.
  reader?: string;
}

interface Held {
  scope: string;
  file: string;
  // When the last message of this conversation was typed; 0 before it has one.
  last: number;
}

// The fields code keeps on a user entry, beside the words the model reads.
interface UserData {
  chat: number;
  userMessage: number;
  snapshot: number | null;
  at: number;
  words: string;
}

interface FactsData {
  chat: number;
  userMessage: number;
  replyMessage: number;
  at: number;
  words: string;
  reply: string;
  subject: string | null;
}

export interface Answered {
  text: string;
  cutOff: boolean;
  usage: { input: number; output: number };
}

const textOf = (message: AssistantMessage) => message.content.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("");

export class LivingChat {
  // Moves on every clear, so an answer that was being written when /new came is not kept.
  private cleared = 0;
  // One operation on the files at a time: an answer, a note and a deletion never overlap.
  private chain: Promise<unknown> = Promise.resolve();
  private loaded: { file: string; turns: Turn[]; exchanges: number } | undefined;
  private readonly dir: string;
  // In RAM mode the conversation lives in a folder of memory-backed storage that goes with the process, and never in the state folder.
  private ramHeld: Held | undefined;

  constructor(
    private readonly ledger: Ledger | undefined,
    private readonly stateDir: string | undefined,
    private readonly ram: boolean,
  ) {
    const disk = stateDir === undefined ? undefined : join(stateDir, "chat");
    if (ram || disk === undefined) {
      const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
      this.dir = mkdtempSync(join(base, "tuber-chat-"));
      ramFolders.add(this.dir);
    } else {
      this.dir = disk;
    }
    // What an earlier run in the other mode left is part of the conversation too: it goes, whichever mode holds the next one.
    if (ram && disk !== undefined && this.ledger) {
      this.wipeDir(disk);
      this.ledger.database.prepare("DELETE FROM settings WHERE name = ?").run(HELD);
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  get epoch(): number {
    return this.cleared;
  }

  // The folder a RAM-mode conversation lives in, removed when the bot ends.
  close(): void {
    if (this.ram || this.stateDir === undefined) rmSync(this.dir, { recursive: true, force: true });
  }

  private get held(): Held | undefined {
    if (this.ram || this.stateDir === undefined || !this.ledger) return this.ramHeld;
    const value = this.ledger.setting(HELD);
    if (value === undefined) return undefined;
    try {
      return JSON.parse(value) as Held;
    } catch {
      return undefined;
    }
  }

  private setHeld(held: Held | undefined): void {
    if (this.ram || this.stateDir === undefined || !this.ledger) {
      this.ramHeld = held;
      return;
    }
    if (held === undefined) this.ledger.database.prepare("DELETE FROM settings WHERE name = ?").run(HELD);
    else this.ledger.setSetting(HELD, JSON.stringify(held));
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private wipeDir(dir: string): void {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) if (/^chat-[0-9a-f]+\.sqlite(-wal|-shm|-journal)?$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  private wipe(): void {
    this.loaded = undefined;
    this.wipeDir(this.dir);
  }

  // Deletes every file the held conversation does not own: what a gateway change left, and what a crash between a file and its
  // record left.
  sweep(): void {
    const keep = this.held?.file;
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      const stem = name.replace(/(-wal|-shm|-journal)$/, "");
      if (/^chat-[0-9a-f]+\.sqlite$/.test(stem) && stem !== keep) rmSync(join(this.dir, name), { force: true });
    }
  }

  // Everything kept belongs to one bot, chat and gateway, named by `key`. Asked for another, the old conversation's file is
  // deleted: switching back does not bring it back. True when it was dropped because the scope is another one.
  scope(key: string): boolean {
    const held = this.held;
    if (held?.scope === key) return false;
    this.cleared++;
    this.wipe();
    this.setHeld({ scope: key, file: `chat-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.sqlite`, last: 0 });
    return true;
  }

  // /new, and a change of gateway: the file is deleted. The scope stays, so the next message starts a new conversation under it.
  async clear(): Promise<void> {
    this.cleared++;
    await this.serial(async () => {
      this.wipe();
      const held = this.held;
      if (held) this.setHeld({ ...held, last: 0 });
    });
  }

  // Run on every message and on a timer, so nothing outlives its quiet day because the owner went silent.
  async expire(now: number): Promise<void> {
    await this.serial(async () => {
      this.sweep();
      const held = this.held;
      if (held && held.last > 0 && now - held.last >= LIVING_LIMITS.quietMs) {
        this.wipe();
        this.setHeld({ ...held, last: 0 });
      }
    });
  }

  private storeFor(held: Held, requestId: string): RunStore {
    return { file: join(this.dir, held.file), requestId };
  }

  private async withConversation<T>(held: Held, use: (conversation: Conversation) => Promise<T>): Promise<T> {
    const storage = await openStore({ file: join(this.dir, held.file), requestId: "" });
    const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry(), settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } }, context);
    try {
      return await use(await harness.root(context));
    } finally {
      await harness.close(context);
    }
  }

  private async read(held: Held): Promise<{ turns: Turn[]; exchanges: number }> {
    if (this.loaded?.file === held.file) return this.loaded;
    if (!existsSync(join(this.dir, held.file))) return { turns: [], exchanges: 0 };
    const found = await this.withConversation(held, async (conversation) => {
      const pending = new Map<number, Turn>();
      const turns: Turn[] = [];
      let exchanges = 0;
      let last: Turn | undefined;
      for (let cursor: Cursor | undefined; ; ) {
        const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
        for (const entry of page.items) {
          if (entry.kind === USER) {
            const data = entry.data as unknown as UserData;
            exchanges++;
            last = { id: turns.length + pending.size, snapshot: data.snapshot, userMessage: data.userMessage, replyMessage: 0, user: data.words, reply: "", at: data.at, subject: null };
            pending.set(data.userMessage, last);
          } else if (entry.kind === "pi.assistant" && last) {
            for (const message of (entry.model ?? []) as unknown as AssistantMessage[]) last.reply = textOf(message);
          } else if (entry.kind === SENT) {
            const data = entry.data as unknown as { userMessage: number; replyMessage: number };
            const turn = pending.get(data.userMessage);
            if (turn) {
              turn.replyMessage = data.replyMessage;
              turns.push(turn);
              pending.delete(data.userMessage);
            }
          } else if (entry.kind === OMIT) {
            const data = entry.data as unknown as { userMessage: number };
            if (pending.delete(data.userMessage)) exchanges--;
          } else if (entry.kind === FACTS) {
            const data = entry.data as unknown as FactsData;
            exchanges++;
            turns.push({ id: turns.length + pending.size, snapshot: null, userMessage: data.userMessage, replyMessage: data.replyMessage, user: data.words, reply: data.reply, at: data.at, subject: data.subject });
          }
        }
        if (!page.next) break;
        cursor = page.next;
      }
      return { turns, exchanges };
    });
    this.loaded = { file: held.file, ...found };
    return found;
  }

  // Oldest first; only exchanges whose question came before `before` was sent. A reply that came after it had not been read
  // yet, so such a turn carries the question alone.
  async turns(chatId: number, now: number, before = Number.MAX_SAFE_INTEGER): Promise<Turn[]> {
    await this.expire(now);
    return this.serial(async () => {
      const held = this.held;
      if (!held) return [];
      const { turns } = await this.read(held);
      return turns
        .filter((turn) => turn.userMessage < before)
        .sort((a, b) => a.userMessage - b.userMessage)
        .map((turn) => ({ ...turn, reply: turn.replyMessage < before ? turn.reply : "", subject: turn.replyMessage >= before ? null : turn.subject }));
    });
  }

  // Whether the conversation holds as many exchanges as it may: the next message then starts a new one.
  async full(now: number): Promise<boolean> {
    await this.expire(now);
    return this.serial(async () => {
      const held = this.held;
      return held !== undefined && (await this.read(held)).exchanges >= LIVING_LIMITS.exchanges;
    });
  }

  private current(guard?: Guard): Held | undefined {
    const held = this.held;
    if (!held) return undefined;
    if (guard && (guard.epoch !== this.cleared || held.scope !== guard.scope)) return undefined;
    return held;
  }

  // One message and its answer, in the conversation. `message` is what the model reads as the person's turn; `words` is what they typed.
  // The same request id after a restart finds the answer already in the file and makes no second request.
  async answer(
    model: Model,
    request: { chatId: number; messageId: number; snapshot: number | null; at: number; words: string; message: string; instructions: string; maxTokens: number; signal: AbortSignal; requestId: string },
    guard: Guard,
  ): Promise<Answered> {
    return this.serial(async () => {
      const held = this.current(guard);
      if (!held) throw new Error("the conversation this message began in is no longer held");
      this.loaded = undefined;
      this.setHeld({ ...held, last: request.at });
      const data: UserData = { chat: request.chatId, userMessage: request.messageId, snapshot: request.snapshot, at: request.at, words: request.words };
      try {
        await this.abandon(held, request.messageId);
        const result = await runLoop(model, {
          instructions: request.instructions,
          message: request.message,
          tools: [],
          maxTurns: 1,
          maxTokens: request.maxTokens,
          signal: request.signal,
          store: this.storeFor(held, request.requestId),
          entry: { kind: USER, data: data as never },
          living: true,
        });
        return { text: result.text, cutOff: result.cutOff, usage: result.usage };
      } catch (err) {
        // A message the model never answered is not part of the conversation: it is hidden from what the model reads next.
        await this.omit(held, request.messageId).catch((failure: unknown) => console.error(`could not hide an unanswered message: ${errorText(failure)}`));
        throw err;
      } finally {
        this.loaded = undefined;
      }
    });
  }

  // A message whose process was killed and never answered, and which was given up, leaves its run interrupted in the file, and pi
  // would hold every later message behind it. The run is aborted and the message hidden before the next one is sent.
  private async abandon(held: Held, current: number): Promise<void> {
    if (!existsSync(join(this.dir, held.file))) return;
    await this.withConversation(held, async (conversation) => {
      let open: { id: EntryId; userMessage: number } | undefined;
      for (let cursor: Cursor | undefined; ; ) {
        const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
        for (const entry of page.items) {
          if (entry.kind === USER) open = { id: entry.id, userMessage: (entry.data as unknown as UserData).userMessage };
          else if (entry.kind === "pi.assistant" || entry.kind === SENT || entry.kind === OMIT) open = undefined;
        }
        if (!page.next) break;
        cursor = page.next;
      }
      if (!open || open.userMessage === current) return;
      await conversation.abort(context);
      await (await conversation.submit({ type: "write", entry: { kind: OMIT, data: { userMessage: open.userMessage }, edits: [{ target: open.id, action: "omit" }] } }, context)).wait(context);
    });
  }

  private async omit(held: Held, userMessage: number): Promise<void> {
    await this.withConversation(held, async (conversation) => {
      for (let cursor: Cursor | undefined; ; ) {
        const page = await conversation.entries({ order: "ascending" }, 100, cursor, context);
        const target = page.items.find((entry) => entry.kind === USER && (entry.data as unknown as UserData | undefined)?.userMessage === userMessage);
        if (target) {
          await (await conversation.submit({ type: "write", entry: { kind: OMIT, data: { userMessage }, edits: [{ target: target.id, action: "omit" }] } }, context)).wait(context);
          return;
        }
        if (!page.next) return;
        cursor = page.next;
      }
    });
  }

  // The answer's Telegram number, once it was sent. An exchange with no such mark is one the person may never have read, so code
  // does not treat it as one.
  async sent(chatId: number, userMessage: number, replyMessage: number, guard: Guard): Promise<void> {
    await this.serial(async () => {
      const held = this.current(guard);
      if (!held) return;
      await this.withConversation(held, async (conversation) => {
        await (await conversation.submit({ type: "write", entry: { kind: SENT, data: { chat: chatId, userMessage, replyMessage } } }, context)).wait(context);
      });
      this.loaded = undefined;
    });
  }

  // What a tool or a lookup produced, as passive facts code wrote: the person's words and the titles, versions, dates and links, never a
  // summary. A user-role entry the model reads on its next turn, from code and not from the person.
  async note(chatId: number, turn: { userMessage: number; replyMessage: number; words: string; facts: string[]; at: number; subject?: string | null }, guard: Guard): Promise<void> {
    await this.serial(async () => {
      const held = this.current(guard);
      if (!held) return;
      this.setHeld({ ...held, last: turn.at });
      const reply = factsReply(turn.facts);
      const data: FactsData = { chat: chatId, userMessage: turn.userMessage, replyMessage: turn.replyMessage, at: turn.at, words: turn.words, reply, subject: turn.subject ?? null };
      const content = `Recorded by code, not said by the person, for their message "${turn.words}":\n${reply}`;
      await this.withConversation(held, async (conversation) => {
        await (await conversation.submit({ type: "write", entry: { kind: FACTS, data: data as never, model: [{ role: "user", content, timestamp: turn.at }] } }, context)).wait(context);
      });
      this.loaded = undefined;
    });
  }
}
