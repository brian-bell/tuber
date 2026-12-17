import assert from "node:assert/strict";
import { test } from "node:test";
import { editSenders } from "../src/newsletters.js";
import { ReadingLiteError } from "../src/readinglite.js";
import { INBOX_BUDGET_BYTES } from "../src/sources/document.js";
import { listSweep, sweep, type SweepDeps } from "../src/sweep.js";
import { Gmail, ledger, Library } from "./fakes.js";
import { mail, newsletter, PARAGRAPH, PAYWALL, POST_URL } from "./mail.js";

// Intent: the remit, "archive + mark read as soon as full text staged or a
// reading exists", "stay silent when nothing changed, else report with markdown
// link lines", "Don't promote inbox items"; the agent's spec, "Remove INBOX and
// UNREAD once staged or a reading exists" and "a listing-only run first".

// A post's page that is free to read.
const open = (async () => new Response(`<script type="application/ld+json">{"isAccessibleForFree":true}</script>`)) as typeof fetch;

function setup(options: Partial<SweepDeps> = {}) {
  const library = new Library();
  const gmail = new Gmail();
  const store = ledger();
  const deps: SweepDeps = { client: library, mailbox: gmail, ledger: store, baseUrl: "https://readinglite.ai", send: open, ...options };
  return { deps, library, gmail, store };
}

test("a newsletter is staged under the post's address, then archived and reported once", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(newsletter());

  assert.deepEqual((await sweep(deps)).lines, ["[On keeping a notebook](https://readinglite.ai/inbox/in_new1)"]);
  assert.match(library.stagedFor(POST_URL)!, /a second place to look/);
  assert.deepEqual(gmail.archived, ["msg1"]);
  assert.deepEqual((await sweep(deps)).lines, []);
});

test("skipped senders and ordinary mail stay in the inbox, unread and unmentioned", async () => {
  const { deps, library, gmail, store } = setup();
  store.setSetting("skip_list", JSON.stringify(["The Weekly Ledger"]));
  gmail.deliver(
    newsletter({ id: "skip", from: "The Weekly Ledger <weeklyledger@substack.com>" }),
    mail({ id: "friend", from: "A Friend <friend@example.com>", html: "<p>Lunch?</p>" }),
  );

  assert.deepEqual((await sweep(deps)).lines, []);
  assert.deepEqual(library.inbox, []);
  assert.deepEqual(gmail.archived, []);
  // Their text is never downloaded.
  assert.deepEqual(gmail.fetched, []);
});

test("a kept sender's mail is imported even when the rules would leave it", async () => {
  const { deps, library, gmail, store } = setup();
  editSenders(store, "keep", "add", "Garden Notes");
  // Neither List-Unsubscribe nor List-Id: the rules take this for mail to the owner.
  gmail.deliver(mail({ from: "Garden Notes <post@garden.example>", subject: "Pruning in winter", html: `<p>${PARAGRAPH}</p>` }));

  assert.equal((await sweep(deps)).lines.length, 1);
  assert.deepEqual(library.inbox.map((item) => item.title), ["Pruning in winter"]);
  assert.deepEqual(gmail.archived, ["msg1"]);
});

test("an email that stops at a paywall stays, and is mentioned once", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(newsletter({ body: `<p>${PARAGRAPH}</p>${PAYWALL}` }));

  assert.deepEqual((await sweep(deps)).lines, [
    'Stops at a paywall, so it stays in your Gmail inbox: "On keeping a notebook" from Ada Writes',
  ]);
  assert.deepEqual((await sweep(deps)).lines, []);
  assert.deepEqual(library.inbox, []);
  assert.deepEqual(gmail.archived, []);
});

test("a post already saved is not staged again, and its email is archived", async () => {
  const { deps, library, gmail } = setup();
  library.add({ id: "rd_old", status: "ready", url: POST_URL, title: "On keeping a notebook" });
  gmail.deliver(newsletter());

  assert.deepEqual((await sweep(deps)).lines, [
    "Already in your library: [On keeping a notebook](https://readinglite.ai/readings/rd_old)",
  ]);
  assert.deepEqual(library.inbox, []);
  assert.deepEqual(gmail.archived, ["msg1"]);
});

test("a saved preview of a paywalled post does not stand in for the email's full text", async () => {
  const closed = (async () => new Response(`<div data-testid="paywall">Subscribe</div>`)) as typeof fetch;
  const { deps, library, gmail } = setup({ send: closed });
  library.add({ id: "rd_preview", status: "ready", url: POST_URL, title: "On keeping a notebook" });
  gmail.deliver(newsletter());

  await sweep(deps);

  assert.match(library.stagedFor(`${POST_URL}#from-email`)!, /a second place to look/);
  assert.deepEqual(gmail.archived, ["msg1"]);
});

test("an email too long for the inbox is cut short, says so and stays", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(newsletter({ body: `<p>${PARAGRAPH}</p>`.repeat(1_500) }));

  const [line] = (await sweep(deps)).lines;

  assert.match(line!, /^Too long for the inbox/);
  const staged = library.stagedFor(POST_URL)!;
  assert.match(staged, /^> Cut short to fit reading-lite's 128,000-byte inbox limit/);
  assert.match(staged, /The rest is missing\.\n$/);
  assert.ok(Buffer.byteLength(staged) > INBOX_BUDGET_BYTES - 4_000);
  assert.deepEqual(gmail.archived, []);
});

test("a failed import keeps the email, is told once and is tried again", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(newsletter());
  const stage = library.importMarkdown.bind(library);
  library.importMarkdown = async () => {
    throw new ReadingLiteError(429, "inbox_full");
  };

  assert.deepEqual((await sweep(deps)).lines, ['Could not import "On keeping a notebook" from Ada Writes: inbox_full']);
  assert.deepEqual((await sweep(deps)).lines, []);
  assert.deepEqual(gmail.archived, []);
  library.importMarkdown = stage;
  assert.equal((await sweep(deps)).lines.length, 1);
  assert.deepEqual(gmail.archived, ["msg1"]);
});

// Intent: the status records count each run by the kind of thing that happened
// to each email, not by reading the chat's words.
test("a run counts its emails by what happened to each", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(
    newsletter({ id: "new" }),
    newsletter({ id: "paywalled", body: `<p>${PARAGRAPH}</p>${PAYWALL}`, subject: "A closed one" }),
  );
  library.add({ id: "rd_old", status: "ready", url: POST_URL, title: "On keeping a notebook" });

  const first = await sweep(deps);
  assert.deepEqual(first.counts, { "cut-off": 1, exists: 1 });
  assert.deepEqual([...first.status].sort(), [
    "Already in the library: [On keeping a notebook](https://readinglite.ai/readings/rd_old)",
    'Stops at a paywall, left in the Gmail inbox: "A closed one" from Ada Writes',
  ]);
  assert.deepEqual((await sweep(deps)).counts, {});


  const trouble = setup();
  trouble.gmail.deliver(newsletter());
  trouble.library.importMarkdown = async () => {
    throw new ReadingLiteError(429, "inbox_full");
  };
  const told = await sweep(trouble.deps);
  assert.deepEqual(told.counts, { problem: 1 });
  assert.deepEqual(told.status, ['Could not import "On keeping a notebook" from Ada Writes: inbox_full']);
  // The same trouble again adds no line to the chat, and is still counted and told.
  const again = await sweep(trouble.deps);
  assert.deepEqual([again.lines, again.counts, again.status.length], [[], { problem: 1 }, 1]);
});

test("a refused token stops the sweep instead of failing every email", async () => {
  const { deps, library, gmail } = setup();
  gmail.deliver(newsletter());
  library.lookup = async () => {
    throw new ReadingLiteError(401, "bad or missing token");
  };

  await assert.rejects(sweep(deps), /bad or missing token/);
  assert.deepEqual(gmail.archived, []);
});

const unclear = () =>
  mail({ id: "shop", from: "Shop <hello@shop.example>", subject: "Spring sale", headers: { "List-Unsubscribe": "<https://shop.example/u>" }, html: "<p>Sale</p>" });

test("an unclear email stays without a model, and follows the model with one", async () => {
  const without = setup();
  without.gmail.deliver(unclear());
  assert.deepEqual((await sweep(without.deps)).lines, []);
  assert.deepEqual(without.gmail.archived, []);

  let asked = 0;
  const judged = setup({ judge: async () => (asked++, "other") });
  judged.gmail.deliver(unclear());
  await sweep(judged.deps);
  await sweep(judged.deps);
  assert.equal(asked, 1);
  assert.deepEqual(judged.gmail.archived, []);
});

test("listing says what a sweep would do and changes nothing", async () => {
  const { deps, library, gmail, store } = setup();
  gmail.deliver(newsletter(), mail({ id: "friend", from: "A Friend <friend@example.com>", subject: "Lunch", html: "" }));

  const lines = await listSweep(deps);

  assert.match(lines[0]!, /^import  "On keeping a notebook" from Ada Writes <adawrites@substack\.com>  \d+ bytes  https:\/\/adawrites\.substack\.com\/p\/on-keeping-a-notebook$/);
  assert.equal(lines[1], 'leave  "Lunch" from A Friend <friend@example.com>');
  assert.deepEqual(library.inbox, []);
  assert.deepEqual(gmail.archived, []);
  assert.equal(store.mail("msg1"), undefined);
  assert.equal(store.mail("friend"), undefined);
});
