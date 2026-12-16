import assert from "node:assert/strict";
import { test } from "node:test";
import { Importer } from "../src/importer.js";
import type { Page } from "../src/repair/browser.js";
import { Repairer } from "../src/repair/repairer.js";
import type { Failure, Fix } from "../src/repair/pick.js";
import { ledger, Library } from "./fakes.js";
import { addFailed, ARTICLE, DISCOURSE, fixture, HN, hnFetch, MEDIUM, NPM, page, X_POST } from "./recorded.js";

// Intent: the repair spec, "reads the reading and its diagnostics ... Stages on
// the same source URL so the failed reading keeps its id. One reply when done or
// failed", "never invent body text", and "the model loop picks for an unknown
// one".

function setup(options: { pages?: (url: string) => Page; pick?: Fix | null; fetchImpl?: typeof fetch } = {}) {
  const library = new Library();
  const opened: string[] = [];
  const asked: Failure[] = [];
  const repairer = new Repairer({
    client: library,
    importer: new Importer(library, ledger(), { baseUrl: "https://readinglite.ai", sleep: async () => {} }),
    baseUrl: "https://readinglite.ai",
    fetchPage: async (url) => {
      opened.push(url);
      if (!options.pages) throw new Error("the browser could not open it");
      return options.pages(url);
    },
    fetchImpl: options.fetchImpl ?? hnFetch(),
    pickUnknown: async (failure) => {
      asked.push(failure);
      return options.pick ?? null;
    },
  });
  return { repairer, library, opened, asked };
}

// What waits in the inbox, with the text that was staged for it.
const waiting = (library: Library) => library.inbox.map((item) => ({ ...item, markdown: library.staged.get(item.id)! }));

test("a blocked page is read in the browser and staged on the reading's own address", async () => {
  const { repairer, library, asked } = setup({ pages: (url) => page(url, ARTICLE) });
  const url = addFailed(library, MEDIUM);

  const result = await repairer.repair(MEDIUM);

  assert.equal(result.repaired, true);
  assert.equal(
    result.reply,
    `Repaired [Tittle](https://readinglite.ai/readings/${MEDIUM}): promote [the staged text](https://readinglite.ai/inbox/in_new1) and the reading keeps its link.`,
  );
  assert.equal(waiting(library)[0]!.url, url);
  assert.match(waiting(library)[0]!.markdown, /diacritic/);
  assert.equal(library.submitted.length, 0);
  assert.equal(asked.length, 0);
});

test("a site that still refuses the browser stages nothing and says why", async () => {
  const { repairer, library } = setup({ pages: (url) => page(url, ARTICLE, "text/html", 403) });
  const url = addFailed(library, NPM);

  const result = await repairer.repair(NPM);

  assert.deepEqual(result, {
    repaired: false,
    reply: `Could not repair [${url}](https://readinglite.ai/readings/${NPM}) (browser): the site answered the browser with HTTP 403`,
  });
  assert.deepEqual(library.inbox, []);
});

test("a forum topic is staged from its raw posts, one page after another", async () => {
  const raw = fixture("discourse-raw-page1.txt");
  const { repairer, library, opened } = setup({
    pages: (url) => page(url, url.endsWith("page=1") ? raw : "", "text/plain"),
  });
  addFailed(library, DISCOURSE);
  const diagnostics = library.diagnostics.get(DISCOURSE) as { manifest: { error: object } };
  library.diagnostics.set(DISCOURSE, {
    manifest: { ...diagnostics.manifest, error: { code: "SourceRejectedError", message: "not an article", stage: "summarize" } },
  });

  const result = await repairer.repair(DISCOURSE);

  assert.equal(result.repaired, true, result.reply);
  assert.deepEqual(opened, ["https://meta.discourse.org/raw/1?page=1", "https://meta.discourse.org/raw/1?page=2"]);
  assert.equal(waiting(library)[0]!.markdown, raw.trim());
});

test("a Hacker News thread comes from Algolia, and from Firebase when Algolia refuses", async () => {
  const stagedFrom = async (down: { algolia?: number }) => {
    const asked: string[] = [];
    const { repairer, library, opened } = setup({ fetchImpl: hnFetch(down, asked) });
    addFailed(library, HN);
    const result = await repairer.repair(HN);
    assert.equal(result.repaired, true, result.reply);
    assert.deepEqual(opened, []);
    return { item: waiting(library)[0]!, asked };
  };

  const algolia = await stagedFrom({});
  const firebase = await stagedFrom({ algolia: 419 });

  assert.deepEqual(algolia.asked, ["https://hn.algolia.com/api/v1/items/44373504"]);
  assert.equal(firebase.asked[1], "https://hacker-news.firebaseio.com/v0/item/44373504.json");
  for (const { item } of [algolia, firebase]) {
    assert.equal(item.title, "A new PNG spec");
    assert.match(item.markdown, /Link: https:\/\/www\.programmax\.net\/articles\/png-is-back\//);
    assert.match(item.markdown, /> > \*\*jdance\*\*:\n> > \n> > Most likely just incompetence/);
  }
});

test("both Hacker News APIs refusing is one failed reply", async () => {
  const { repairer, library } = setup({ fetchImpl: hnFetch({ algolia: 419, firebase: 503 }) });
  addFailed(library, HN);

  const result = await repairer.repair(HN);

  assert.equal(result.repaired, false);
  assert.match(result.reply, /\(hn\): Algolia said HTTP 419, and Firebase HTTP 503$/);
  assert.deepEqual(library.inbox, []);
});

test("a reason with no rule goes to the model, whose pick is carried out", async () => {
  const { repairer, library, asked, opened } = setup({ pick: "browser", pages: (url) => page(url, ARTICLE) });
  const url = addFailed(library, DISCOURSE);

  const result = await repairer.repair(DISCOURSE);

  assert.equal(result.repaired, true, result.reply);
  assert.equal(asked[0]!.code, "OpenAIError");
  assert.deepEqual(opened, [url]);
});

test("a reason the model has no fix for stages nothing", async () => {
  const { repairer, library, opened } = setup({ pick: null });
  addFailed(library, DISCOURSE);

  const result = await repairer.repair(DISCOURSE);

  assert.equal(result.repaired, false);
  assert.match(result.reply, /no fix for OpenAIError/);
  assert.deepEqual(opened, []);
});

test("a ready, pending or missing reading is left as it is", async () => {
  const { repairer, library, opened } = setup({ pages: (url) => page(url, ARTICLE) });
  library.add({ id: "rd_ready", status: "ready", url: "https://paulgraham.com/greatwork.html" });
  library.add({ id: "rd_pending", status: "pending", url: "https://paulgraham.com/words.html" });

  for (const [id, reply] of [
    ["rd_ready", /^Nothing to repair: .* is ready/],
    ["rd_pending", /^Still processing: /],
    ["rd_gone", /^There is no reading rd_gone\.$/],
  ] as const) {
    const result = await repairer.repair(id);
    assert.equal(result.repaired, false, id);
    assert.match(result.reply, reply);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(library.inbox, []);
});

test("an X post is not opened in the browser", async () => {
  const { repairer, library, opened } = setup({ pages: (url) => page(url, ARTICLE) });
  addFailed(library, X_POST);

  const result = await repairer.repair(X_POST);

  assert.match(result.reply, /x repair is not built yet/);
  assert.deepEqual(opened, []);
});
