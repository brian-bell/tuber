// The Gmail API calls the agent makes. It can list, read and relabel mail; the
// permission it holds could also send, and no code here does.
import type { GoogleAuth } from "./google.js";

export interface MessagePart {
  mimeType?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: MessagePart[];
}

export interface Message {
  id: string;
  labelIds?: string[];
  payload?: MessagePart;
}

export interface Mailbox {
  // Ids of messages matching a Gmail search, newest first.
  search(query: string, limit: number): Promise<string[]>;
  // Headers only, so that mail which is not imported is never downloaded.
  headers(id: string): Promise<Message>;
  message(id: string): Promise<Message>;
  // Takes the message out of the inbox and marks it read.
  archive(id: string): Promise<void>;
  address(): Promise<string>;
}

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
export const HEADER_NAMES = [
  "From",
  "Subject",
  "Date",
  "Message-ID",
  "List-Id",
  "List-Post",
  "List-Unsubscribe",
  "X-Beehiiv-Type",
];

export class GmailClient implements Mailbox {
  constructor(private readonly auth: GoogleAuth) {}

  async search(query: string, limit: number): Promise<string[]> {
    const ids: string[] = [];
    let page: string | undefined;
    do {
      const params = new URLSearchParams({ q: query, maxResults: String(Math.min(limit - ids.length, 100)) });
      if (page) params.set("pageToken", page);
      const out = await this.auth.call<{ messages?: { id: string }[]; nextPageToken?: string }>(`${BASE}/messages?${params}`);
      ids.push(...(out.messages ?? []).map((message) => message.id));
      page = out.nextPageToken;
    } while (page && ids.length < limit);
    return ids.slice(0, limit);
  }

  headers(id: string): Promise<Message> {
    const params = new URLSearchParams({ format: "metadata" });
    for (const name of HEADER_NAMES) params.append("metadataHeaders", name);
    return this.auth.call<Message>(`${BASE}/messages/${encodeURIComponent(id)}?${params}`);
  }

  async message(id: string): Promise<Message> {
    const message = await this.auth.call<Message>(`${BASE}/messages/${encodeURIComponent(id)}?format=full`);
    // A large body is left out of the message and fetched by its own id.
    const fill = async (part: MessagePart): Promise<void> => {
      if (part.mimeType?.startsWith("text/") && part.body?.attachmentId && !part.body.data) {
        const url = `${BASE}/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`;
        part.body.data = (await this.auth.call<{ data: string }>(url)).data;
      }
      for (const child of part.parts ?? []) await fill(child);
    };
    if (message.payload) await fill(message.payload);
    return message;
  }

  async archive(id: string): Promise<void> {
    await this.auth.call(`${BASE}/messages/${encodeURIComponent(id)}/modify`, {
      method: "POST",
      body: { removeLabelIds: ["INBOX", "UNREAD"] },
    });
  }

  async address(): Promise<string> {
    return (await this.auth.call<{ emailAddress: string }>(`${BASE}/profile`)).emailAddress;
  }
}
