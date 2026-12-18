import { errorText } from "./log.js";

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  entities?: { type: string; url?: string }[];
  caption_entities?: { type: string; url?: string }[];
  // Set on a forwarded message, by the current and the older Bot API.
  forward_origin?: unknown;
  forward_date?: number;
  // Set when an inline bot composed the message: the sender is the owner but the
  // words are not typed by them.
  via_bot?: unknown;
  // The message this one answers, in the same chat.
  reply_to_message?: { message_id: number };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface Chat {
  // Waits up to that many seconds for a message when there is none.
  getUpdates(offset: number, signal: AbortSignal, waitSeconds?: number): Promise<TelegramUpdate[]>;
  // The sent message's number, which orders it against the owner's messages.
  // plain sends the text exactly as given: no link is made from its markdown.
  // html sends Telegram HTML as made, which the caller has already escaped.
  // ids, when given, collects the number of every part sent, in order.
  // replyTo sends the first part as a reply to that message, which a slow answer uses to stay with its question.
  sendMessage(chatId: number, markdown: string, options?: { plain?: boolean; html?: boolean; ids?: number[]; replyTo?: number }): Promise<number>;
  sendTyping(chatId: number): Promise<void>;
}

const POLL_SECONDS = 50;
// Telegram refuses longer messages.
const MESSAGE_LIMIT = 4096;

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Only links are formatted; everything else, titles included, is shown as typed.
export function toTelegramHtml(markdown: string): string {
  return escapeHtml(markdown).replace(/\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
}

export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    // Break between lines so that no link is cut in half.
    const cut = rest.lastIndexOf("\n", limit);
    const at = cut > 0 ? cut : limit;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n+/, "");
  }
  parts.push(rest);
  return parts;
}

export class TelegramClient implements Chat {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, body: unknown, signal: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new Error(`Telegram ${method}: ${errorText(err)}`);
    }
    const answer = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!res.ok || !answer?.ok) throw new Error(`Telegram ${method}: ${answer?.description ?? `HTTP ${res.status}`}`);
    return answer.result as T;
  }

  getUpdates(offset: number, signal: AbortSignal, waitSeconds = POLL_SECONDS): Promise<TelegramUpdate[]> {
    return this.call(
      "getUpdates",
      { offset, timeout: waitSeconds, allowed_updates: ["message"] },
      AbortSignal.any([signal, AbortSignal.timeout((waitSeconds + 15) * 1000)]),
    );
  }

  async sendMessage(chatId: number, markdown: string, options: { plain?: boolean; html?: boolean; ids?: number[]; replyTo?: number } = {}): Promise<number> {
    let messageId = 0;
    let first = true;
    for (const part of splitMessage(markdown)) {
      const sent = await this.call<{ message_id: number }>(
        "sendMessage",
        {
          chat_id: chatId,
          link_preview_options: { is_disabled: true },
          ...(first && options.replyTo !== undefined ? { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } } : {}),
          ...(options.plain ? { text: part } : { text: options.html ? part : toTelegramHtml(part), parse_mode: "HTML" }),
        },
        AbortSignal.timeout(30_000),
      );
      first = false;
      messageId = sent.message_id;
      options.ids?.push(messageId);
    }
    return messageId;
  }

  async sendTyping(chatId: number): Promise<void> {
    await this.call("sendChatAction", { chat_id: chatId, action: "typing" }, AbortSignal.timeout(10_000));
  }
}
