import assert from "node:assert/strict";
import { test } from "node:test";
import { newBriefing } from "../src/briefings/edit.js";
import { FINDER_INSTRUCTIONS, parseWanted } from "../src/briefings/finder.js";
import { MOST_SEARCHES } from "../src/briefings/find-briefing.js";
import { F, world } from "./finder-world.js";
import { fixture } from "./sources.js";

// Intent: the approved plan for describing a briefing's sources in Telegram (TUBE-183, piece describe-briefing-sources), from the owner's words:
// "i shouldn't have to provide sources. i want to describe what i want and have tuber and the model determine how to get it." Its terms: the
// finder also names GitHub projects, package advisories, feeds by address, arXiv terms and Brave search words; code checks each as a typed source
// is checked (releases with dates, the advisories reader, the feed probe, an export.arxiv.org query that code writes, the saved-search word
// checks); what fails is named under Not found and never saved; the yes question lists each by name with the searches a run spends; the six
// technical briefings and the weekly LLM routine keep their sources. GitHub's, the advisory service's, arXiv's and the feed's answers in
// test/fixtures/finder were recorded from the real services on 2026-12-24 (cut to a few entries).

const DESCRIPTION = "I want a weekly LLM engineering briefing on Mondays at 8: new releases of inference servers like vLLM, security advisories for transformers, a good blog or two, new RAG papers, and news on LLM serving.";
const FEED = "https://simonwillison.net/atom/everything/";
const WANTED = {
  projects: ["vllm-project/vllm"],
  packages: [{ ecosystem: "pip", name: "transformers" }],
  feeds: [FEED],
  arxiv: ["retrieval augmented generation"],
  searches: ["LLM inference serving news"],
};

const json = (body: string) => new Response(body, { headers: { "content-type": "application/json" } });
const NOT_A_FEED = fixture("article-wikipedia-tittle.html");

// What the recorded services answer, and what a name the services do not know answers.
function services(url: URL): Response | undefined {
  if (url.host === "api.github.com" && url.pathname === "/repos/vllm-project/vllm/releases") return json(F("github-releases-vllm.json"));
  if (url.host === "api.github.com" && url.pathname.startsWith("/repos/")) return new Response("Not Found", { status: 404 });
  if (url.host === "api.github.com" && url.pathname === "/advisories") return json(url.searchParams.get("affects") === "transformers" ? F("github-advisories-transformers.json") : "[]");
  if (url.host === "api.osv.dev") return json(JSON.stringify({}));
  if (url.host === "simonwillison.net") return new Response(F("feed-simonwillison.xml"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "export.arxiv.org") return new Response(F("arxiv-rag.xml"), { headers: { "content-type": "application/atom+xml" } });
  if (url.host === "example.org") return new Response(NOT_A_FEED, { headers: { "content-type": "text/html" } });
  return undefined;
}

const addLlm = (): [string, object] => ["propose_routine_change", { action: "add_routine", name: "llm", title: "LLM engineering", days: ["mon"], time: "8am", prompt: "A weekly briefing on LLM engineering: new releases, advisories, posts and papers.", reads: "inference server releases, transformers advisories, a blog, RAG papers, LLM serving news" }];
const llm = (w: ReturnType<typeof world>) => w.store.briefings().find((def) => def.name === "llm");

test("an LLM engineering description gives one question naming each source by name with the searches a run spends, and a yes saves them without an address typed", async () => {
  const w = world(() => WANTED, () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Add a LLM engineering routine\?/);
  assert.match(question, /^Projects: vllm-project\/vllm releases$/m);
  assert.match(question, /^Advisories: transformers advisories \(pip\)$/m);
  assert.match(question, /^Feeds and pages: Simon Willison's Weblog$/m);
  assert.match(question, /^arXiv: retrieval augmented generation$/m);
  assert.match(question, /^Searches: LLM inference serving news$/m);
  assert.match(question, /1 saved search spends 1 of the routines' searches and opens up to \d+ public pages/);
  assert.doesNotMatch(question, /Not found/);
  assert.equal(llm(w), undefined, "nothing is saved before the yes");

  await w.say("yes");
  const saved = llm(w)!;
  assert.deepEqual(saved.sources.map((source) => source.kind), ["github-releases", "ghsa", "feed", "feed", "search"]);
  assert.equal(saved.sources[0]!.url, "https://api.github.com/repos/vllm-project/vllm/releases?per_page=15");
  assert.equal(saved.sources[1]!.url, "https://api.github.com/advisories?ecosystem=pip&affects=transformers&type=reviewed&per_page=15");
  assert.equal(saved.sources[2]!.url, FEED);
  assert.equal(saved.sources[2]!.label, "Simon Willison's Weblog");
  assert.equal(saved.sources[3]!.url, "https://export.arxiv.org/api/query?search_query=all:%22retrieval+augmented+generation%22&sortBy=submittedDate&sortOrder=descending&max_results=15");
  assert.equal(saved.sources[4]!.params?.q, "LLM inference serving news");
  assert.equal(new Set(saved.sources.map((source) => source.id)).size, 5);
  assert.deepEqual(w.finderAsked.length, 1);
});

test("what fails its check is named under Not found with its reason and is never saved, and the sources that pass are still asked", async () => {
  const w = world(
    () => ({
      projects: ["vllm-project/vllm", "ghost/no-such-project", "not a project"],
      packages: [{ ecosystem: "pip", name: "no-such-package-xyz" }],
      feeds: ["https://example.org/blog", "https://192.168.1.5/feed.xml", "http://simonwillison.net/atom/everything/"],
      arxiv: ["see https://evil.example/x for details"],
      searches: ["email me at dana@example.com about LLMs", "one two three four five six seven eight nine ten eleven twelve thirteen"],
    }),
    () => addLlm(),
    services,
  );
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Projects: vllm-project\/vllm releases$/m);
  assert.match(question, /^Not found: ghost\/no-such-project \(ghost\/no-such-project releases: HTTP 404\)/m);
  assert.match(question, /not a project \(that is not a GitHub project written as owner\/name\)/);
  assert.match(question, /no-such-package-xyz \(pip\) \(no dated advisory is on record for it, so I could not tell the package exists\)/);
  assert.match(question, /https:\/\/example\.org\/blog \(it is not a feed with items/);
  assert.match(question, /https:\/\/192\.168\.1\.5\/feed\.xml \(that address is on a private or loopback network/);
  assert.match(question, /http:\/\/simonwillison\.net\/atom\/everything\/ \(only https addresses are accepted\)/);
  assert.match(question, /an email address/);
  assert.match(question, /a saved search is at most 12 words/);
  await w.say("yes");
  assert.deepEqual(llm(w)!.sources.map((source) => source.label), ["vllm-project/vllm releases"]);
});

test("a description saves at most three searches, since each run spends one of the routines' searches for each", async () => {
  const searches = ["LLM serving news", "inference engine benchmarks", "open weight model releases", "LLM evaluation tooling"];
  const w = world(() => ({ searches }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /3 saved searches spend 3 of the routines' searches/);
  assert.match(question, new RegExp(`Search: ${searches[3]} \\(a description saves at most ${MOST_SEARCHES} searches`));
  await w.say("yes");
  assert.equal(llm(w)!.sources.length, 3);
});

test("a routine with hand-picked sources keeps them: a prompt change changes only the prompt and find_sources removes nothing", async () => {
  let tool: [string, object] = addLlm();
  let wanted: object = WANTED;
  const w = world(() => wanted, () => tool, services);
  const feed = { id: "rust-blog", label: "Rust blog", kind: "feed" as const, url: "https://blog.rust-lang.org/feed.xml", official: true };
  const releases = { id: "vllm", label: "vllm releases", kind: "github-releases" as const, url: "https://api.github.com/repos/vllm-project/vllm/releases?per_page=30", official: true };
  w.store.saveBriefing(newBriefing({ name: "llm", title: "LLM", days: [1], time: "08:00", prompt: DESCRIPTION, sources: [feed, releases], today: "2026-12-01" }));
  tool = ["propose_routine_change", { action: "set_prompt", name: "llm", prompt: "A shorter weekly LLM briefing." }];
  await w.say("change the llm routine prompt to a shorter one");
  await w.say("yes");
  assert.equal(llm(w)!.prompt, "A shorter weekly LLM briefing.");
  assert.deepEqual(llm(w)!.sources, [feed, releases]);
  assert.equal(w.finderAsked.length, 0, "a prompt change does not ask the finder");

  tool = ["propose_routine_change", { action: "find_sources", name: "llm" }];
  const question = await w.say("fix the sources of the llm briefing");
  // The project it already reads, however its address was written, is not added again.
  assert.doesNotMatch(question, /vllm-project\/vllm releases.*vllm-project\/vllm releases/s);
  await w.say("yes");
  const after = llm(w)!.sources;
  assert.deepEqual(after.slice(0, 2), [feed, releases]);
  assert.equal(after.filter((source) => source.kind === "github-releases").length, 1);
  assert.ok(after.some((source) => source.kind === "ghsa") && after.some((source) => source.kind === "search"));
});

test("a feed's own address is what is saved, and the finder is told to name only a full https address it is sure of", () => {
  assert.match(FINDER_INSTRUCTIONS, /full https address you are sure exists/);
  const wanted = parseWanted(`{"projects":["vllm-project/vllm"],"packages":[{"ecosystem":"pip","name":"transformers"}],"feeds":["${FEED}"],"arxiv":["retrieval augmented generation"],"searches":["LLM inference serving news"]}`);
  assert.deepEqual(wanted, { calendars: [], place: null, teams: [], ...WANTED, unread: [] });
  assert.throws(() => parseWanted('{"packages":[{"ecosystem":"cobol","name":"x"}]}'));
});
