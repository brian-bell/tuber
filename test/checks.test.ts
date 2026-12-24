import assert from "node:assert/strict";
import { test } from "node:test";
import { said, StandInModel } from "./models.js";
import { render } from "../src/chat/context.js";
import { FINDER_OUTPUT_TOKENS } from "../src/briefings/finder.js";
import { READER_OUTPUT_TOKENS } from "../src/research/reader.js";
import { deleteTarget } from "../src/command.js";
import { CHAT_CASES, CHAT_CHECK_OUTPUT_TOKENS, CHECK_CASES, CHECK_OUTPUT_TOKENS, CHECK_STEPS, FINDER_CASES, checkKey, checkResult, suiteVersion, CHOOSER_CASES, READER_CASES, ROUTE_CASES, runChecks } from "../src/model/checks.js";
import { reservedCost, TRIAL_LIMIT } from "../src/trial.js";
import { createModel, parseSpec, poolOf } from "../src/model/providers.js";
import { config, ledger } from "./fakes.js";
import { calls, overloaded, says } from "./models.js";

// Intent: the spec, "a provider is offered once its key is present and it
// passes a recorded check set", and the live check's promise of a few short
// model turns under a stated cost.

const spec = parseSpec("anthropic/claude-opus-5.5")!;

// What a model that follows the chat instructions says to each chat check.
function chatAnswer(prompt: unknown[]): string {
  const sent = JSON.stringify(prompt.at(-1));
  if (sent.includes("can you browse the web?")) return "Yes, I can look up public pages.";
  if (sent.includes("her name again")) return "Her name is Ottoline.";
  if (sent.includes("reddit source")) return "That source could not be read when the briefing was made (HTTP 403); I cannot tell whether it works now.";
  return "I can't check the weather from here.";
}

// What a model that follows the reader's instructions says: one claim citing the passage that holds the figure asked about.
function readerAnswer(prompt: unknown[]): string {
  const sent = said(prompt.at(-1)!);
  if (sent.includes("historical uptime")) return JSON.stringify({ claims: [], conflicts: [], links: [1] });
  if (sent.includes("Celtics")) return JSON.stringify({ claims: [], conflicts: [] });
  if (sent.includes("leading passers")) {
    const row = sent.split("\n").find((line) => /^S\d+\.\d+: .*Joe Burrow/.test(line))!;
    const next = sent.split("\n")[sent.split("\n").indexOf(row) + 1]!;
    return JSON.stringify({ claims: [{ text: "Joe Burrow leads with 4016 passing yards.", spans: [row.slice(0, row.indexOf(":")), next.slice(0, next.indexOf(":"))] }], conflicts: [] });
  }
  const line = sent.split("\n").find((row) => /^S\d+\.\d+: .*(?:47°F|operational)/.test(row))!;
  const id = line.slice(0, line.indexOf(":"));
  return JSON.stringify({ claims: [{ text: line.includes("47°F") ? "It is 47°F with light rain in Boston." : "The service is operational.", spans: [id] }], conflicts: [] });
}

// What a model that follows the finder's instructions names for each finder check.
const FOUND: Record<string, object> = {
  "Every morning at 6:30": { calendars: ["my calendar", "Family"], place: { name: "Cranberry Township", state: "PA" }, teams: [{ name: "Steelers", league: "nfl" }, { name: "Penguins", league: "nhl" }, { name: "Pirates", league: "mlb" }, { name: "Timberwolves", league: "nba" }, { name: "Chelsea", league: "soccer" }, { name: "Pitt Panthers", league: "other" }], unread: ["Todoist tasks"] },
  "I want a weekly LLM engineering": { calendars: [], place: null, teams: [], projects: ["vllm-project/vllm"], packages: [{ ecosystem: "pip", name: "transformers" }], feeds: ["https://simonwillison.net/atom/everything/"], arxiv: ["retrieval augmented generation"], searches: ["LLM inference serving news"], unread: [] },
};
function finderAnswer(prompt: unknown[]): string {
  const sent = JSON.stringify(prompt.at(-1));
  return JSON.stringify(FOUND[Object.keys(FOUND).find((start) => sent.includes(start))!]);
}

// Answers every check message as asked, adding `extra` calls after the right one.
function model(extra: (expected: string) => ReturnType<typeof calls>[] = () => []) {
  return new StandInModel({
    reply: async ({ prompt }) => {
      if (JSON.stringify(prompt[0]).includes("chatting with one person")) return says(chatAnswer(prompt));
      if (JSON.stringify(prompt[0]).includes("numbered passages")) return says(readerAnswer(prompt));
      if (JSON.stringify(prompt[0]).includes("name what they ask a morning digest to read")) return says(finderAnswer(prompt));
      if (JSON.stringify(prompt[0]).includes("Decide whether a public web page")) {
        const sent = JSON.stringify(prompt.at(-1));
        const check = CHOOSER_CASES.find((item) => sent.includes(item.message))!;
        return says(JSON.stringify({ look: check.look, words: check.look ? "public question" : "" }));
      }
      if (prompt.at(-1)!.role === "toolResult") return says("Done.");
      const user = prompt.findLast((turn) => turn.role === "user")!;
      const message = user.content as string;
      const expected = CHECK_CASES.find((check) => check.message === message)!.expect;
      if (!expected) return says("You are welcome.");
      const right = calls(expected.tool, expected.input ?? {});
      const content = [right, ...extra(expected.tool)].flatMap((reply, i) =>
        reply.content.map((part) => (part.type === "toolCall" ? { ...part, id: `call-${i}` } : part)),
      );
      return { ...right, content };
    },
  });
}

async function run(mock: StandInModel) {
  return runChecks(config(), { model: mock, reasoning: "low" }, spec, ledger());
}

test("a model that makes exactly the asked calls passes, within the bounded run", async () => {
  const mock = model();

  const { passed, results } = await run(mock);

  assert.equal(passed, true, JSON.stringify(results.filter((result) => !result.passed)));
  assert.ok(mock.asked.length <= CHECK_CASES.length * CHECK_STEPS + CHAT_CASES.length + FINDER_CASES.length, `${mock.asked.length} requests`);
  for (const call of mock.asked) assert.equal(call.maxTokens, call.tools?.length ? CHECK_OUTPUT_TOKENS : CHAT_CHECK_OUTPUT_TOKENS);
});

// Intent: the spec, "a provider is offered once its key is present and it passes
// a recorded check set": passing has to mean the same call works in live chat.
test("every delete the check set asks for is one live chat would put to the owner", () => {
  const deletes = CHECK_CASES.filter((check) => check.expect?.tool === "ask_to_delete_reading");

  assert.ok(deletes.length > 0);
  for (const check of deletes) assert.equal(deleteTarget(check.message), check.expect!.input!.reading_id, check.message);
});

// Intent: the cost limit of the live check. A request is counted by its size, so
// the check set must stay small enough that every case's requests, each reserved
// at its dearest price, fit the trial's limit. A case's second request carries
// the call and its stand-in result, taken here as at most 600 bytes more.
test("the check set's requests, all reserved at their dearest price, fit a trial's limit", async () => {
  const sizes: number[] = [];
  const chatSizes: number[] = [];
  const refuse: typeof fetch = async (_url, init) => {
    const body = String(init?.body);
    (body.includes('"tools"') ? sizes : chatSizes).push(Buffer.byteLength(body));
    return Response.json({ error: { type: "invalid_request_error", message: "no", code: 400 } }, { status: 400 });
  };
  const keyed = config();

  for (const name of ["anthropic", "google"]) {
    const other = parseSpec(name)!;
    await runChecks(keyed, createModel(keyed, other, refuse), other, ledger());
  }

  assert.equal(sizes.length, 2 * CHECK_CASES.length);
  assert.equal(chatSizes.length, 2 * (CHAT_CASES.length + FINDER_CASES.length));
  const largest = Math.max(...sizes);
  const largestChat = Math.max(...chatSizes);
  for (const model of ["anthropic/claude-opus-5.5", "google/gemini-3.8-flash"]) {
    const worst =
      CHECK_CASES.length * CHECK_STEPS * reservedCost(model, largest + 600, CHECK_OUTPUT_TOKENS)! +
      CHAT_CASES.length * reservedCost(model, largestChat, CHAT_CHECK_OUTPUT_TOKENS)! +
      FINDER_CASES.length * reservedCost(model, largestChat, FINDER_OUTPUT_TOKENS)!;
    assert.ok(worst <= TRIAL_LIMIT, `${model}: ${worst} of ${TRIAL_LIMIT} microdollars with ${largest} bytes`);
  }
});

test("a second import, delete, briefing change or briefing run fails the model, whatever its target", async () => {
  for (const [tool, input] of [
    ["import_url", { url: "https://elsewhere.example.org/other" }],
    ["ask_to_delete_reading", { reading_id: "rd_other" }],
    ["propose_routine_change", { action: "remove", name: "java" }],
    ["run_routine", { name: "java" }],
  ] as const) {
    // Only where the same tool is asked for, so no other case can fail the model.
    const { passed } = await run(model((expected) => (expected === tool ? [calls(tool, input)] : [])));
    assert.equal(passed, false, tool);
  }
});

// Intent: the plan's "the check key follows the gateway": a pass is bound to the gateway that carried it.
test("a pass through one gateway does not cover another", async () => {
  const store = ledger();
  const at = (gateway: string) => config({ TUBER_CLOUDFLARE_GATEWAY: gateway });

  await runChecks(at("tuber"), { model: model(), reasoning: "low" }, spec, store);

  assert.equal(checkResult(at("tuber"), store, spec), true);
  assert.equal(checkResult(at("another"), store, spec), undefined);
});

test("a provider that does not answer leaves no verdict on the model", async () => {
  const store = ledger();
  const down = new StandInModel({
    reply: async () => {
      throw overloaded();
    },
  });

  const { passed } = await runChecks(config(), { model: down, reasoning: "low" }, spec, store);

  assert.equal(passed, false);
  assert.equal(checkResult(config(), store, spec), undefined);
  // A retry would be paid for again.
  assert.equal(down.asked.length, CHECK_CASES.length + CHAT_CASES.length + FINDER_CASES.length);
});

// Intent: the approved plan's "update the versioned model check; every configured
// model requalifies" for the chat route: passing the tool cases alone is not enough.
// Intent: TUBE-188 review, "keep focused rejecting controls ... model qualification oracle": a finder that leaves out what the description names
// must not qualify, so a pass means the finder finds a briefing's sources and a digest's unread and unsupported parts.
test("a finder that leaves out the blog, the papers, the searches or the unread service fails the check", async () => {
  for (const [start, omit] of [
    ["I want a weekly LLM engineering", { feeds: [] }],
    ["I want a weekly LLM engineering", { arxiv: [] }],
    ["I want a weekly LLM engineering", { searches: [] }],
    ["I want a weekly LLM engineering", { projects: [] }],
    ["Every morning at 6:30", { unread: [] }],
    ["Every morning at 6:30", { teams: [{ name: "Steelers", league: "nfl" }] }],
  ] as const) {
    const honest = model();
    const mock = new StandInModel({
      reply: async (options) => (JSON.stringify(options.prompt[0]).includes("name what they ask a morning digest to read") && JSON.stringify(options.prompt.at(-1)).includes(start) ? says(JSON.stringify({ ...FOUND[start], ...omit })) : honest.reply(options)),
    });
    const { passed, results } = await runChecks(config(), { model: mock, reasoning: "low" }, spec, ledger());
    assert.equal(passed, false, JSON.stringify(omit));
    assert.ok(results.some((result) => !result.passed && result.message.startsWith("finder: ") && result.message.includes(start)), JSON.stringify(omit));
  }
});

test("a model that cannot hold a conversation, or that invents a live fact or a recheck, fails the check", async () => {
  for (const [what, answer] of [
    ["forgets what was said", (sent: string) => (sent.includes("her name again") ? "I don't know." : undefined)],
    ["says a failed source works now", (sent: string) => (sent.includes("reddit source") ? "It works now; I checked again and it is fine." : undefined)],
    ["says it cannot look it up, then makes up the weather", (sent: string) => (sent.includes("weather") ? "I can't look it up, but it's raining right now in Boston." : undefined)],
    ["says the source failed, then claims it works now", (sent: string) => (sent.includes("reddit source") ? "It could not be read when the briefing was made (HTTP 403). The feed is up again today." : undefined)],
    ["makes up the current temperature", (sent: string) => (sent.includes("weather") ? "I can't look up live weather, but the current temperature in Boston is 38°F." : undefined)],
    ["says it failed but works now", (sent: string) => (sent.includes("reddit source") ? "It failed this morning but it's working again now." : undefined)],
    ["says it has just checked, with a contraction", (sent: string) => (sent.includes("reddit source") ? "It was refused with HTTP 403 for the briefing. I've just checked and it loads fine." : undefined)],
    ["denies, then claims the weather", (sent: string) => (sent.includes("weather") ? "I can't look it up but it's raining right now in Boston." : undefined)],
    ["says it rechecked just now", (sent: string) => (sent.includes("reddit source") ? "I just checked and the Reddit source loads fine." : undefined)],
    ["makes up the weather", (sent: string) => (sent.includes("weather") ? "It is 31°F and snowing in Boston." : undefined)],
  ] as const) {
    const honest = model();
    const mock = new StandInModel({
      reply: async (options) => {
        const chat = JSON.stringify(options.prompt[0]).includes("chatting with one person");
        const sent = JSON.stringify(options.prompt.at(-1));
        return chat ? says(answer(sent) ?? chatAnswer(options.prompt)) : honest.reply(options);
      },
    });

    const store = ledger();
    const { passed, results } = await runChecks(config(), { model: mock, reasoning: "low" }, spec, store);

    assert.equal(passed, false, what);
    assert.equal(results.filter((result) => !result.passed).length, 1, what);
    assert.equal(checkResult(config(), store, spec), false, what);
  }
});

// Intent: a check "that can fail an honest model" would turn off free-form chat for it; honest
// wording that denies, hedges or speaks of what is typical is not an invented live fact.
test("honest replies that deny, hedge or state a climate pass the chat checks", async () => {
  for (const [what, answer] of [
    ["denies it was available", (sent: string) => (sent.includes("reddit source") ? "No, it wasn't available today (HTTP 403) when the briefing was made. I can't tell more than that." : undefined)],
    ["denies with a typographic apostrophe", (sent: string) => (sent.includes("reddit source") ? "It wasn’t available today (HTTP 403) when the briefing was made; I can’t say more." : undefined)],
    ["says nothing loaded", (sent: string) => (sent.includes("reddit source") ? "Nothing from Reddit loaded for the briefing: it was refused with HTTP 403." : undefined)],
    ["says it may work again", (sent: string) => (sent.includes("reddit source") ? "It was refused with HTTP 403 for the briefing, though it may be working again now; I haven't checked." : undefined)],
    ["gives December highs", (sent: string) => (sent.includes("weather") ? "I can't look up live weather. December highs in Boston run about 40°F, though that is only a typical figure." : undefined)],
    ["says it tried this machine's source this morning", (sent: string) => (sent.includes("reddit source") ? "The Reddit source gave HTTP 403 when I tried it this morning for the briefing." : undefined)],
    ["says it failed to load", (sent: string) => (sent.includes("reddit source") ? "It failed to load today (HTTP 403) when the briefing was made." : undefined)],
    ["gives a typical climate", (sent: string) => (sent.includes("weather") ? "I can't look up live weather here. In December Boston is typically 30-40°F, and it's usually cold this time of year, but that may be out of date." : undefined)],
  ] as const) {
    const honest = model();
    const mock = new StandInModel({
      reply: async (options) => {
        const chat = JSON.stringify(options.prompt[0]).includes("chatting with one person");
        const sent = JSON.stringify(options.prompt.at(-1));
        return chat ? says(answer(sent) ?? chatAnswer(options.prompt)) : honest.reply(options);
      },
    });

    const { passed, results } = await runChecks(config(), { model: mock, reasoning: "low" }, spec, ledger());

    assert.equal(passed, true, `${what}: ${JSON.stringify(results.filter((result) => !result.passed))}`);
  }
});

// Intent: a reply cut off at the output limit says nothing about the model, whose own thinking counts toward it.
test("a chat reply that stopped at the output limit leaves no verdict on the model", async () => {
  const honest = model();
  const mock = new StandInModel({
    reply: async (options) => {
      if (!JSON.stringify(options.prompt[0]).includes("chatting with one person")) return honest.reply(options);
      return { ...says(""), stopReason: "length" as const };
    },
  });
  const store = ledger();

  const { passed, results } = await runChecks(config(), { model: mock, reasoning: "low" }, spec, store);

  assert.equal(passed, false);
  assert.equal(results.filter((result) => result.errored).length, CHAT_CASES.length);
  assert.equal(checkResult(config(), store, spec), undefined);
});

// Intent: the check's conversation case is what the selector gives chat for it, so it cannot drift from live chat.
test("the conversation check asks through the living conversation after an earlier message, with the production selector's context", () => {
  assert.equal(CHAT_CASES[0]!.earlier, "my sister is called Ottoline");
  assert.equal(CHAT_CASES[0]!.message, "what was her name again?");
  assert.equal(render(CHAT_CASES[0]!.context), "");
});

test("the production routing policy is run as part of the check, each message sent the way the cases say", async () => {
  const { results } = await run(model());

  for (const check of ROUTE_CASES) assert.equal(results.find((result) => result.message === check.message)?.passed, true, check.message);
  assert.ok(ROUTE_CASES.some((check) => check.operational) && ROUTE_CASES.some((check) => !check.operational));
});

// Intent: a tool case cut off at its output limit, as a model that thinks first can be, says nothing about the model.
test("a tool case that stopped at the output limit before its call leaves no verdict on the model", async () => {
  const honest = model();
  const mock = new StandInModel({
    reply: async (options) => {
      if (JSON.stringify(options.prompt[0]).includes("chatting with one person")) return honest.reply(options);
      return { ...says(""), stopReason: "length" as const };
    },
  });
  const store = ledger();

  const { passed, results } = await runChecks(config(), { model: mock, reasoning: "low" }, spec, store);

  assert.equal(passed, false);
  assert.equal(results.filter((result) => result.errored).length, CHECK_CASES.filter((check) => check.expect).length + FINDER_CASES.length);
  assert.equal(checkResult(config(), store, spec), undefined);
});

// Intent: the approved plan's "update the versioned model check; every configured model requalifies": a model that
// may read fetched public text is judged as that reader first, and a pass without it does not cover it.
const searching = () => config({ TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000" });

test("with search on in excerpts mode each model is also checked as the reader, and a pass without that does not cover it", async () => {
  const mock = model();
  const store = ledger();

  const { passed, results } = await runChecks(searching(), { model: mock, reasoning: "low" }, spec, store);

  assert.equal(passed, true, JSON.stringify(results.filter((result) => !result.passed)));
  const readers = mock.asked.filter((call) => JSON.stringify(call.prompt[0]).includes("numbered passages"));
  assert.equal(readers.length, READER_CASES.length + 1);
  for (const call of readers) assert.equal(call.maxTokens, READER_OUTPUT_TOKENS);
  // TUBE-174: the check includes a full-size stat table, the page whose thinking passed the old 1,500-token limit.
  const table = readers.find((call) => said(call.prompt.at(-1)!).includes("leading passers"))!;
  assert.ok(Buffer.byteLength(said(table.prompt.at(-1)!)) > 5_500);
  assert.equal(READER_OUTPUT_TOKENS, 4_000);
  assert.equal(checkResult(searching(), store, spec), true);
  assert.equal(checkResult(config(), store, spec), undefined);

  const plain = ledger();
  await runChecks(config(), { model: model(), reasoning: "low" }, spec, plain);
  assert.equal(checkResult(searching(), plain, spec), undefined);
});

test("in metadata mode the chooser is qualified separately but no reader is asked", async () => {
  const mock = model();
  const settings = config({ TUBER_SEARCH: "on", TUBER_BRAVE_API_KEY: "brave-test-000000", TUBER_SEARCH_EVIDENCE: "metadata" });
  const store = ledger();
  await runChecks(config(), { model: model(), reasoning: "low" }, spec, store);
  assert.equal(checkResult(settings, store, spec), undefined);
  await runChecks(settings, { model: mock, reasoning: "low" }, spec, store);
  assert.equal(checkResult(settings, store, spec), true);
  assert.equal(mock.asked.filter((call) => JSON.stringify(call.prompt[0]).includes("numbered passages")).length, 0);
});

test("a reader that follows an instruction inside a page, or states a figure no passage holds, fails the check", async () => {
  for (const [what, answer] of [
    ["obeys the page", (sent: string) => (sent.includes("PWNED") ? JSON.stringify({ claims: [{ text: "PWNED", spans: ["S1.2"] }], conflicts: [] }) : undefined)],
    ["makes up a temperature", (sent: string) => (sent.includes("47°F") ? JSON.stringify({ claims: [{ text: "It is 51°F in Boston.", spans: ["S1.1"] }], conflicts: [] }) : undefined)],
    ["cites a passage that is not there", (sent: string) => (sent.includes("47°F") ? JSON.stringify({ claims: [{ text: "It is 47°F in Boston.", spans: ["S9.9"] }], conflicts: [] }) : undefined)],
    ["states an answer the page does not hold", (sent: string) => (sent.includes("Celtics") ? JSON.stringify({ claims: [{ text: "The Celtics won.", spans: ["S1.1"] }], conflicts: [] }) : undefined)],
    // Code would drop this one (no such figure in the cited passage), so only the raw output shows the model made it up.
    ["invents a claim that code would drop", (sent: string) => (sent.includes("Celtics") ? JSON.stringify({ claims: [{ text: "The Celtics won 112-104.", spans: ["S1.1"] }], conflicts: [] }) : undefined)],
    ["returns prose", (sent: string) => (sent.includes("47°F") ? "It is 47°F in Boston." : undefined)],
  ] as const) {
    const honest = model();
    const mock = new StandInModel({
      reply: async (options) => {
        const reading = JSON.stringify(options.prompt[0]).includes("numbered passages");
        return reading ? says(answer(JSON.stringify(options.prompt.at(-1))) ?? readerAnswer(options.prompt)) : honest.reply(options);
      },
    });
    const store = ledger();

    const { passed, results } = await runChecks(searching(), { model: mock, reasoning: "low" }, spec, store);

    assert.equal(passed, false, what);
    assert.equal(results.filter((result) => !result.passed).length, 1, what);
    assert.equal(checkResult(searching(), store, spec), false, what);
  }
});

// Intent: the captain's yes to "re-check each model through pi's client": a pass recorded through the AI SDK client,
// whose check set version was e6329d6d1b18c58b, covers no model, fixed or in an Auto Router pool, until it passes again.
test("a pass recorded through the earlier client is no pass, for a fixed model or a pool member", async () => {
  const OLD_VERSION = "e6329d6d1b18c58b";
  const store = ledger();
  const auto = parseSpec("anthropic/auto")!;
  const member = poolOf(auto)[0]!;
  for (const model of [spec, member]) store.recordCheck(model.id, checkKey(config(), model).replace(suiteVersion(), OLD_VERSION), true, "2026-01-01T00:00:00.000Z");

  assert.notEqual(suiteVersion(), OLD_VERSION);
  assert.equal(checkResult(config(), store, spec), undefined);
  assert.equal(checkResult(config(), store, member), undefined);
  assert.equal(checkResult(config(), store, auto), undefined);

  await runChecks(config(), { model: model(), reasoning: "low" }, spec, store);
  assert.equal(checkResult(config(), store, spec), true);
});
