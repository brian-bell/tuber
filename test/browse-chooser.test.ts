import assert from "node:assert/strict";
import { test } from "node:test";
import { parseChoice } from "../src/research/chooser.js";
import { chosenQuery, privateQueryReason } from "../src/research/query.js";
import { readHtml } from "../src/research/pages.js";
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

test("the recorded GitHub status page exposes its historical uptime link", () => {
  const page = readHtml(fixture("research/githubstatus.html"), Date.parse("2026-12-18T20:00:00Z"), "https://www.githubstatus.com/");
  assert.deepEqual(page.links, [{ url: "https://www.githubstatus.com/uptime", label: "View historical uptime." }]);
  const withoutMain = readHtml(fixture("research/githubstatus-uptime.html"), Date.parse("2026-12-18T20:00:00Z"), "https://www.githubstatus.com/uptime");
  assert.equal(withoutMain.links, undefined);
});
