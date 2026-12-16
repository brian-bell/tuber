import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLink } from "../src/links.js";
import { Fetchers } from "../src/sources/index.js";
import { fixture, web } from "./sources.js";

// Intent: the agent's spec, "X threads from FixTweet", and the remit, "fetch
// the full thread through FixTweet, then stage it". The recordings are
// FixTweet's answers for public posts, cut to the parts that are read.

function thread(recording: string, url: string, more: Record<string, string> = {}) {
  const { fetch, asked } = web({ ...more, "api.fxtwitter.com/2/thread/": fixture(recording) });
  const fetchers = new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => "no model is set", fetch });
  return { document: fetchers.document(parseLink(url)!), asked };
}

// Asked from the first post, FixTweet gave only the start of this thread.
test("a thread is every post in order, asked on from the last one FixTweet gave", async () => {
  const rest = fixture("x-thread-more.json");
  const { document, asked } = thread("x-thread.json", "https://twitter.com/naval/status/1002103360646823936?s=20", {
    "thread/1002103559276478464": rest,
    "thread/1002103670400417792": rest,
  });
  const { title, markdown, gist } = await document;

  assert.deepEqual(
    asked,
    ["1002103360646823936", "1002103559276478464", "1002103670400417792"].map((id) => `https://api.fxtwitter.com/2/thread/${id}`),
  );
  assert.equal(title, "@naval: How to Get Rich (without getting lucky):");
  assert.equal(gist, "How to Get Rich (without getting lucky):");
  assert.equal(
    markdown,
    `Naval (@naval) on X, 2018-05-31  
https://x.com/naval/status/1002103360646823936

How to Get Rich (without getting lucky):

---

Seek wealth, not money or status. Wealth is having assets that earn while you sleep. Money is how we transfer time and wealth. Status is your place in the social hierarchy.

---

Understand that ethical wealth creation is possible. If you secretly despise wealth, it will elude you.

---

Ignore people playing status games. They gain status by attacking people playing wealth creation games.

---

You’re not going to get rich renting out your time. You must own equity - a piece of a business - to gain your financial freedom.
`,
  );
});

test("a long-form article keeps its title, lists and links", async () => {
  const { document } = thread("x-article.json", "https://x.com/EngramLab/status/2069465879696576844");
  const { title, markdown } = await document;

  assert.equal(title, "Introducing Engram: Scaling compute on your context");
  assert.match(markdown, /^## Introducing Engram: Scaling compute on your context$/m);
  assert.match(markdown, /^- With @NotionHQ, we're building Custom Agents[^\n]*\n- With @harvey, /m);
  assert.match(markdown, /\[more expensive\]\(https:\/\/www\.derekthompson\.org\/p\/the-great-ai-cost-panic-of-2026\)/);
  assert.match(markdown, /\[more confused\]\(https:\/\/www\.trychroma\.com\/research\/context-rot\)/);
  // The post's own text is only the article's short link.
  assert.doesNotMatch(markdown, /t\.co\//);
});

test("a post FixTweet cannot show is an error, not an empty document", async () => {
  const { fetch } = web({ "api.fxtwitter.com": JSON.stringify({ code: 404, status: null, thread: null, author: null }) });
  const fetchers = new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => "", fetch });

  await assert.rejects(fetchers.document(parseLink("https://x.com/a/status/1667183426455367680")!), /does not exist or is not public/);
});
