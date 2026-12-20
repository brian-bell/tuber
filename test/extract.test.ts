import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserFetch } from "../src/repair/browser.js";
import { extractArticle } from "../src/repair/extract.js";
import { ARTICLE, fixture, page } from "./recorded.js";

// Intent: the remit's "Never bypass a paywall ... keep the preview" and "never
// invent body text".

const ADDRESS = "https://en.wikipedia.org/wiki/Tittle";

test("an article is read out of its page, with links that work away from the site", () => {
  const article = extractArticle(ARTICLE, ADDRESS);

  assert.equal(article.title, "Tittle");
  // The page writes its footnote links as "#cite_note-1".
  assert.match(article.markdown, /\]\(https:\/\/en\.wikipedia\.org\/wiki\/Tittle#cite_note-1\)/);
  assert.doesNotMatch(article.markdown, /\]\(#/);
});

test("a page its publisher marks as paid is refused, preview and all", () => {
  const paid = ARTICLE.replace("</head>", `${fixture("paywall-ld-json.html")}</head>`);

  assert.throws(() => extractArticle(paid, ADDRESS), /paywall/);
});

// example.com's whole page.
test("a page with no article text is not staged as one", () => {
  const shell =
    "<!doctype html><html><head><title>Example Domain</title></head><body><div><h1>Example Domain</h1>" +
    "<p>This domain is for use in documentation examples without needing permission.</p></div></body></html>";

  assert.throws(() => extractArticle(shell, "https://example.com/"), /no article text/);
});

test("the browser service is sent one address and its page is read back", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tuber-browser-")), "sock");
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.once("data", (data) => {
      received.push(String(data));
      socket.end(JSON.stringify(page(ADDRESS, ARTICLE)));
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const answer = await browserFetch(path)(ADDRESS);

    assert.deepEqual(received, [`${ADDRESS}\n`]);
    assert.equal(answer.body, ARTICLE);
  } finally {
    server.close();
  }
});

// Intent: "tuber should be able to browse the web to answer questions": a lookup asks for its next pages the moment it gives up
// on slow ones, whose processes took 30 to 235 ms to end when measured. Like the socket unit (MaxConnections=2, one process
// per connection), this service counts a connection until then and closes a third one unanswered.
async function fullService(closingMs: number) {
  const path = join(mkdtempSync(join(tmpdir(), "tuber-browser-")), "sock");
  let serving = 0;
  let refused = 0;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    if (serving === 2) {
      refused++;
      socket.destroy();
      return;
    }
    serving++;
    socket.once("close", () => setTimeout(() => serving--, closingMs).unref());
    socket.once("data", (data) => {
      if (String(data) === `${ADDRESS}\n`) socket.end(JSON.stringify(page(ADDRESS, ARTICLE)));
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const left = new AbortController();
  const slow = ["https://slow.example.com/1", "https://slow.example.com/2"].map((url) => browserFetch(path)(url, left.signal).catch(() => {}));
  while (serving < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  return { path, refused: () => refused, leave: () => (left.abort(), Promise.all(slow)), close: () => server.close() };
}

test("a page asked for while the two just given up on are still closing is opened", async () => {
  const service = await fullService(400);
  try {
    await service.leave();
    const answer = await browserFetch(service.path)(ADDRESS, AbortSignal.timeout(5_000)).then((read) => read.body, String);

    assert.equal(answer, ARTICLE);
    assert.ok(service.refused() > 0, "the service was never full, so nothing was shown");
  } finally {
    service.close();
  }
});

test("a browser service that stays full is given up on, and sooner when the page's own time is up", async () => {
  const service = await fullService(0);
  try {
    const started = Date.now();
    await assert.rejects(browserFetch(service.path)(ADDRESS, AbortSignal.timeout(500)));
    assert.ok(Date.now() - started < 1_500, "it waited past the page's own time");
    const forever = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("still asking after 10 seconds")), 10_000).unref());
    await assert.rejects(Promise.race([browserFetch(service.path)(ADDRESS), forever]), /busy with other pages/);
  } finally {
    await service.leave();
    service.close();
  }
});

test("a page given up on between two tries is not asked for again", async () => {
  const service = await fullService(0);
  try {
    const page = new AbortController();
    const asked = browserFetch(service.path)(ADDRESS, page.signal);
    while (service.refused() === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    page.abort();
    await assert.rejects(asked);
    // Connections are taken in the order they were made, so once this one is closed an earlier one would have been counted.
    await once(connect(service.path).on("error", () => {}), "close");

    assert.equal(service.refused(), 2, "only the first try and the connection made here reached the service");
  } finally {
    await service.leave();
    service.close();
  }
});

test("a machine without the browser service is told to run setup", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tuber-browser-")), "sock");

  await assert.rejects(browserFetch(path)(ADDRESS), /run deploy\/setup\.sh again/);
});
