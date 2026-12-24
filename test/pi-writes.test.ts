import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTool, Harness, section } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { StandInModel, said, says, calls } from "./models.js";

// Intent: TUBE-144's approved part living-chat starts by proving pi durable's write submissions, which its plan read in the types and did
// not run. A chat file keeps code-written entries beside the model's turns, so a write must be placed at once while idle, seen by the next
// request in order, kept across a reopen, read back with its data, and a write of only kind and data must be invisible to the model.

const context = BACKGROUND_CONTEXT;
const file = () => join(mkdtempSync(join(tmpdir(), "tuber-writes-")), "chat.sqlite");

function open(path: string, stand: StandInModel, tools = false) {
  const client = stand.capped(1_000);
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "tuber",
      sections: [section("preamble", () => "You are Tuber.", { tag: false })],
      tools: tools
        ? [
            defineTool({
              name: "slow",
              description: "Waits.",
              parameters: { type: "object", properties: {}, additionalProperties: false } as never,
              execute: async () => {
                await slow.gate;
                return { output: [{ type: "text", text: "done" }] };
              },
            }),
          ]
        : [],
    }),
  );
  return openNodeSqliteStorage(path).then((storage) => Harness.open(storage, { models: client.models, registry, settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } }, context)).then(async (harness) => ({
    harness,
    root: await harness.root(context, { agent: { model: { provider: client.definition.provider, modelId: client.definition.id }, thinkingLevel: "low" } }),
  }));
}

const slow = { gate: Promise.resolve() };

const texts = (prompt: { role: string; content?: unknown }[]) => prompt.filter((message) => message.role !== "system").map((message) => `${message.role}: ${said(message)}`);

async function entries(root: Awaited<ReturnType<typeof open>>["root"]) {
  const all = [];
  for (let cursor; ; ) {
    const page = await root.entries({ order: "ascending" }, 100, cursor, context);
    all.push(...page.items);
    if (!page.next) return all;
    cursor = page.next;
  }
}

test("a write with a model message, made while idle, is placed at once and the next request reads it before the person's message", async () => {
  const stand = new StandInModel({ reply: () => says("ok") });
  const { harness, root } = await open(file(), stand);
  try {
    const written = await root.submit({ type: "write", entry: { kind: "tuber.facts", data: { at: 1 }, model: [{ role: "user", content: "Tuber saved: Example https://example.test/a", timestamp: 1 }] } }, context);
    // Placed at once: the settlement does not wait for a run.
    assert.equal((await written.wait(context)).status, "done");
    assert.deepEqual((await entries(root)).map((entry) => entry.kind), ["tuber.facts"]);
    await (await root.submit({ type: "input", content: "what did you save?" }, context)).wait(context);
    assert.deepEqual(texts(stand.asked[0]!.prompt), ["user: Tuber saved: Example https://example.test/a", "user: what did you save?"]);
  } finally {
    await harness.close(context);
  }
});

test("a write of only kind and data is placed and read back with its data, and no request carries it", async () => {
  const stand = new StandInModel({ reply: () => says("ok") });
  const { harness, root } = await open(file(), stand);
  try {
    await (await root.submit({ type: "write", entry: { kind: "tuber.sent", data: { reply: 77, secret: "marker-words" } } }, context)).wait(context);
    await (await root.submit({ type: "input", content: "hello" }, context)).wait(context);
    const kept = (await entries(root)).find((entry) => entry.kind === "tuber.sent");
    assert.deepEqual(kept?.data, { reply: 77, secret: "marker-words" });
    assert.deepEqual(texts(stand.asked[0]!.prompt), ["user: hello"]);
  } finally {
    await harness.close(context);
  }
});

test("a write made while a run waits on a tool is placed after the tool round, before the next request, and not lost", async () => {
  let release!: () => void;
  slow.gate = new Promise<void>((resolve) => (release = resolve));
  const stand = new StandInModel({ reply: ({ prompt }) => (prompt.at(-1)!.role === "toolResult" || prompt.some((m) => m.role === "toolResult") ? says("finished") : calls("slow", {})) });
  const { harness, root } = await open(file(), stand, true);
  try {
    const run = await root.submit({ type: "input", content: "go" }, context);
    while (stand.asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    const written = await root.submit({ type: "write", entry: { kind: "tuber.facts", model: [{ role: "user", content: "late fact", timestamp: 2 }] } }, context);
    release();
    await run.wait(context);
    await written.wait(context);
    const second = stand.asked[1]!;
    assert.ok(texts(second.prompt).includes("user: late fact"), texts(second.prompt).join(" | "));
    assert.ok(texts(second.prompt).indexOf("user: late fact") > texts(second.prompt).findIndex((line) => line.startsWith("toolResult")));
  } finally {
    await harness.close(context);
  }
});

test("a write and a turn are still in the file after it is closed and opened again, in order, and the next request reads all of them", async () => {
  const path = file();
  const stand = new StandInModel({ reply: () => says("noted") });
  const first = await open(path, stand);
  await (await first.root.submit({ type: "write", entry: { kind: "tuber.facts", model: [{ role: "user", content: "fact one", timestamp: 1 }] } }, context)).wait(context);
  await (await first.root.submit({ type: "input", content: "first message" }, context)).wait(context);
  await first.harness.close(context);
  const again = await open(path, stand);
  try {
    await (await again.root.submit({ type: "input", content: "second message" }, context)).wait(context);
    assert.deepEqual(texts(stand.asked[1]!.prompt), ["user: fact one", "user: first message", "assistant: noted", "user: second message"]);
  } finally {
    await again.harness.close(context);
  }
});
