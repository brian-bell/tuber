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
import { assertPaidGuard } from "./paid-guard.js";

const spec = process.env.TUBER_LIVE_MODEL;
const env: Record<string, string> = { CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: process.env.TUBER_CLOUDFLARE_AI_TOKEN ?? "dry-run-token" };
for (const name of ["TUBER_CLOUDFLARE_GATEWAY", "TUBER_TRIAL"]) if (process.env[name]) env[name] = process.env[name]!;
if (!spec) throw new Error("set TUBER_LIVE_MODEL to a fixed company/model setting");
env.TUBER_MODEL = spec;
const dry = process.argv.includes("--dry");
if (!dry) {
  // Before any request leaves: the fixed priced model and the trial guard are required.
  assertPaidGuard(process.env);
  if (!process.env.TUBER_CLOUDFLARE_AI_TOKEN) throw new Error("set CLOUDFLARE_ACCOUNT_ID and TUBER_CLOUDFLARE_AI_TOKEN");
}

// Every gateway request is noted as it leaves, so the two model steps are observed here and not taken from what the bot says.
const gateway: { finder: string[]; route: number } = { finder: [], route: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  if (String(input instanceof Request ? input.url : input).includes("api.cloudflare.com/client/v4/accounts/") && typeof init?.body === "string") {
    const body = init.body;
    if (body.includes("name what they ask a morning digest to read")) gateway.finder.push(body);
    else if (body.includes("propose_routine_change")) gateway.route += 1;
  }
  return realFetch(input, init);
}) as typeof fetch;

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
assert.ok(gateway.route >= 1, "the real tool route was asked");
assert.ok(gateway.finder.length >= 1 && gateway.finder.every((body) => body.includes(words)), "the real finder was asked, with the owner's own words");
await w.say("yes");
const [saved] = w.store.briefings();
assert.ok(w.store.briefings().length === 1 && saved && saved.sources.length >= 1, "the yes saved one routine with sources");

// The complete source lines of the question, each heading's entries in the order saved, against what the one saved routine holds.
const shown = (label: string) => label.replace(/^(?:arXiv|Search): /, "");
const groups: [string, (kind: string, label: string) => boolean][] = [
  ["Projects", (kind) => kind === "github-releases"],
  ["Advisories", (kind) => kind === "ghsa"],
  ["Feeds and pages", (kind, label) => (kind === "feed" || kind === "page") && !label.startsWith("arXiv: ")],
  ["arXiv", (kind, label) => label.startsWith("arXiv: ")],
  ["Searches", (kind) => kind === "search"],
];
const expected = groups.flatMap(([heading, has]) => {
  const names = saved.sources.filter((source) => has(source.kind, source.label)).map((source) => shown(source.label));
  return names.length ? [`${heading}: ${names.join(", ")}`] : [];
});
const displayed = question.split("\n").filter((line) => groups.some(([heading]) => line.startsWith(`${heading}: `)));
assert.deepEqual(displayed, expected, "the question's source lines are exactly the saved sources");
const searches = saved.sources.filter((source) => source.kind === "search").length;
assert.ok(searches === 0 || new RegExp(`${searches} saved searches? spends? ${searches}`).test(question), "the searches a run spends match the searches saved");
console.log(`the model's two steps ran (${gateway.finder.length} finder, ${gateway.route} tool route requests); the question and the saved routine agree on:`);
for (const line of expected) console.log(`  ${line}`);
