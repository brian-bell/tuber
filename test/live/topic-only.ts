// Not part of `npm test` (its file is not a *.test.js): the one check that runs a schedule and a topic, with no source named, through the REAL
// tool route and finder models, a disposable bot and ledger, a fake chat holding no personal Telegram data, and scripted services that accept
// any plausible project, package, feed or paper the model names. A run spends gateway model calls, so the captain approves it first.
//
//   node dist/test/live/topic-only.js --dry   no gateway request: shows the model and the trial's reservation guard in force
//   CLOUDFLARE_ACCOUNT_ID=… TUBER_CLOUDFLARE_AI_TOKEN=… TUBER_LIVE_MODEL=<company/model> [TUBER_TRIAL=on] node dist/test/live/topic-only.js
//
// It exits 0 only when exactly one complete question went to the owner, it named each source it would save, the searches a run spends match the
// searches saved, nothing was saved before the yes, and the yes saved exactly the sources the question named.
import assert from "node:assert/strict";
import { activeModel } from "../../src/status.js";
import { reservedCost, trialFetch } from "../../src/trial.js";
import { acceptingServices, world } from "../finder-world.js";

const spec = process.env.TUBER_LIVE_MODEL;
const env: Record<string, string> = { CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: process.env.TUBER_CLOUDFLARE_AI_TOKEN ?? "dry-run-token" };
for (const name of ["TUBER_CLOUDFLARE_GATEWAY", "TUBER_TRIAL"]) if (process.env[name]) env[name] = process.env[name]!;
if (!spec) throw new Error("set TUBER_LIVE_MODEL to a fixed company/model setting");
env.TUBER_MODEL = spec;
const dry = process.argv.includes("--dry");
if (!dry && !process.env.TUBER_CLOUDFLARE_AI_TOKEN) throw new Error("set CLOUDFLARE_ACCOUNT_ID and TUBER_CLOUDFLARE_AI_TOKEN");

const words = "Every Monday at 8 send me a briefing on LLM engineering.";
const w = world(() => "{}", () => undefined, acceptingServices, { env, spec });
const settings = (w.bot as unknown as { deps: { config: { trial: boolean; defaultModel: string } } }).deps.config;

assert.equal(activeModel(settings as never, w.store), spec, "the disposable bot answers with the requested model");
assert.equal(settings.trial, env.TUBER_TRIAL === "on", "the trial setting is the one asked for");
if (settings.trial) {
  assert.notEqual(reservedCost(spec, 1000, 1000), undefined, "the trial has a price for the model");
  let sent = 0;
  const guarded = trialFetch(w.store, true, spec, (async () => { sent += 1; return new Response("{}"); }) as typeof fetch);
  await assert.rejects(guarded("https://gateway.invalid/", { method: "POST", body: JSON.stringify({ messages: [] }) }), /names no output limit/);
  assert.equal(sent, 0, "a request with no output limit is not sent");
}
if (dry) {
  console.log(`dry run: ${spec} is the model${settings.trial ? " and the trial's reservation guard refuses an unbounded request" : ""}; no gateway request was made`);
  process.exit(0);
}

const question = await w.say(words);
console.log(question);
const asked = w.chat.texts.filter((text) => /Reply yes to do it/.test(text));
assert.equal(asked.length, 1, "exactly one complete question went to the owner");
assert.equal(w.store.briefings().length, 0, "nothing is saved before the yes");
const lines = question.split("\n");
assert.ok(lines.some((line) => /^(?:Projects|Advisories|Feeds and pages|arXiv|Searches): /.test(line)), "the question names sources");
await w.say("yes");
const [saved] = w.store.briefings();
assert.ok(saved && saved.sources.length >= 1, "the yes saved a routine with sources");
for (const source of saved.sources) {
  const name = source.kind === "search" ? source.params?.q : source.kind === "github-releases" ? source.label.replace(/ releases$/, "") : source.label;
  assert.ok(name && question.includes(name), `the question names ${source.kind} source ${name}`);
}
const searches = saved.sources.filter((source) => source.kind === "search").length;
assert.ok(searches === 0 || new RegExp(`${searches} saved searches? spends? ${searches}`).test(question), "the searches a run spends match the searches saved");
console.log(`saved ${saved.sources.map((source) => source.kind).join(", ")}`);
