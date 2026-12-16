import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserFetch } from "../src/repair/browser.js";
import { extractArticle } from "../src/repair/extract.js";
import { fitToInbox, STAGE_LIMIT_BYTES, TRUNCATED } from "../src/repair/stage.js";
import { ARTICLE, fixture, page } from "./recorded.js";

// Intent: the remit's "Never bypass a paywall ... keep the preview" and "never
// invent body text"; the spec's "staged in code under the 128,000-byte inbox cap
// with a visible truncation notice".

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

test("text over the inbox's limit is cut at a whole character and says so", () => {
  const url = "https://meta.discourse.org/t/welcome-to-meta-discourse/1";
  const markdown = "👋 We’re so glad you’re here!\n".repeat(6_000);

  const fitted = fitToInbox(url, { markdown, title: "Welcome" });

  const bytes = Buffer.byteLength(JSON.stringify({ source_url: url, title: "Welcome", markdown: fitted.markdown }));
  // Within one escaped character of the limit, so nothing more was cut than needed.
  assert.ok(bytes <= STAGE_LIMIT_BYTES && bytes > STAGE_LIMIT_BYTES - 6, String(bytes));
  assert.ok(fitted.markdown.endsWith(TRUNCATED));
  assert.ok(markdown.startsWith(fitted.markdown.slice(0, -TRUNCATED.length)));
  assert.ok(!/[\uD800-\uDBFF]$/.test(fitted.markdown.slice(0, -TRUNCATED.length)));
});

test("text within the limit is staged whole", () => {
  const article = extractArticle(ARTICLE, ADDRESS);

  assert.equal(fitToInbox(ADDRESS, article), article);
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
