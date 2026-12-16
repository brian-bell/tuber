// Gmail messages in the shape the API returns them, with the headers and markup
// the publishing services send. The words are made up; no real mail is here.
import type { Message } from "../src/gmail.js";

const encode = (text: string) => Buffer.from(text, "utf8").toString("base64url");

export interface Mail {
  id?: string;
  from?: string;
  subject?: string;
  // Headers beyond From, Subject and Message-ID.
  headers?: Record<string, string>;
  html: string;
}

export function mail({ id = "msg1", from = "Ada Writes <adawrites@substack.com>", subject = "On keeping a notebook", headers = {}, html }: Mail): Message {
  const all = { From: from, Subject: subject, "Message-ID": `<${id}@mail.example.com>`, ...headers };
  return {
    id,
    payload: {
      mimeType: "multipart/alternative",
      headers: Object.entries(all).map(([name, value]) => ({ name, value })),
      parts: [
        { mimeType: "text/plain", body: { data: encode("View this post on the web") } },
        { mimeType: "text/html", headers: [{ name: "Content-Type", value: 'text/html; charset="utf-8"' }], body: { data: encode(html) } },
      ],
    },
  };
}

export const POST_URL = "https://adawrites.substack.com/p/on-keeping-a-notebook";

// Substack's redirect links carry the address beside a token for the subscriber.
export const redirect = (url: string) =>
  `https://substack.com/redirect/2/${encode(JSON.stringify({ e: url, p: 171000000, s: 2400000, f: true }))}.Zm9v?r=abc12`;

export const PARAGRAPH =
  "I keep one notebook for everything, because a second one is a second place to look. The pages are numbered and the last four hold an index.";

export const PAYWALL = `<div class="paywall-jump"></div>
<table role="presentation"><tr><td><h2>Keep reading with a 7-day free trial</h2>
<p>Subscribe to <span>Ada Writes</span> to keep reading this post and get 7 days of free access to the full post archives.</p>
<p><a href="https://substack.com/subscribe">Start your free trial</a></p></td></tr></table>`;

export function newsletter(options: Partial<Mail> & { body?: string } = {}): Message {
  const { body = `<p>${PARAGRAPH}</p>`, headers, ...rest } = options;
  return mail({
    headers: {
      "List-Post": `<${POST_URL}>`,
      "List-Unsubscribe": "<https://adawrites.substack.com/action/disable_email?token=abc>",
      "List-Id": "<adawrites.substack.com>",
      ...headers,
    },
    html: `<html><head><style>.a{color:red}</style></head><body>
<div style="display:none;max-height:0px;overflow:hidden">A preview line for the inbox&#847;&zwnj;&#847;&zwnj;</div>
<table role="presentation" width="100%"><tr><td>
<h1><a href="${redirect(POST_URL)}">On keeping a notebook</a></h1>
${body}
<img src="https://email.mg1.substack.com/o/eJxMkE1" width="1" height="1" alt="">
</td></tr></table></body></html>`,
    ...rest,
  });
}
