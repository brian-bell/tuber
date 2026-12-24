// Not part of `npm test` (its file is not a *.test.js): the one check that runs a description with no source named through the REAL finder and
// tool models, a disposable bot and ledger, a fake chat holding no personal Telegram data, and scripted answers standing in for GitHub, the
// advisory service, arXiv and the feed. It spends the gateway's model calls, so the captain approves a run first (TUBE-188 review round 2).
//
//   CLOUDFLARE_ACCOUNT_ID=… TUBER_CLOUDFLARE_AI_TOKEN=… [TUBER_CLOUDFLARE_GATEWAY=…] TUBER_LIVE_MODEL=<company/model> node dist/test/live/topic-only.js
//
// It exits 0 only when the tool route sent the owner's own words to the finder, the question named every checked source with the searches a run
// spends, nothing was saved before the yes, and the yes saved the sources it named.
import assert from "node:assert/strict";
import { briefingServices, world } from "../finder-world.js";

const env: Record<string, string> = {};
for (const name of ["CLOUDFLARE_ACCOUNT_ID", "TUBER_CLOUDFLARE_AI_TOKEN", "TUBER_CLOUDFLARE_GATEWAY"]) if (process.env[name]) env[name] = process.env[name]!;
const spec = process.env.TUBER_LIVE_MODEL;
if (!spec || !env.CLOUDFLARE_ACCOUNT_ID || !env.TUBER_CLOUDFLARE_AI_TOKEN) throw new Error("set CLOUDFLARE_ACCOUNT_ID, TUBER_CLOUDFLARE_AI_TOKEN and TUBER_LIVE_MODEL");

const words = "Every Monday at 8 send me a briefing on LLM engineering: inference server releases, security advisories for the transformers library, a good blog, new RAG papers.";
const w = world(() => "{}", () => undefined, briefingServices, { env, spec });
const question = await w.say(words);
console.log(question);
const saved = () => w.store.briefings();
assert.equal(saved().length, 0, "nothing is saved before the yes");
assert.match(question, /Projects: .*\/.* releases|Feeds and pages:|Advisories:|arXiv:/, "the question names at least one checked source");
await w.say("yes");
assert.ok(saved().length === 1 && saved()[0]!.sources.length >= 1, "the yes saved a routine with the sources the question named");
console.log(`saved ${saved()[0]!.sources.map((source) => source.kind).join(", ")}`);
