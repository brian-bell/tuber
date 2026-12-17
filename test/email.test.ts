import assert from "node:assert/strict";
import { test } from "node:test";
import { cutOff, mailHeaders, mailMarkdown, webAddress } from "../src/email.js";
import { mail, newsletter, PARAGRAPH, PAYWALL, POST_URL, redirect } from "./mail.js";

// Intent: the agent's spec, "Full email HTML to Markdown in code, staged on the
// post's web URL", and the remit's "never invent body text" and "If the email is
// also cut off, say so".

const never = async (): Promise<Response> => {
  throw new Error("no request was expected");
};

test("an email becomes its own words as Markdown, without what a reader never sees", () => {
  const markdown = mailMarkdown(
    newsletter({ body: `<p>${PARAGRAPH}</p><ul><li>one pen</li></ul><p><a href="${redirect("https://example.com/index-cards")}">Index cards</a></p>` }),
  );

  assert.equal(
    markdown,
    `# [On keeping a notebook](${POST_URL})\n\n${PARAGRAPH}\n\n-   one pen\n\n[Index cards](https://example.com/index-cards)`,
  );
});

test("a paywall notice at the end marks the email as cut off, a quoted one earlier does not", () => {
  assert.equal(cutOff(mailMarkdown(newsletter({ body: `<p>${PARAGRAPH}</p>${PAYWALL}` }))), true);

  const quoted = `<p>Every paywall says "Keep reading with a 7-day free trial", and I wondered why.</p>${`<p>${PARAGRAPH}</p>`.repeat(30)}`;
  assert.equal(cutOff(mailMarkdown(newsletter({ body: quoted }))), false);
});

test("the post's address comes from List-Post without asking anyone", async () => {
  assert.deepEqual(await webAddress(newsletter(), never), { url: POST_URL, web: true });
});

test("a view-in-browser link is followed to the page, and the page is not requested", async () => {
  const page = "https://us7.campaign-archive.com/?u=1a2b&id=3c4d&e=subscriber9&utm_source=mail";
  const requests: string[] = [];
  const send = (async (url: URL, init: RequestInit) => {
    requests.push(`${init.method} ${url}`);
    return new Response(null, { status: 302, headers: { location: page } });
  }) as typeof fetch;

  const address = await webAddress(
    mail({ from: "The Garden <news@garden.example>", html: `<a href="https://garden.us7.list-manage.com/track/click?u=1a2b">View this email in your browser</a>` }),
    send,
  );

  assert.deepEqual(address, { url: "https://us7.campaign-archive.com/?u=1a2b&id=3c4d", web: true });
  assert.deepEqual(requests, ["HEAD https://garden.us7.list-manage.com/track/click?u=1a2b"]);
});

test("an email with no web address is named by a link that opens it in Gmail", async () => {
  const address = await webAddress(mail({ id: "m7", html: "<p>Hello</p>" }), never);

  assert.deepEqual(address, { url: "https://mail.google.com/mail/u/0/#search/rfc822msgid%3Am7%40mail.example.com", web: false });
});

test("an encoded sender and subject are read as text", () => {
  const headers = mailHeaders(
    mail({ from: "=?utf-8?q?Jos=C3=A9?= <Jose@Example.com>", subject: "=?UTF-8?B?Q2Fmw6k=?= =?UTF-8?B?IG5vdGVz?=", html: "" }),
  );

  assert.deepEqual([headers.fromName, headers.fromAddress, headers.subject], ["José", "jose@example.com", "Café notes"]);
});
