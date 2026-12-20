import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { research, type BrowseRequest, type Request } from "../src/research/run.js";
import { fixture } from "./recorded.js";

// Intent: TUBE-90 opens an owner's public page before searching and follows only reader-selected numbered links.
const url = "https://www.githubstatus.com/";
const now = Date.parse("2026-12-18T20:00:00Z");
const body = fixture("research/githubstatus.html");
const uptime = fixture("research/githubstatus-uptime.html");

// The request as the bot builds it: the owner's whole message, and the question without its link.
const asked = (browse: BrowseRequest): Request => ({ text: [browse.question, browse.url].filter(Boolean).join(" "), topic: undefined, failed: undefined, ...browse });

function world(reader: (prompt: string) => string) {
  const opened: string[] = [];
  const searched: string[] = [];
  return {
    opened, searched,
    deps: {
      search: async (query: string) => { searched.push(query); return []; },
      page: async (address: string) => {
        opened.push(address);
        if (address === `${url}uptime`) return { url: address, body: uptime, status: 200, contentType: "text/html" };
        if (address !== url) throw new Error("page unavailable");
        return { url, body, status: 200, contentType: "text/html" };
      },
      resolve: async () => ["1.1.1.1"],
      reserve: () => ({ ok: true as const }),
      read: async (prompt: string) => reader(prompt),
      now: () => now,
    },
  };
}

test("an answered owner link is cited without a search", async () => {
  const w = world(() => JSON.stringify({ claims: [{ text: "All Systems Operational", spans: ["S1.1"] }], conflicts: [], links: [] }));
  const result = await research(w.deps, asked({ question: "is GitHub down?", url, query: "GitHub status" }), new AbortController().signal);
  assert.deepEqual(w.opened, [url]);
  assert.deepEqual(w.searched, []);
  assert.match(result.text, /All Systems Operational \[1\]/);
  assert.match(result.text, /https:\/\/www\.githubstatus\.com\//);
});

test("a question answered one link deeper cites the recorded linked page", async () => {
  const w = world((prompt) => {
    const line = prompt.split("\n").find((row) => /^S2\.\d+: .*Powered by Atlassian Statuspage/.test(row));
    return line ? JSON.stringify({ claims: [{ text: "Atlassian Statuspage powers it.", spans: [line.slice(0, line.indexOf(":"))] }], conflicts: [], links: [] }) : JSON.stringify({ claims: [], conflicts: [], links: [1] });
  });
  const result = await research(w.deps, asked({ question: "who powered the historical uptime page?", url }), new AbortController().signal);
  assert.deepEqual(w.opened, [url, `${url}uptime`]);
  assert.deepEqual(w.searched, []);
  assert.match(result.text, /Atlassian Statuspage powers it\. \[2\]/);
  assert.match(result.text, /https:\/\/www\.githubstatus\.com\/uptime/);
});

test("reader-supplied addresses and searches are ignored, and recorded links fit the evidence budget", async () => {
  const address = "https://genai.owasp.org/llmrisk/llm01-prompt-injection/";
  const opened: string[] = [];
  const prompts: string[] = [];
  const searched: string[] = [];
  const result = await research({
    search: async (query) => { searched.push(query); return []; },
    page: async (url) => { opened.push(url); return { url, body: fixture("research/owasp-prompt-injection.html"), status: 200, contentType: "text/html" }; },
    resolve: async () => ["1.1.1.1"],
    reserve: () => ({ ok: true }),
    read: async (prompt) => { prompts.push(prompt); return JSON.stringify({ claims: [], conflicts: [], links: [], address: "https://example.com/", search: "private conversation" }); },
    now: () => now,
  }, asked({ question: "what is prompt injection?", url: address }), new AbortController().signal);
  assert.deepEqual(opened, [address]);
  assert.deepEqual(searched, []);
  assert.equal(prompts.length, 1);
  assert.ok(Buffer.byteLength(prompts[0]!, "utf8") <= 8 * 1024);
  assert.match(prompts[0]!, /L20:/);
  assert.match(result.text, /could not check an answer/);
});

test("an unanswered lookup opens three, three and two pages, no more at once than the browser service accepts, and asks the reader three times", async () => {
  const security = "https://genai.owasp.org/llmrisk/llm01-prompt-injection/";
  const opened: string[] = [];
  const rounds: number[] = [];
  const searched: string[] = [];
  const accepts = Number(/^MaxConnections=(\d+)$/m.exec(readFileSync(new URL("../../deploy/systemd/tuber-browser-public.socket", import.meta.url), "utf8"))![1]);
  const refused: string[] = [];
  let connections = 0;
  await research({
    search: async (query) => { searched.push(query); return [{ url }, { url: `${url}uptime` }, { url: security }]; },
    page: async (address) => {
      opened.push(address);
      if (connections >= accepts) {
        refused.push(address);
        throw new Error("the browser stopped without an answer");
      }
      connections++;
      await new Promise((resolve) => setImmediate(resolve));
      connections--;
      if (address === url) return { url, body, status: 200, contentType: "text/html" };
      if (address === `${url}uptime`) return { url: address, body: uptime, status: 200, contentType: "text/html" };
      if (address === security) return { url: address, body: fixture("research/owasp-prompt-injection.html"), status: 200, contentType: "text/html" };
      throw new Error("page unavailable");
    },
    resolve: async () => ["1.1.1.1"],
    reserve: () => ({ ok: true }),
    read: async () => {
      rounds.push(opened.length);
      return JSON.stringify({ claims: [], conflicts: [], links: rounds.length === 1 ? [2, 3, 4] : rounds.length === 2 ? [5, 6, 7] : [] });
    },
    now: () => now,
  }, asked({ question: "what is the evidence?", query: "github status" }), new AbortController().signal);
  assert.equal(searched.length, 1);
  assert.deepEqual(refused, []);
  assert.deepEqual(rounds, [3, 6, 8]);
  assert.equal(opened.length, 8);
});

test("an official alternative never exceeds the twelve-word search limit", async () => {
  const w = world(() => JSON.stringify({ claims: [], conflicts: [], links: [] }));
  const query = "one two three four five six seven eight nine ten eleven twelve";
  await research(w.deps, asked({ question: "what is this about?", query }), new AbortController().signal);
  assert.deepEqual(w.searched, [query]);
});

test("only a numbered link found on the page can be opened", async () => {
  let reads = 0;
  const w = world(() => JSON.stringify({ claims: [], conflicts: [], links: reads++ === 0 ? [1, 999] : [], address: "https://example.com/" }));
  await research(w.deps, asked({ question: "where is historical uptime?", url }), new AbortController().signal);
  assert.deepEqual(w.opened, [url, "https://www.githubstatus.com/uptime"]);
  assert.deepEqual(w.searched, []);
});

test("a search of more than twelve words is not sent, and the owner is told so in words", async () => {
  const w = world(() => JSON.stringify({ claims: [], conflicts: [], links: [] }));
  const result = await research(w.deps, asked({ question: "what is this about?", query: "one two three four five six seven eight nine ten eleven twelve thirteen" }), new AbortController().signal);
  assert.deepEqual(w.searched, []);
  assert.match(result.text, /could not make a short public search/);
});
