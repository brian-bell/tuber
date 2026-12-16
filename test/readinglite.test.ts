import assert from "node:assert/strict";
import { test } from "node:test";
import { ReadingLiteClient } from "../src/readinglite.js";

// Intent: the spec's "reading-lite client over /mcp".
// Answers as reading-lite's stateless /mcp does: one JSON-RPC reply per POST,
// a tool's result as JSON text, and a failed call as isError with http_status.
function server(tool: (name: string, args: Record<string, unknown>) => { body: unknown; isError?: boolean }) {
  const seen: { authorization: string | null; method: string; name?: string }[] = [];
  const answer: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname !== "/mcp" || init?.method !== "POST") return new Response(null, { status: 405 });
    const request = JSON.parse(String(init.body));
    seen.push({ authorization: new Headers(init.headers).get("authorization"), method: request.method, name: request.params?.name });
    if (request.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (request.method === "initialize") {
      result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "reading-lite", version: "2.2.0" } };
    } else {
      const { body, isError } = tool(request.params.name, request.params.arguments);
      result = { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError ? { isError } : {}) };
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  return { answer, seen };
}

test("a submit sends the token and reads back the reading's id", async () => {
  const { answer, seen } = server(() => ({ body: { id: "rd_essay", status: "pending", existing: true } }));
  const client = new ReadingLiteClient("https://readinglite.ai", "rl_test_token", answer);

  assert.deepEqual(await client.submitUrl("https://paulgraham.com/greatwork.html"), { id: "rd_essay", existing: true });
  const call = seen.find((request) => request.method === "tools/call")!;
  assert.equal(call.name, "submit_url");
  assert.equal(call.authorization, "Bearer rl_test_token");
});

test("a reading that is gone reads as none, and other failures are thrown", async () => {
  const gone = new ReadingLiteClient("https://readinglite.ai", "rl_test_token", server(() => ({ body: { http_status: 404, error: "unknown id" }, isError: true })).answer);
  assert.equal(await gone.getReading("rd_gone"), null);

  const limited = new ReadingLiteClient("https://readinglite.ai", "rl_test_token", server(() => ({ body: { http_status: 429, error: "rate limited" }, isError: true })).answer);
  await assert.rejects(limited.getReading("rd_essay"), /rate limited/);
});

test("a refused token is named as such", async () => {
  const client = new ReadingLiteClient("https://readinglite.ai", "rl_test_token", async () => new Response("unauthorized", { status: 401 }));

  await assert.rejects(client.getReading("rd_essay"), /bad or missing token/);
});

// Intent: the spec's dedup on video and post ids, over reading-lite's pages.
test("a search reads past the first page of matches", async () => {
  const library = Array.from({ length: 120 }, (_, i) => ({ id: `rd_${i}`, url: `https://x.com/writer/status/18000000000000${i}` }));
  const { answer } = server((_name, args) => {
    const { offset = 0, limit = 20 } = args as { offset?: number; limit?: number };
    return { body: { readings: library.slice(offset, offset + limit), has_more: offset + limit < library.length } };
  });
  const client = new ReadingLiteClient("https://readinglite.ai", "rl_test_token", answer);

  assert.deepEqual(await client.search("18000000000000"), library);
});
