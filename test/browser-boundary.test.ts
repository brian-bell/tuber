// Rule: a web page is opened only by the browser service, and for a public lookup it reaches only public https
// hosts. These tests use the real proxy and the real Chromium; the pages are disposable local servers.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as https } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as http, type Server } from "node:http";
import { connect, createServer as tcp, type AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { proxiedLaunch, render } from "../src/repair/render.js";
import { RESEARCH_LIMITS } from "../src/research/limits.js";
import { startPublicProxy } from "../src/research/proxy.js";

const CHROMIUM = process.env.TUBER_CHROMIUM ?? "/usr/bin/chromium";
const skip = existsSync(CHROMIUM) ? false : "no Chromium on this computer";

// Chromium's own sandbox needs a user namespace, which a hosted CI account may be denied: the browser then aborts at startup
// whatever the code does. The network boundary under test does not depend on that sandbox, so there the tests run without it.
// It counts as denied only when Chromium's own error states a sandbox or user-namespace denial (the zygote source file also reports unrelated failures, so it is not matched) and it then starts without it; any other
// launch failure, a timeout included, fails the suite with its own error.
const SANDBOX_DENIED = /No usable sandbox|Failed to move to new namespace|(?:namespace|clone)[^\n]*Operation not permitted|Operation not permitted[^\n]*(?:namespace|clone)/i;
const started = (sandbox: boolean) => chromium.launch({ executablePath: CHROMIUM, chromiumSandbox: sandbox }).then((browser) => browser.close());
const sandboxed = skip
  ? false
  : await started(true).then(
      () => true,
      async (err: unknown) => {
        if (!SANDBOX_DENIED.test(String(err))) throw err;
        await started(false);
        return false;
      },
    );
const launch: typeof chromium.launch = (options) => chromium.launch({ ...options, chromiumSandbox: sandboxed });

async function disposable(): Promise<{ server: Server; port: number; hits: { count: number; held: Set<() => void> } }> {
  const hits = { count: 0, held: new Set<() => void>() };
  const server = http((req, res) => {
    hits.count++;
    if (req.url === "/hang") {
      hits.held.add(() => res.end());
      return;
    }
    res.setHeader("content-type", "text/html").end("<p>a page served from this machine's own network</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, hits };
}

const connectLine = (proxyPort: number, target: string) =>
  new Promise<string>((resolve) => {
    const socket = connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.once("data", (data) => {
      resolve(String(data).split("\r\n")[0]!);
      socket.destroy();
    });
    socket.on("error", () => resolve("error"));
  });

test("the proxy tunnels only to port 443 of a public host, and connects to the address it judged", async () => {
  const dialed: string[] = [];
  const answers = new Map([["public.example.com", ["93.184.216.34"]], ["inside.example.com", ["10.1.2.3"]], ["mixed.example.com", ["93.184.216.34", "127.0.0.1"]]]);
  const echo = tcp((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const proxy = await startPublicProxy(
    async (host) => answers.get(host) ?? [],
    (address, port) => {
      dialed.push(`${address}:${port}`);
      return connect((echo.address() as AddressInfo).port, "127.0.0.1");
    },
  );
  try {
    assert.equal(await connectLine(proxy.port, "public.example.com:443"), "HTTP/1.1 200 Connection Established");
    assert.deepEqual(dialed, ["93.184.216.34:443"]);
    for (const target of ["public.example.com:80", "inside.example.com:443", "mixed.example.com:443", "127.0.0.1:443", "[::1]:443", "localhost:443", "unknown.example.com:443", "10.0.0.1:443"]) {
      assert.equal(await connectLine(proxy.port, target), "HTTP/1.1 403 Forbidden", target);
    }
    assert.equal(dialed.length, 1);
  } finally {
    await proxy.close();
    echo.close();
  }
});

test("the proxy does not dial for a client that left while its name was being looked up", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const dialed: string[] = [];
  const proxy = await startPublicProxy(
    async () => {
      await waiting;
      return ["93.184.216.34"];
    },
    (address) => {
      dialed.push(address);
      return connect(1, "127.0.0.1");
    },
  );
  try {
    const socket = connect(proxy.port, "127.0.0.1", () => socket.write("CONNECT public.example.com:443 HTTP/1.1\r\nHost: public.example.com:443\r\n\r\n"));
    socket.on("error", () => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(dialed, []);
  } finally {
    await proxy.close();
  }
});

test("a real Chromium with only the proxy's route out cannot reach this machine's network by page, script or WebSocket", { skip }, async () => {
  const { server, port, hits } = await disposable();
  const proxy = await startPublicProxy(async () => ["93.184.216.34"]);
  const browser = await launch({ executablePath: CHROMIUM, ...proxiedLaunch(proxy.port) });
  try {
    // No route hook is set: what stops these is the network boundary alone.
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    await assert.rejects(page.goto(`https://127.0.0.1:${port}/`, { timeout: 15_000 }), /ERR_/);
    await assert.rejects(page.goto(`http://127.0.0.1:${port}/`, { timeout: 15_000 }), /ERR_/);
    const probe = await context.newPage();
    const outcome = await probe.evaluate(
      (target) =>
        new Promise<string>((resolve) => {
          const socket = new WebSocket(`ws://127.0.0.1:${target}/`);
          socket.onopen = () => resolve("open");
          socket.onerror = () => resolve("error");
        }),
      port,
    );
    // The proxy answers a plain http request itself, with a refusal, so the script may see an answer; the local server must see nothing.
    await probe.evaluate((target) => fetch(`http://127.0.0.1:${target}/`, { mode: "no-cors" }).then(() => "answered", () => "failed"), port);

    assert.equal(outcome, "error");
    assert.equal(hits.count, 0);
    assert.ok(proxy.refused.some((line) => line.startsWith("http ")) && proxy.refused.length >= 3, proxy.refused.join(", "));
  } finally {
    await browser.close();
    await proxy.close();
    server.close();
  }
});

test("the same Chromium without the proxy reaches the local page, so the refusals above are the proxy's", { skip }, async () => {
  const { server, port, hits } = await disposable();
  try {
    const page = await render(`http://127.0.0.1:${port}/`, CHROMIUM, { launch });
    assert.equal(page.status, 200);
    assert.ok(hits.count >= 1);
  } finally {
    server.close();
  }
});

test("a public-only render refuses an address on this machine, plain http and a name it cannot judge public", { skip }, async () => {
  const { server, port, hits } = await disposable();
  try {
    await assert.rejects(render(`https://127.0.0.1:${port}/`, CHROMIUM, { publicOnly: true, launch }), /could not open|blocked/i);
    await assert.rejects(render(`http://127.0.0.1:${port}/`, CHROMIUM, { publicOnly: true, launch }), /only https/);
    await assert.rejects(render("https://page.example.com/", CHROMIUM, { publicOnly: true, launch, resolve: async () => ["127.0.0.1"] }), /could not open/);
    assert.equal(hits.count, 0);
  } finally {
    server.close();
  }
});

// Waits for a condition for a bounded time, so a regression fails the test instead of hanging it.
async function until(what: string, condition: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The processes this test's own child tree holds, not every browser on the machine.
const childrenOf = (pid: number): string[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

test("a render stops when its signal does, with its browser closed", { skip }, async () => {
  const { server, port, hits } = await disposable();
  try {
    const controller = new AbortController();
    const pending = render(`http://127.0.0.1:${port}/hang`, CHROMIUM, { signal: controller.signal, launch });
    pending.catch(() => {});
    await until("the page request", () => hits.count > 0);
    // Chromium is this process's own child; none is left once the render has stopped.
    assert.ok(childrenOf(process.pid).length > 0);
    const stopped = Date.now();
    controller.abort(new Error("stopped"));
    await assert.rejects(pending, /stopped/);
    assert.ok(Date.now() - stopped < 5_000);
    await until("the browser to exit", () => childrenOf(process.pid).length === 0);
  } finally {
    for (const release of hits.held) release();
    server.close();
  }
});

test("a render whose signal ended before the browser started leaves no browser and no proxy", { skip }, async () => {
  const controller = new AbortController();
  controller.abort(new Error("stopped"));

  await assert.rejects(render("https://page.example.com/", CHROMIUM, { publicOnly: true, launch, signal: controller.signal, resolve: async () => ["93.184.216.34"] }), /stopped/);

  assert.deepEqual(childrenOf(process.pid), []);
});

test("the browser service process stops rendering when its client closes the connection", { skip: skip || (!sandboxed && "the service launches Chromium with its sandbox, which this machine does not allow") }, async () => {
  const { server, port, hits } = await disposable();
  const host = spawn(process.execPath, [fileURLToPath(new URL("../src/repair/browser-host.js", import.meta.url))], { env: { ...process.env, TUBER_CHROMIUM: CHROMIUM }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<number | null>((resolve) => host.once("exit", resolve));
  let answer = "";
  host.stdout.on("data", (chunk) => (answer += chunk));
  try {
    host.stdin.write(`http://127.0.0.1:${port}/hang\n`);
    await until("the page request", () => hits.count > 0);
    assert.ok(childrenOf(host.pid!).length > 0);
    host.stdin.destroy();
    const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 10_000).unref())]);
    assert.equal(code, 0, answer);
    assert.match(answer, /closed the connection/);
  } finally {
    host.kill();
    for (const release of hits.held) release();
    server.close();
  }
});

test("a render whose signal ends while the browser is still starting closes its proxy at once and its late browser after", async () => {
  const controller = new AbortController();
  let proxyPort = 0;
  let proxyClosed: Promise<void> | undefined;
  let lateClosed = false;
  let release: (browser: Browser) => void = () => {};
  const launching = new Promise<Browser>((resolve) => (release = resolve));
  const pending = render("https://page.example.com/", CHROMIUM, {
    publicOnly: true,
    signal: controller.signal,
    plainMs: 0,
    resolve: async () => ["93.184.216.34"],
    launch: () => launching,
    startProxy: async (resolve) => {
      const proxy = await startPublicProxy(resolve);
      proxyPort = proxy.port;
      const close = proxy.close.bind(proxy);
      return { ...proxy, close: () => (proxyClosed = close()) };
    },
  });
  await until("the proxy to be open", () => proxyPort > 0);
  assert.equal(await listening(proxyPort), true);

  controller.abort(new Error("stopped"));

  await assert.rejects(pending, /stopped/);
  await proxyClosed;
  assert.equal(await listening(proxyPort), false);
  release({ close: async () => void (lateClosed = true) } as unknown as Browser);
  await until("the late browser to be closed", () => lateClosed);
});

const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });

// Intent: a public lookup reads a busy page from what has loaded by the render budget, inside the page limit, instead of
// losing it. The page is an https server of this machine behind the real proxy (its dial is pointed at it) whose script
// asks for something new as soon as the last answer arrives, so the network is never quiet.
async function busySite(): Promise<{ port: number; pings: () => number; close: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "tuber-busy-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=busy.example.com", "-addext", "subjectAltName=DNS:busy.example.com", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const server = https({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (req, res) => {
    if (req.url?.startsWith("/ping")) {
      pings++;
      setTimeout(() => res.setHeader("content-type", "text/plain").end("ok"), 50);
      return;
    }
    res.setHeader("content-type", "text/html").end(
      "<!doctype html><title>Busy</title><p>The Celtics play at home tonight, tip-off at 7:30 in the evening.</p><script>const again = () => fetch('/ping?' + Math.random()).then(again, again); again();</script>",
    );
  });
  let pings = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, pings: () => pings, close: () => (server.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("a public-only render reads a page that never stops requesting from what has loaded, within the page limit", { skip }, async () => {
  const site = await busySite();
  try {
    const started = Date.now();
    const page = await render("https://busy.example.com/", CHROMIUM, {
      publicOnly: true,
      launch: (options) => launch({ ...options, args: [...(options?.args ?? []), "--ignore-certificate-errors"] }),
      resolve: async () => ["93.184.216.34"],
      startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")),
    });
    const took = Date.now() - started;

    assert.match(page.body, /Celtics play at home tonight/);
    assert.ok(site.pings() > 5, "the page really kept requesting");
    assert.ok(took < RESEARCH_LIMITS.pageMs, `read in ${took} ms, not inside ${RESEARCH_LIMITS.pageMs} ms`);
  } finally {
    site.close();
  }
});

// Intent: TUBE-111, from the captain's choice on TUBE-109's card: a public lookup reads a page with a plain request first and
// starts Chromium only for a page that needs scripts. The pages are https servers of this machine behind the real proxy,
// whose dial is pointed at them; the browser is a seam that records whether it was asked for, so these need no Chromium.
async function plainSite(host: string, handler: Parameters<typeof https>[1]): Promise<{ port: number; cert: string; close: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "tuber-plain-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  const server = https({ key: readFileSync(join(dir, "key.pem")), cert }, handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, cert, close: () => (server.close(), server.closeAllConnections(), rmSync(dir, { recursive: true, force: true })) };
}

const ARTICLE = "<!doctype html><html><head><title>Harbour report</title></head><body><main><p>The harbour authority said on Tuesday that the ferry crossing will run every twenty minutes through the winter timetable.</p><p>Tickets bought before the change stay valid on every sailing until the end of March, the authority added.</p><p>Passengers who need help boarding can ask the crew at the gate, and a second terminal opens next month.</p></main></body></html>";

function counting() {
  const seen = { launched: 0, refused: [] as string[] };
  return {
    seen,
    options: {
      publicOnly: true as const,
      launch: (async () => {
        seen.launched++;
        throw new Error("the browser was started");
      }) as unknown as typeof chromium.launch,
    },
  };
}

test("a page whose text is in its first answer is read by a plain request and never starts Chromium", async () => {
  const site = await plainSite("plain.example.com", (_req, res) => void res.setHeader("content-type", "text/html; charset=utf-8").end(ARTICLE));
  try {
    const { seen, options } = counting();
    const page = await render("https://plain.example.com/", CHROMIUM, { ...options, plainCa: site.cert, resolve: async () => ["93.184.216.34"], startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")) });
    assert.equal(page.how, "plain");
    assert.equal(page.status, 200);
    assert.match(page.body, /ferry crossing will run every twenty minutes/);
    assert.equal(seen.launched, 0);
  } finally {
    site.close();
  }
});

test("a page that only a script fills in goes on to Chromium", async () => {
  const shell = "<!doctype html><title>App</title><div id=\"root\"></div><script src=\"/app.js\"></script><noscript>You need to enable JavaScript to run this app.</noscript>";
  const site = await plainSite("shell.example.com", (_req, res) => void res.setHeader("content-type", "text/html").end(shell));
  try {
    const { seen, options } = counting();
    await assert.rejects(render("https://shell.example.com/", CHROMIUM, { ...options, plainCa: site.cert, resolve: async () => ["93.184.216.34"], startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")) }), /browser was started/);
    assert.equal(seen.launched, 1);
  } finally {
    site.close();
  }
});

test("an error status, a document that is not text and a short page beside scripts all go on to Chromium", async () => {
  const answers: Record<string, () => [number, string, string]> = {
    "/gone": () => [403, "text/html", ARTICLE],
    "/file": () => [200, "application/pdf", "%PDF-1.4 not text"],
    "/short": () => [200, "text/html", "<title>t</title><p>Loading the scoreboard for you now, one moment please.</p><script>load()</script>"],
  };
  const site = await plainSite("mixed.example.com", (req, res) => {
    const [status, type, body] = answers[req.url!]!();
    res.writeHead(status, { "content-type": type }).end(body);
  });
  try {
    for (const path of Object.keys(answers)) {
      const { seen, options } = counting();
      await assert.rejects(render(`https://mixed.example.com${path}`, CHROMIUM, { ...options, plainCa: site.cert, resolve: async () => ["93.184.216.34"], startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")) }), /browser was started/, path);
      assert.equal(seen.launched, 1, path);
    }
  } finally {
    site.close();
  }
});

test("a plain request follows a public redirect but is refused at a redirect to a private address", async () => {
  const site = await plainSite("hop.example.com", (req, res) => {
    if (req.url === "/old") return void res.writeHead(301, { location: "/new" }).end();
    if (req.url === "/inside") return void res.writeHead(302, { location: "https://inside.example.com/secret" }).end();
    res.setHeader("content-type", "text/html").end(ARTICLE);
  });
  try {
    const resolve = async (host: string) => (host === "inside.example.com" ? ["10.1.2.3"] : ["93.184.216.34"]);
    const startProxy = (r: Parameters<typeof startPublicProxy>[0]) => startPublicProxy(r, () => connect(site.port, "127.0.0.1"));
    const followed = await render("https://hop.example.com/old", CHROMIUM, { ...counting().options, plainCa: site.cert, resolve, startProxy });
    assert.equal(followed.how, "plain");
    assert.equal(followed.url, "https://hop.example.com/new");

    const { seen, options } = counting();
    const proxies: { refused: string[] }[] = [];
    await assert.rejects(
      render("https://hop.example.com/inside", CHROMIUM, {
        ...options,
        plainCa: site.cert,
        resolve,
        startProxy: async (r) => {
          const proxy = await startPublicProxy(r, () => connect(site.port, "127.0.0.1"));
          proxies.push(proxy);
          return proxy;
        },
      }),
      /browser was started/,
    );
    assert.deepEqual(proxies[0]!.refused, ["connect inside.example.com:443"]);
    assert.equal(seen.launched, 1);
  } finally {
    site.close();
  }
});

test("a plain request stops with the signal and starts no browser", async () => {
  const held = new Set<() => void>();
  const site = await plainSite("slow.example.com", (_req, res) => void held.add(() => res.end()));
  try {
    const controller = new AbortController();
    const { seen, options } = counting();
    const pending = render("https://slow.example.com/", CHROMIUM, { ...options, signal: controller.signal, plainCa: site.cert, resolve: async () => ["93.184.216.34"], startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")) });
    await until("the request to arrive", () => held.size > 0);
    const began = Date.now();
    controller.abort(new Error("stopped"));
    await assert.rejects(pending, /stopped/);
    assert.ok(Date.now() - began < 1_000);
    assert.equal(seen.launched, 0);
  } finally {
    for (const release of held) release();
    site.close();
  }
});

test("a plain request that outlasts its own limit gives up and the browser is asked", async () => {
  const held = new Set<() => void>();
  const site = await plainSite("stall.example.com", (_req, res) => void held.add(() => res.end()));
  try {
    const { seen, options } = counting();
    await assert.rejects(render("https://stall.example.com/", CHROMIUM, { ...options, plainMs: 200, plainCa: site.cert, resolve: async () => ["93.184.216.34"], startProxy: (resolve) => startPublicProxy(resolve, () => connect(site.port, "127.0.0.1")) }), /browser was started/);
    assert.equal(seen.launched, 1);
  } finally {
    for (const release of held) release();
    site.close();
  }
});
