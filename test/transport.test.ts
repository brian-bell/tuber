import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as createTlsServer } from "node:https";
import { createServer } from "node:net";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Bot } from "../src/bot.js";
import { briefDeps } from "../src/briefings/deps.js";
import { followPublic, isPrivateAddress } from "../src/briefings/public.js";
import { createPublicFetch, publicFetch, publicLookup } from "../src/briefings/transport.js";
import { DeleteGate } from "../src/gate.js";
import { Importer } from "../src/importer.js";
import { FakeChat, config, ledger, Library, OWNER } from "./fakes.js";

// Intent: the captain chose that a model-named feed's connection is bound to verified public addresses at setup and at every recurring read
// through one shared transport (TUBE-188 review round 2, finder-feed-public-transport). The address checked is the address connected to.

const answer = (addresses: { address: string; family: number }[]) => (_host: string, _options: { all: true }, done: (err: null, a: typeof addresses) => void) => done(null, addresses);
const lookedUp = (resolve: ReturnType<typeof answer>, all = true) =>
  new Promise<{ err: unknown; address: unknown }>((done) => publicLookup(resolve as never)("feed.example.net", { all }, (err, address) => done({ err, address })));

test("a name that answers with any private address is refused, even beside a public one (rebinding)", async () => {
  const mixed = await lookedUp(answer([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]));
  assert.match(String((mixed.err as Error).message), /private or loopback/);
  const loopback = await lookedUp(answer([{ address: "::1", family: 6 }]), false);
  assert.match(String((loopback.err as Error).message), /private or loopback/);
});

test("a name that answers only public addresses connects to what was checked", async () => {
  const one = await lookedUp(answer([{ address: "93.184.216.34", family: 4 }]), false);
  assert.equal(one.err, null);
  assert.equal(one.address, "93.184.216.34");
});

test("the transport makes no connection to a local listener, by name or by literal address", async () => {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(publicFetch(`https://localhost:${port}/feed`), /private or loopback/);
    await assert.rejects(publicFetch(`https://127.0.0.1:${port}/feed`), /private or loopback/);
    await assert.rejects(publicFetch(`http://example.net/feed`), /only https/);
    assert.equal(connections, 0);
  } finally {
    server.close();
  }
});

// Intent: the same review finding, "apply a conservative, normalized public-unicast policy at both sites": the one classifier the literal check and
// the socket lookup share refuses every address that is not public unicast, deprecated site-local and mapped private addresses included.
test("the address policy refuses nonpublic IPv4 and IPv6 forms and accepts public ones", () => {
  for (const address of ["fec0::1", "fc00::1", "fd12:3456::1", "fe80::1", "::1", "::", "ff02::1", "::ffff:10.0.0.1", "::ffff:a00:1", "0:0:0:0:0:ffff:7f00:1", "::10.0.0.1", "64:ff9b::a00:1", "2001:db8::1", "2002:c0a8:101::1", "2001::1", "3fff::1", "192.0.2.1", "198.51.100.7", "203.0.113.9", "169.254.169.254", "100.64.0.1", "10.1.2.3", "not an address"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["2606:4700:4700::1111", "2a00:1450:4001::200e", "93.184.216.34", "8.8.8.8", "::ffff:93.184.216.34"]) assert.equal(isPrivateAddress(address), false, address);
});

// Intent: "a positive HTTPS transport check with disposable resources": a feed is read over a real TLS connection, and a compressed answer that
// grows past the limit when decoded is refused.
test("the transport reads an https answer, decodes it, and refuses a compressed answer that decodes past the limit", async () => {
  const feed = "<feed><title>Disposable</title></feed>";
  const server = createTlsServer({ key: readFileSync("test/fixtures/transport/key.pem"), cert: readFileSync("test/fixtures/transport/cert.pem") }, (req, res) => {
    const body = req.url === "/bomb" ? gzipSync(Buffer.alloc(20_000_000)) : gzipSync(feed);
    res.writeHead(200, { "content-type": "application/atom+xml", "content-encoding": "gzip" });
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const fetcher = createPublicFetch({ lookup: ((_host: string, options: { all?: boolean }, done: (err: null, address: unknown, family?: number) => void) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4))) as never, tls: { ca: readFileSync("test/fixtures/transport/cert.pem") } });
  try {
    const res = await fetcher(`https://feed.test:${port}/atom`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), feed);
    await assert.rejects(fetcher(`https://feed.test:${port}/bomb`), /too large/);
  } finally {
    server.close();
  }
});

// Intent: "an observable production-wiring check": with no stand-in fetch given, the bot sends feed setup, manual runs and scheduled runs through
// the public-only transport, so removing the wiring fails here.
test("without a stand-in fetch, setup and every run reach feeds through the public-only transport", () => {
  const settings = config();
  const library = new Library();
  const store = ledger();
  const bot = new Bot({ config: settings, chat: new FakeChat(), client: library, importer: new Importer(library, store, { baseUrl: settings.readingLiteUrl, sleep: async () => {} }), gate: new DeleteGate(library, store, settings.readingLiteUrl), ledger: store, ownerId: OWNER, web: { resolve: async () => ["93.184.216.34"] }, now: () => Date.parse("2026-12-24T11:15:00.000Z") });
  const chat = (bot as unknown as { briefings: { deps: { transport?: unknown; read: { transport?: unknown } } } }).briefings;
  assert.equal(chat.deps.transport, publicFetch);
  assert.equal(chat.deps.read.transport, publicFetch);
});

// Intent: the same finding for "the installed timer": the standalone `brief` command's reads go through the public-only transport.
test("the installed timer's briefing run reads feeds through the public-only transport", () => {
  const deps = briefDeps(config(), ledger(), undefined, false, () => new Date("2026-12-24T11:15:00.000Z"));
  assert.equal(deps.read.transport, publicFetch);
});

// Intent: "preserve the previous limit": the name check shares the hop's deadline, so a name that never resolves ends as a timeout, not a wait.
test("a name that never resolves ends a feed hop at its deadline", { timeout: 5_000 }, async () => {
  const started = Date.now();
  await assert.rejects(followPublic("https://feed.example.net/atom", { fetch: (async () => new Response("")) as typeof fetch, resolve: () => new Promise<string[]>(() => {}), headers: {}, timeoutMs: 100 }), /timed? ?out|aborted|timeout/i);
  assert.ok(Date.now() - started < 2_000);
});

// Intent: same limit, as the installed timer runs it: a process with nothing else open must reach the deadline of a name that never answers, not exit early.
test("a process whose only pending work is a stalled name check still rejects at the hop deadline", { timeout: 10_000 }, async () => {
  // The child is killed after 4 seconds, so a regression that leaves the interval running fails this test at once instead of holding the runner open.
  const module = new URL("../src/briefings/public.js", import.meta.url).href;
  const script = `import { followPublic } from ${JSON.stringify(module)};
try { await followPublic("https://feed.example.net/atom", { fetch: async () => new Response(""), resolve: () => new Promise(() => {}), headers: {}, timeoutMs: 200 }); } catch (e) { console.log("rejected"); }`;
  const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"], timeout: 4_000, killSignal: "SIGKILL" });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.on("close", (code) => resolve({ code, text }));
  });
  assert.deepEqual(out, { code: 0, text: "rejected\n" }, "the child exits cleanly after the rejection");
});
