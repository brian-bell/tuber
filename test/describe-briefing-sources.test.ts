import assert from "node:assert/strict";
import { test } from "node:test";
import { newBriefing } from "../src/briefings/edit.js";
import { parseWanted } from "../src/briefings/finder.js";
import { findBriefing, MOST_SEARCHES } from "../src/briefings/find-briefing.js";
import { feedTitle, plainName, readSource, SourceError } from "../src/briefings/readers.js";
import { briefingServices as services, F, THURSDAY, world } from "./finder-world.js";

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
      projects: ["vllm-project/vllm", "ghost/no-such-project", "not a project", "undated/releases-project"],
      packages: [{ ecosystem: "pip", name: "no-such-package-xyz" }],
      feeds: ["https://example.org/blog", "https://192.168.1.5/feed.xml", "http://simonwillison.net/atom/everything/", "https://undated.example.net/feed.xml", "https://user:secret@feeds.example.net/private"],
      arxiv: ["see https://evil.example/x for details"],
      searches: ["email me at dana@example.com about LLMs", "one two three four five six seven eight nine ten eleven twelve thirteen"],
    }),
    () => addLlm(),
    services,
  );
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Projects: vllm-project\/vllm releases$/m);
  assert.match(question, /^Not found: ghost\/no-such-project \(ghost\/no-such-project releases: HTTP 404\)/m);
  assert.match(question, /a project name \(it is not a GitHub project written as owner\/name\)/);
  assert.match(question, /undated\/releases-project \(it answered, but none of its items carries a date/);
  assert.match(question, /no-such-package-xyz \(pip\) \(GitHub has no dated advisory on record for it, so I could not tell the package exists\)/);
  assert.match(question, /example\.org \(it is not a feed with items/);
  assert.match(question, /192\.168\.1\.5 \(that address is on a private or loopback network/);
  assert.match(question, /simonwillison\.net \(only https addresses are accepted\)/);
  assert.match(question, /undated\.example\.net \(it answered, but none of its items carries a date/);
  assert.match(question, /a feed address \(an address with a sign-in in it is refused\)/);
  assert.match(question, /an arXiv term \(arXiv terms are at most 6 plain words\)/);
  assert.match(question, /a search \(its words have an email address in them/);
  assert.match(question, /Search: one two three four five six seven eight nine ten eleven twel \(a saved search is at most 12 words/);
  for (const private_ of ["dana@example.com", "secret", "evil.example"]) assert.ok(!question.includes(private_), `${private_} is not repeated back`);
  await w.say("yes");
  assert.deepEqual(llm(w)!.sources.map((source) => source.label), ["vllm-project/vllm releases"]);
});

test("a source that is valid but not a feed, named in the feeds slot, is refused and nothing is saved for it", async () => {
  const w = world(() => ({ feeds: ["https://github.com/vllm-project/vllm", "https://search.brave.com/search?q=llm+serving"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /no sources/);
  assert.equal((question.match(/that is not a feed/g) ?? []).length, 2);
  await w.say("yes");
  assert.deepEqual(llm(w)!.sources, []);
});

test("a package only another service knows is not saved: the dated advisory must come from the endpoint the routine reads", async () => {
  const w = world(() => ({ packages: [{ ecosystem: "pip", name: "transformers" }, { ecosystem: "pip", name: "osv-only-package" }] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Advisories: transformers advisories \(pip\)$/m);
  assert.match(question, /osv-only-package \(pip\) \(GitHub has no dated advisory on record/);
  assert.ok(!w.requested.some((url) => url.includes("api.osv.dev")), "OSV is not asked at all");
});

test("a feed that redirects to a private address is never requested there, at setup or in a recurring read", async () => {
  const w = world(() => ({ feeds: ["https://redirects.example.net/feed"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /redirects\.example\.net \(that address is on a private or loopback network/);
  assert.ok(!w.requested.some((url) => url.includes("192.168.1.5")), "setup never requested the private hop");

  const seen: string[] = [];
  const read = async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response(null, { status: 302, headers: { location: "https://10.0.0.7/feed.xml" } });
  };
  await assert.rejects(
    readSource({ id: "f", label: "f", kind: "feed", url: "https://redirects.example.net/feed", official: false }, { fetch: read as typeof fetch, page: undefined, since: new Date(THURSDAY), resolve: async () => ["93.184.216.34"] }),
    (error: unknown) => error instanceof SourceError && /private or loopback/.test(error.message),
  );
  assert.deepEqual(seen, ["https://redirects.example.net/feed"], "the private hop was not requested");
});

test("a feed's name shown before the yes is decoded as item titles are", async () => {
  const w = world(() => ({ feeds: ["https://quoted.example.net/feed"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Feeds and pages: Simon "Willison's" Weblog & Notes$/m);
});

// Intent: TUBE-188 review, "an untrusted feed title can become a clickable link in a change question": the question lists names, never addresses,
// mentions or markup a feed's own title supplies.
test("a feed's title cannot put a link, a mention or markup in the question", async () => {
  const w = world(() => ({ feeds: ["https://linky.example.net/feed"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Feeds and pages: Free tokens visit everyone Daily News$/m);
  assert.doesNotMatch(question, /evil|https?:\/\/|\]\(/);
});

// Intent: the same finding, "preserve ordinary names": only link, mention and markup syntax goes, so a technical feed's name is shown as it is.
test("ordinary feed names, C# and snake_case among them, are shown and kept as they are", () => {
  for (const name of ["C# Weekly", "F# and .NET news", "snake_case_blog", "AT&T Labs", "Rust (nightly) notes", "Simon Willison's Weblog"]) assert.equal(plainName(name), name);
  assert.equal(plainName("#hashtag @name _soft_ *bold* ~gone~ [a](b)"), "hashtag name soft bold gone a (b)");
});

test("a description that mixes a digest's parts with a briefing's sources is refused before any check, however the checks would have gone", async () => {
  const w = world(() => ({ calendars: [], teams: [{ name: "Pitt Panthers", league: "other" }], feeds: [FEED], searches: ["LLM serving news"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /A routine reads either calendars, a forecast and teams for a morning digest, or feeds and pages for a briefing, not both/);
  assert.deepEqual(w.requested, [], "nothing was requested");
  assert.equal(llm(w), undefined);
});

test("a briefing's sources named for a digest, or a digest's for a briefing, are refused as mixed before any check", async () => {
  let wanted: object = WANTED;
  const w = world(() => wanted, () => ["propose_routine_change", { action: "add_source", name: "llm", reads: "a blog" }], services);
  const feed = { id: "rust-blog", label: "Rust blog", kind: "feed" as const, url: "https://blog.rust-lang.org/feed.xml", official: true };
  w.store.saveBriefing(newBriefing({ name: "llm", title: "LLM", days: [1], time: "08:00", prompt: "x", sources: [feed], today: "2026-12-01" }));
  wanted = { teams: [{ name: "Steelers", league: "nfl" }] };
  assert.match(await w.say("add the Steelers to my llm briefing"), /not both/);
  assert.deepEqual(w.requested, []);
});

test("a repeat of a search or project, in any case, takes no slot, and what the routine already saves does not count against the limit", async () => {
  const w = world(() => ({ projects: ["vllm-project/vllm", "VLLM-project/vllm"], searches: ["LLM serving news", "llm Serving NEWS", "inference engine benchmarks", "open weight model releases", "LLM evaluation tooling"] }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /3 saved searches spend 3/);
  assert.equal((question.match(/vllm-project\/vllm releases/gi) ?? []).length, 1);
  assert.equal(w.requested.filter((url) => url.includes("/repos/vllm-project/vllm/releases")).length, 1, "the repeat is not requested");
  assert.match(question, /Search: LLM evaluation tooling \(a description saves at most 3 new searches/);

  // A routine that already saves one of the searches still takes three new ones: its own repeat takes no slot.
  const saved = { id: "s", label: "Search: LLM serving news", kind: "search" as const, url: "https://search.brave.com/search?q=LLM+serving+news", official: false, optional: true, params: { q: "LLM serving news" } };
  const found = await findBriefing({ calendars: [], place: null, teams: [], projects: [], packages: [], feeds: [], arxiv: [], unread: [], searches: ["llm serving news", "a", "b", "c", "d"] }, { fetch, resolve: async () => ["93.184.216.34"], now: () => new Date(THURSDAY) }, { existing: [saved] });
  assert.deepEqual(found.sources.map((source) => source.params?.q), ["a", "b", "c"]);
  assert.equal(found.notFound.length, 1);
});

test("the tool turn's deadline stops the checks: an aborted turn asks no service", async () => {
  const requested: string[] = [];
  const stopped = new AbortController();
  stopped.abort();
  const send = (async (input: string | URL | Request) => {
    requested.push(String(input));
    return new Response("{}");
  }) as typeof fetch;
  await assert.rejects(findBriefing({ calendars: [], place: null, teams: [], projects: ["vllm-project/vllm"], packages: [], feeds: [], arxiv: [], searches: [], unread: [] }, { fetch: send, resolve: async () => ["93.184.216.34"], now: () => new Date(THURSDAY) }, { signal: stopped.signal }));
  assert.deepEqual(requested, []);
});

test("a schedule and a topic alone, with no source named, are enough: the finder is given the owner's own words and the sources it names are checked and saved on the yes", async () => {
  const words = "Every Monday at 8 send me a briefing on LLM engineering.";
  const w = world(() => WANTED, () => ["propose_routine_change", { action: "add_routine", name: "llm", title: "LLM engineering", days: ["mon"], time: "8am", prompt: "A weekly briefing on LLM engineering.", reads: "LLM engineering" }], services);
  const question = await w.say(words);
  assert.deepEqual(JSON.parse(String(w.finderAsked[0]!.prompt.at(-1)!.content)).message, words);
  assert.match(question, /^Projects: vllm-project\/vllm releases$/m);
  await w.say("yes");
  assert.equal(llm(w)!.sources.length, 5);
});

test("a description saves at most three searches, since each run spends one of the routines' searches for each", async () => {
  const searches = ["LLM serving news", "inference engine benchmarks", "open weight model releases", "LLM evaluation tooling"];
  const w = world(() => ({ searches }), () => addLlm(), services);
  const question = await w.say(DESCRIPTION);
  assert.match(question, /3 saved searches spend 3 of the routines' searches/);
  assert.match(question, new RegExp(`Search: ${searches[3]} \\(a description saves at most ${MOST_SEARCHES} new searches`));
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

test("the finder's answer keeps each candidate whole, so a long address or search is judged as written and not cut into another", () => {
  const long = `https://example.org/${"a".repeat(400)}`;
  assert.equal(parseWanted(JSON.stringify({ feeds: [long] })).feeds[0], long);
  const wanted = parseWanted(`{"projects":["vllm-project/vllm"],"packages":[{"ecosystem":"pip","name":"transformers"}],"feeds":["${FEED}"],"arxiv":["retrieval augmented generation"],"searches":["LLM inference serving news"]}`);
  assert.deepEqual(wanted, { calendars: [], place: null, teams: [], ...WANTED, unread: [] });
  assert.throws(() => parseWanted('{"packages":[{"ecosystem":"cobol","name":"x"}]}'));
});

test("a description naming teams beside a pasted feed address that would fail its check is refused as mixed before it is opened, leaving no question and no routine", async () => {
  const w = world(() => ({ calendars: [], teams: [{ name: "Steelers", league: "nfl" }] }), () => ["propose_routine_change", { action: "add_routine", name: "mix", title: "Mix", days: ["mon"], time: "8am", prompt: "x", reads: "the Steelers", source_urls: ["https://undated.example.net/feed.xml"] }], services);
  assert.match(await w.say("Every Monday at 8 send me the Steelers and https://undated.example.net/feed.xml"), /not both/);
  assert.deepEqual(w.requested, [], "neither the pasted address nor any service was asked");
  await w.say("yes");
  assert.deepEqual(w.store.briefings().filter((def) => def.name === "mix"), []);
});

test("a turn that ends during the last check leaves no question a yes could save", async () => {
  const stopped = new AbortController();
  const w = world(() => WANTED, () => undefined, (url) => {
    if (url.host === "api.github.com") stopped.abort(new Error("the turn ended"));
    return services(url);
  });
  const chat = (w.bot as unknown as { briefings: { propose(input: object, typed: boolean, context: object): Promise<string> } }).briefings;
  await assert.rejects(chat.propose({ action: "add_routine", name: "llm", title: "LLM", days: ["mon"], time: "8am", prompt: "x", reads: DESCRIPTION }, true, { find: async () => parseWanted(JSON.stringify({ projects: WANTED.projects })), text: DESCRIPTION, signal: stopped.signal }), /the turn ended/);
  await w.say("yes");
  assert.equal(llm(w), undefined);
});

// Intent: the tool turn's deadline reaches typed-address probes too (TUBE-188 review), so a turn that ends while a pasted address is being checked
// leaves no question a yes could save.
const hang = (url: URL, init?: RequestInit) =>
  url.host === "hang.example.net" ? new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))) : services(url);
const proposeVia = (w: ReturnType<typeof world>) => (w.bot as unknown as { briefings: { propose(input: object, typed: boolean, context: object): Promise<string> } }).briefings;

test("a turn that ends while a pasted address is being checked leaves no question for add_routine or add_source", async () => {
  const w = world(() => WANTED, () => undefined, hang);
  const feed = { id: "rust-blog", label: "Rust blog", kind: "feed" as const, url: "https://blog.rust-lang.org/feed.xml", official: true };
  w.store.saveBriefing(newBriefing({ name: "llm", title: "LLM", days: [1], time: "08:00", prompt: "x", sources: [feed], today: "2026-12-01" }));
  for (const input of [
    { action: "add_routine", name: "other", title: "Other", days: ["mon"], time: "8am", prompt: "x", source_urls: ["https://hang.example.net/feed.xml"] },
    { action: "add_source", name: "llm", source_url: "https://hang.example.net/feed.xml" },
  ]) {
    const stopped = new AbortController();
    setTimeout(() => stopped.abort(new Error("the turn ended")), 20);
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the check outlived the turn")), 3_000).unref());
    await assert.rejects(Promise.race([proposeVia(w).propose(input, true, { signal: stopped.signal }), late]), /the turn ended/);
    await w.say("yes");
  }
  assert.equal(w.store.briefings().find((def) => def.name === "other"), undefined);
  assert.equal(llm(w)!.sources.length, 1);
});

test("a turn that has already ended asks no pasted address and no question", async () => {
  const w = world(() => WANTED, () => undefined, services);
  const stopped = new AbortController();
  stopped.abort(new Error("the turn ended"));
  await assert.rejects(proposeVia(w).propose({ action: "add_routine", name: "other", title: "Other", days: ["mon"], time: "8am", prompt: "x", source_urls: [FEED] }, true, { signal: stopped.signal }), /the turn ended/);
  assert.deepEqual(w.requested, []);
});

// Intent: TUBE-188 review, "cap the title input before cleanup and use the host for an overlong title": a feed whose title is megabytes long is
// named by its host, quickly, and an ordinary title is untouched.
test("a feed with an enormous title is named by its host without scanning it, and an ordinary title is kept", { timeout: 5_000 }, async () => {
  const huge = `${"a.b ".repeat(500_000)}`;
  const w = world(() => ({ feeds: ["https://huge.example.net/feed"] }), () => addLlm(), (url) => (url.host === "huge.example.net" ? new Response(F("feed-simonwillison.xml").replace("<title>Simon Willison's Weblog</title>", `<title>${huge}</title>`), { headers: { "content-type": "application/atom+xml" } }) : services(url)));
  const started = Date.now();
  const question = await w.say(DESCRIPTION);
  assert.match(question, /^Feeds and pages: huge\.example\.net$/m);
  assert.ok(Date.now() - started < 3_000);
  assert.equal(feedTitle("<feed><title>Simon Willison's Weblog</title><entry><title>x</title></entry></feed>"), "Simon Willison's Weblog");
  assert.equal(feedTitle(`<feed><title>${"x".repeat(401)}</title></feed>`), undefined);
  assert.equal(feedTitle(`<feed>${"<!-- -->".repeat(4_000)}<title>Late title</title></feed>`), undefined, "only the start of the document is read");
});
