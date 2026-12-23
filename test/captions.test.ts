import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { streamedReply } from "./gateway.js";
import { overloaded, StandInModel } from "./models.js";
import { loadConfig } from "../src/config.js";
import { parseLink } from "../src/links.js";
import { Fetchers } from "../src/sources/index.js";
import { captionModel } from "../src/sources/model.js";
import { runner, type Run } from "../src/sources/run.js";
import { checkKey } from "../src/model/checks.js";
import { createModel, parseSpec, type Model } from "../src/model/providers.js";
import { config, ledger } from "./fakes.js";
import { says } from "./models.js";
import { fixture, web } from "./sources.js";

// Intent: the agent's spec, "X burned-in captions by yt-dlp, an ffmpeg crop and
// the model reading frames, never speech-to-text", and the remit's "never
// invent body text or transcripts".

const VIDEO_POST = "https://x.com/rohanpaul_ai/status/2133327439912976450";
const CAPTIONS = "the first three years of the business, we thought it was growing really fast";

// ffmpeg writing one sample and one image of strips; their bytes stand for frames.
const ffmpeg: Run = async (_command, args, { cwd }) => {
  await writeFile(join(cwd, args.at(-1)!.replace("%04d", "0001")), "jpeg");
  return "";
};

function read(model: StandInModel | Model | string, run: Run = ffmpeg) {
  const { fetch } = web({ "api.fxtwitter.com": fixture("x-video.json"), "video.twimg.com": "mp4" });
  const captionModel = () => (typeof model === "string" ? model : model instanceof StandInModel ? { model, reasoning: "low" as const } : model);
  return new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel, fetch, run }).document(parseLink(VIDEO_POST)!);
}

function answers(...texts: string[]) {
  return new StandInModel({ reply: texts.map(says) });
}

test("a captioned video's words come from its frames, read by a model with no tools", async () => {
  const model = answers('{"captions":true,"top":0.78,"bottom":0.95}', CAPTIONS);
  const { markdown, notices } = await read(model);

  assert.match(markdown, /### Video 1 \(1:01\): burned-in captions\n\n> Read from the video's frames by a model/);
  assert.ok(markdown.includes(CAPTIONS));
  assert.deepEqual(notices, []);
  assert.equal(model.asked.length, 2);
  for (const call of model.asked) assert.equal(call.tools, undefined);
});

// Intent: the ask that "captions keep their image input and one retry": the one request that is tried again.
test("a model request for the frames that fails is tried once more, and a second failure fails the import", async () => {
  const mended = new StandInModel({ reply: [overloaded(), says('{"captions":true,"top":0.78,"bottom":0.95}'), says(CAPTIONS)] });
  const { markdown } = await read(mended);
  assert.ok(markdown.includes(CAPTIONS));
  assert.equal(mended.asked.length, 3);

  const down = new StandInModel({ reply: [overloaded(), overloaded(), overloaded()] });
  await assert.rejects(read(down), /nothing was staged; send the link again later/);
  assert.equal(down.asked.length, 2);
});

// Intent: "one retry" is for a failure that may pass: a refusal, an unchecked Auto Router reply or a spent limit would meet the same answer again.
test("a refusal of the frames is not tried again", async () => {
  for (const refusal of ["400 the request was refused", "Connection error.: not used: anthropic/claude-opus-5.5 answered, which has not passed its check", "Provider finish_reason: content_filter"]) {
    const refused = new StandInModel({ reply: [fauxAssistantMessage([], { stopReason: "error", errorMessage: refusal })] });

    await assert.rejects(read(refused), /nothing was staged/);

    assert.equal(refused.asked.length, 1, refusal);
  }
});

// Intent: "never invent body text or transcripts": nothing is staged from a reply that held no words.
test("a reply that stops with no words is no answer and no transcript", async () => {
  // An empty stop may be a refusal pi dropped; it is not proof of one, only that nothing is staged from it.
  const empty = new StandInModel({ reply: [says('{"captions":true,"top":0.78,"bottom":0.95}'), says("")] });

  await assert.rejects(read(empty), /nothing was staged/);
});

// Intent: the plan's "captions keep image input and one retry", through the real client: the frames go out as an image
// part, a transient failure is sent twice, and the gateway's refusal is sent once.
test("through the real client the frames are an image input, a 503 is tried twice and a 400 once", async () => {
  const sent: { body: { messages: { content: unknown }[] } }[] = [];
  const gateway = (status: number): typeof fetch => async (_input, init) => {
    sent.push({ body: JSON.parse(String(init?.body)) });
    return Response.json({ error: { message: "no" } }, { status });
  };
  const settings = loadConfig({ CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000" });
  const opus = parseSpec("anthropic/claude-opus-5.5")!;

  await assert.rejects(read(createModel(settings, opus, gateway(503))), /nothing was staged/);
  assert.equal(sent.length, 2);
  const user = sent[0]!.body.messages.find((message) => Array.isArray(message.content))!;
  assert.match(JSON.stringify(user.content), /"type":"image_url".*data:image\/jpeg;base64/);

  sent.length = 0;
  await assert.rejects(read(createModel(settings, opus, gateway(400))), /nothing was staged/);
  assert.equal(sent.length, 1);
});

// Two answers as the model gave them for this video, cut to where they meet.
test("a caption read at the end of one request and again in the next is written once", async () => {
  const first = "reinvented with AI as a pervasive piece of it.\n\nWe think the AWS business in the next 10 to 20 years is";
  const second = "We think the AWS business in the next 10 to 20 years is going to end up being over a trillion dollars";
  const elevenImages: Run = async (_command, args, { cwd }) => {
    const last = args.at(-1)!;
    const count = last.includes("%04d") ? 11 : 1;
    for (let i = 1; i <= count; i++) await writeFile(join(cwd, last.replace("%04d", String(i).padStart(4, "0"))), "jpeg");
    return "";
  };
  const { markdown } = await read(answers('{"captions":true,"top":0.78,"bottom":0.95}', first, second), elevenImages);

  assert.ok(markdown.includes(`reinvented with AI as a pervasive piece of it.\n\n${second}\n`), markdown);
});

test("a video with no burned-in captions gets no transcript of any kind", async () => {
  const model = answers('{"captions":false}');
  const { markdown } = await read(model);

  assert.match(markdown, /Video 1 \(1:01\) has no burned-in captions, so there is no transcript of it\./);
  assert.equal(model.asked.length, 1);
});

test("with no model to read frames, the post is kept and both it and the reply say what is missing", async () => {
  const { markdown, notices } = await read("no model is ready to read frames");

  assert.match(markdown, /AWS's AI business is growing/);
  assert.match(markdown, /its captions were not read, because no model is ready to read frames\./);
  assert.deepEqual(notices, ["Captions of video 1 (1:01) were not read: no model is ready to read frames."]);
});

test("captions that could not be read for now fail the import, so a resend reads them", async () => {
  const cut = new StandInModel({
    reply: [
      says('{"captions":true,"top":0.78,"bottom":0.95}'),
      { ...says("the first three years of the busi"), stopReason: "length" as const },
    ],
  });

  await assert.rejects(read(cut), /nothing was staged; send the link again later/);
});

// Intent: a trial's limit refuses a frame request, so the post must be kept
// rather than fail each time it is sent.
test("during a paid trial no model is asked to read frames", () => {
  const config = loadConfig({ TUBER_TRIAL: "on", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", TUBER_CLOUDFLARE_AI_TOKEN: "cf-gateway-test-000000", TUBER_READINGLITE_TOKEN: "rl_test_000000" });

  assert.equal(captionModel(config, ledger()), "captions are not read while a paid trial's spending limit is on");
});

// Intent: the remit's "never print tokens": these programs read strangers'
// pages and videos.
test("yt-dlp and ffmpeg are run with no token or key in their environment", async (t) => {
  process.env.TUBER_CLOUDFLARE_AI_TOKEN = "cf-gateway-test-000000";
  process.env.TUBER_READINGLITE_TOKEN = "rl_test_000000";
  t.after(() => {
    delete process.env.TUBER_CLOUDFLARE_AI_TOKEN;
    delete process.env.TUBER_READINGLITE_TOKEN;
  });

  const env = await runner("/opt/tuber/tools")("env", [], { cwd: "/", timeoutMs: 10_000 });

  assert.deepEqual(env.trim().split("\n").map((line) => line.split("=")[0]).sort(), ["HOME", "LANG", "PATH"]);
});

// Intent: one model setting serves every model call, captions included: under Auto Router the frames go to the
// router with no tools and only a checked model's reading is used.
test("an Auto Router setting reads a video's frames as an image request with no tools, and refuses an unchecked model's reading", async () => {
  const store = ledger();
  const checked = config();
  const id = "anthropic/claude-haiku-5.5";
  store.recordCheck(id, checkKey(checked, parseSpec(id)!), true, "2026-12-15T00:00:00Z");
  store.setSetting("model", "anthropic/auto");
  const requests: { headers: Headers; body: { model: string; tools?: unknown; messages: { content: unknown }[] } }[] = [];
  const reading = [JSON.stringify({ captions: true, top: 0.78, bottom: 0.95 }), CAPTIONS];
  let routed = id;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return streamedReply(reading[requests.length - 1] ?? CAPTIONS, { routed });
  };
  try {
    const { fetch } = web({ "api.fxtwitter.com": fixture("x-video.json"), "video.twimg.com": "mp4" });
    const fetchers = () => new Fetchers({ toolsDir: "/nonexistent", invidiousUrls: [], captionModel: () => captionModel(checked, store), fetch, run: ffmpeg });

    const { markdown } = await fetchers().document(parseLink(VIDEO_POST)!);

    assert.ok(markdown.includes(CAPTIONS));
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.body.model, "cloudflare/auto");
      assert.equal(request.body.tools, undefined);
      assert.equal(request.headers.get("cf-aig-allowed-models"), id);
      assert.match(JSON.stringify(request.body.messages), /"type":"image_url"/);
    }

    routed = "anthropic/claude-opus-5.5";
    requests.length = 0;
    await assert.rejects(fetchers().document(parseLink(VIDEO_POST)!), /anthropic\/claude-opus-5\.5 answered, which has not passed its check/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
