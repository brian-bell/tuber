import assert from "node:assert/strict";
import { test } from "node:test";
import { parseChoice } from "../src/research/chooser.js";
import { chosenQuery, privateLinkReason, privateQueryReason, publicQuery } from "../src/research/query.js";
import { availableLinks, readHtml } from "../src/research/pages.js";
import { fixture } from "./recorded.js";

// Intent: TUBE-90 permits model-picked public search words, but blocks private content and limits them to twelve words.
test("chooser accepts its JSON without accepting invalid choices", () => {
  assert.deepEqual(parseChoice('{"look":true,"words":"Anthropic CEO"}'), { look: true, words: "Anthropic CEO" });
  assert.throws(() => parseChoice('{"look":"yes","words":"Anthropic CEO"}'));
});

test("model-picked search words must be short and public", () => {
  assert.deepEqual(chosenQuery("Arsenal Chelsea match time tomorrow"), { query: "Arsenal Chelsea match time tomorrow" });
  assert.ok("refused" in chosenQuery("email jane@example.com"));
  assert.ok("refused" in chosenQuery("one two three four five six seven eight nine ten eleven twelve thirteen"));
  assert.equal(privateQueryReason("what does this say about jane@example.com?"), "an email address");
});

test("an email, id or key in a link is seen, and an ordinary article address is not taken for one", () => {
  for (const [link, what] of [
    ["https://www.example.com/unsubscribe/jane%40example.com", "an email address"],
    ["https://www.example.com/account?user=jane@example.com&tab=%", "an email address"],
    ["https://www.example.com/share/rd_4F8K2M7Q1Z", "a reading or inbox id"],
    ["https://www.example.com/share/rd_QSYFCFSZBK", "a reading or inbox id"],
    ["https://www.example.com/report?sig=AbCdEfGhIjKlMnOpQrStUvWx", "something that looks like a key"],
    ["https://www.example.com/report?tab=2&api_key=k3y42", "something that looks like a key"],
    ["https://www.example.com/callback#access_token=ab12cd34", "something that looks like a key"],
  ] as const) assert.equal(privateLinkReason(link), what, link);
  for (const link of [
    "https://en.wikipedia.org/wiki/James_Webb_Space_Telescope",
    "https://en.wikipedia.org/wiki/In_Rainbows",
    "https://en.wikipedia.org/wiki/London#Early_history_and_the_Roman_period",
    "https://apnews.com/article/webb-telescope-galaxies-d41d8cd98f00b204e9800998ecf8427e",
    "https://medium.com/@netflixtechblog/how-netflix.works-at-scale",
    "https://www.npmjs.com/package/react@18.2.0",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42",
  ]) assert.equal(privateLinkReason(link), undefined, link);
});

test("a follow-up keeps the owner's own words and shortens a long stored subject to fit twelve", () => {
  const subject = "GitHub Actions hosted runners macOS queue delays incident status page December 2026";
  assert.deepEqual(publicQuery("is it fixed now?", [subject]), { query: "github actions hosted runners macos queue delays incident status page december fixed" });
  const wide = `${"a".repeat(66)} ${"b".repeat(66)} ${"c".repeat(66)}`;
  assert.deepEqual(publicQuery("is it fixed now?", [wide]), { query: `${"a".repeat(66)} ${"b".repeat(66)} fixed` });
});

test("the recorded GitHub status page exposes its historical uptime link", () => {
  const page = readHtml(fixture("research/githubstatus.html"), Date.parse("2026-12-18T20:00:00Z"), "https://www.githubstatus.com/");
  assert.deepEqual(page.links, [{ url: "https://www.githubstatus.com/uptime", label: "View historical uptime." }]);
  const withoutMain = readHtml(fixture("research/githubstatus-uptime.html"), Date.parse("2026-12-18T20:00:00Z"), "https://www.githubstatus.com/uptime");
  assert.ok(withoutMain.links?.some((link) => link.url === "https://www.githubstatus.com/history" && link.label === "Incidents"));
  assert.ok(withoutMain.links?.every((link) => !link.url.includes("#") && link.url !== "https://www.githubstatus.com/uptime"));
});

test("numbered links share room across recorded pages and exclude tried addresses", () => {
  const now = Date.parse("2026-12-18T20:00:00Z");
  const owasp = "https://genai.owasp.org/llmrisk/llm01-prompt-injection/";
  const status = "https://www.githubstatus.com/";
  const pages = [
    { ...readHtml(fixture("research/owasp-prompt-injection.html"), now, owasp), url: owasp, retrievedAt: now },
    { ...readHtml(fixture("research/githubstatus.html"), now, status), url: status, retrievedAt: now },
  ];
  const selected = availableLinks(pages, new Set());
  assert.equal(selected[0]?.url, "https://www.githubstatus.com/uptime");
  assert.ok(selected.some((link) => link.url.startsWith("https://embracethered.com/")));
  assert.ok(selected.length <= 20);
  assert.ok(!availableLinks(pages, new Set([selected[0]!.url])).some((link) => link.url === selected[0]!.url));
});
