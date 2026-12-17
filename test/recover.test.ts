import assert from "node:assert/strict";
import { test } from "node:test";
import { formatImport, Importer } from "../src/importer.js";
import { recover } from "../src/recover.js";
import { Gmail, ledger, Library } from "./fakes.js";
import { mail, newsletter, PARAGRAPH, PAYWALL, POST_URL } from "./mail.js";

// Intent: the remit, "If a submit hits a paywall, a 403 or a login wall, recover
// the full text from Gmail on your own" and "Never bypass a paywall: no cookies,
// archive sites or mirror sites. If the email is also cut off, say so and keep
// the preview."

// The two markers a paywalled Substack post's page carries.
const PAGE = `<script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script><div data-testid="paywall"></div>`;

function setup(page = PAGE) {
  const library = new Library();
  const gmail = new Gmail();
  const store = ledger();
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: init.headers as Record<string, string> });
    return new Response(page);
  }) as typeof fetch;
  const deps = { client: library, mailbox: gmail, ledger: store, baseUrl: "https://readinglite.ai", send };
  const importer = new Importer(library, store, {
    baseUrl: deps.baseUrl,
    sleep: async () => {},
    recover: (raw, result) => recover(deps, raw, result),
  });
  return { library, gmail, importer, requests };
}

test("a paywalled preview gets the full text from the email, beside the preview", async () => {
  const { library, gmail, importer, requests } = setup();
  gmail.deliver(newsletter());

  const reply = formatImport(await importer.import(POST_URL));

  assert.match(reply, /The page is not free to read, so I staged the full text from your email: \[On keeping a notebook\]\(https:\/\/readinglite\.ai\/inbox\/in_new\d+\)$/);
  assert.match(library.stagedFor(`${POST_URL}#from-email`)!, /a second place to look/);
  assert.deepEqual(library.deleted, []);
  assert.deepEqual(gmail.archived, ["msg1"]);
  // One anonymous request for the page: no cookies and no other source.
  assert.deepEqual(requests, [{ url: POST_URL, headers: { "user-agent": "tuber" } }]);
});

test("a page reading-lite was refused is filled from the email under its own address", async () => {
  const { library, gmail, importer } = setup();
  library.add({ id: "rd_old", status: "failed", url: POST_URL });
  // The retry is refused as the first attempt was.
  library.processing = ["failed"];
  library.failure = "bad response status 403";
  gmail.deliver(newsletter());

  await importer.import(POST_URL);

  assert.match(library.stagedFor(POST_URL)!, /a second place to look/);
});

test("an email that is also cut off is said so, and the preview is kept", async () => {
  const { library, gmail, importer } = setup();
  gmail.deliver(newsletter({ body: `<p>${PARAGRAPH}</p>${PAYWALL}` }));

  const reply = formatImport(await importer.import(POST_URL));

  assert.match(reply, /The email stops at the paywall too, so there is no full text to add\.$/);
  assert.deepEqual(library.inbox, []);
  assert.deepEqual(gmail.archived, []);
});

test("an email for another post is never used", async () => {
  const { library, gmail, importer } = setup();
  gmail.deliver(newsletter({ headers: { "List-Post": "<https://adawrites.substack.com/p/another-post>" }, subject: "How to do great work" }));
  gmail.deliver(mail({ id: "note", subject: "on keeping a notebook", html: "<p>Notes</p>" }));

  const reply = formatImport(await importer.import(POST_URL));

  assert.match(reply, /I found no email with this post\.$/);
  assert.deepEqual(library.inbox, []);
});

test("a free post costs no look at the mail", async () => {
  const { gmail, importer } = setup(`<script type="application/ld+json">{"isAccessibleForFree":true}</script>`);
  gmail.deliver(newsletter());

  const reply = formatImport(await importer.import(POST_URL));

  assert.doesNotMatch(reply, /email/);
  assert.deepEqual(gmail.searched, []);
});
