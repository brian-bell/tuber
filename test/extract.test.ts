import assert from "node:assert/strict";
import { createServer } from "node:net";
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

test("a machine without the browser service is told to run setup", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tuber-browser-")), "sock");

  await assert.rejects(browserFetch(path)(ADDRESS), /run deploy\/setup\.sh again/);
});
