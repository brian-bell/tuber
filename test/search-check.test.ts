// Rule: the owner can try the search key and the public browser service on the installed machine before turning search
// on, and the key is never printed.
//
// Intent: the owner's ask for a search check, as `tuber-run search-check`: a few Brave queries with the installed key
// and two public pages through the public-only browser service, a redacted pass or fail, working while TUBER_SEARCH is off.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { RESEARCH_LIMITS } from "../src/research/limits.js";
import { searchSmoke } from "../src/research/smoke.js";
import { config, ledger } from "./fakes.js";

const KEY = "brave-test-000000";
// As example.com answered in December 2026, without its style and script.
const PAGE = {
  status: 200,
  url: "https://example.com/",
  contentType: "text/html",
  body: "<!doctype html><html lang=en><head><title>Example Domain</title></head><body><p>This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.</p></body></html>",
};
const links = () => Response.json({ web: { results: [{ url: "https://www.githubstatus.com/" }] } });

// The public browser service as a listener that answers every address the same way, and Brave as `brave` answers it.
async function smoke(t: TestContext, { env = { TUBER_BRAVE_API_KEY: KEY }, brave = links, browser = PAGE, busy = browser, used = 0 }: { env?: NodeJS.ProcessEnv; brave?: () => Response; browser?: object | undefined; busy?: object | undefined; used?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tuber-smoke-"));
  const settings = { ...config(env), browserPublicSocket: join(dir, "public.sock") };
  const opened: string[] = [];
  const service = createServer((socket) => {
    socket.once("data", (line) => {
      opened.push(String(line));
      socket.end(JSON.stringify(String(line).includes("theverge") ? busy : browser));
    });
  });
  await new Promise<void>((resolve) => service.listen(settings.browserPublicSocket, resolve));
  t.after(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = ledger();
  for (let i = 0; i < used; i++) store.reserveSearch(Date.now(), RESEARCH_LIMITS.searchesPerWindow, RESEARCH_LIMITS.windowMs);
  const keys: (string | null)[] = [];
  const lines: string[] = [];
  const passed = await searchSmoke(settings, store, (line) => lines.push(line), {
    send: async (_url, init) => {
      keys.push(new Headers(init?.headers).get("x-subscription-token"));
      return brave();
    },
    resolve: async () => ["93.184.216.34"],
    pauseMs: 0,
  });
  return { passed, text: lines.join("\n"), keys, opened, search: settings.search, spent: store.searchesUsed(Date.now(), RESEARCH_LIMITS.windowMs) };
}

test("with search off, the installed key answers three searches, spent from the allowance, and two pages open through the public service", async (t) => {
  const run = await smoke(t);

  assert.equal(run.search, false);
  assert.equal(run.passed, true, run.text);
  assert.deepEqual(run.keys, [KEY, KEY, KEY]);
  assert.equal(run.spent, 3);
  assert.deepEqual(run.opened, ["https://example.com/\n", "https://www.theverge.com/\n"]);
  assert.match(run.text, /^search-check: passed/m);
});

test("a missing key, a refused key, an answer with no links or a used-up allowance fails the check after at most one search, and the page is still tried", async (t) => {
  const cases = [
    { given: { env: {} }, says: /TUBER_BRAVE_API_KEY is not set/, sent: 0 },
    { given: { brave: () => new Response("no", { status: 403 }) }, says: /refused the key/, sent: 1 },
    { given: { brave: () => Response.json({ web: { results: [] } }) }, says: /no links/, sent: 1 },
    { given: { used: RESEARCH_LIMITS.searchesPerWindow }, says: /all 900 searches/, sent: 0 },
  ];
  for (const { given, says, sent } of cases) {
    const run = await smoke(t, given);
    assert.equal(run.passed, false, run.text);
    assert.match(run.text, says);
    assert.equal(run.keys.length, sent, run.text);
    assert.equal(run.opened.length, 2, run.text);
    assert.match(run.text, /^search-check: FAILED/m);
  }
});

test("a page the public service could not open fails the check, and a key in what the service says is not printed", async (t) => {
  const run = await smoke(t, { browser: { error: `could not open the page for ${KEY}` } });

  assert.equal(run.passed, false);
  assert.match(run.text, /FAIL {2}https:\/\/example\.com\/ .*could not open the page for \[redacted\]/);
  assert.ok(!run.text.includes(KEY));
});

// Intent: TUBE-90 makes the check open one busy public page as well as example.com, so a service that reads only quiet pages fails it.
test("a busy page the public service cannot read fails the check even when example.com opens", async (t) => {
  const run = await smoke(t, { busy: { error: "the browser could not open it: Timeout 6500ms exceeded." } });

  assert.equal(run.passed, false, run.text);
  assert.match(run.text, /pass {2}https:\/\/example\.com\/ /);
  assert.match(run.text, /FAIL {2}https:\/\/www\.theverge\.com\/ .*could not open it/);
});

test("the command reaches the check, which a paid trial refuses with nothing sent", (t) => {
  const state = mkdtempSync(join(tmpdir(), "tuber-smoke-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  // Loaded into the command's own process, so nothing it sends leaves this computer.
  const blocked = `data:text/javascript,${encodeURIComponent('globalThis.fetch = async () => { process.stderr.write("DISPATCHED"); throw new Error("blocked"); };')}`;
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = spawnSync(process.execPath, ["--import", blocked, cli, "search-check"], {
    env: { PATH: process.env.PATH, TUBER_STATE_DIR: state, TUBER_BRAVE_API_KEY: KEY, TUBER_TRIAL: "on" },
    encoding: "utf8",
    timeout: 20_000,
  });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /a paid trial never searches/);
  assert.doesNotMatch(run.stderr, /DISPATCHED/);
});

test("tuber-run lets another account run search-check", () => {
  const script = fileURLToPath(new URL("../../deploy/tuber-run", import.meta.url));
  // Past the usage check it goes on to the service's own folder, which a test machine lacks or may not enter.
  assert.notEqual(spawnSync("sh", [script, "search-check"], { encoding: "utf8" }).status, 2);
});
