import { chromium, type Browser, type Page as Tab } from "playwright-core";
import { resolveAll, type ProbeDeps } from "../briefings/probe.js";
import { publicRequestGuard } from "../research/guard.js";
import { RESEARCH_LIMITS } from "../research/limits.js";
import { startPublicProxy } from "../research/proxy.js";
import type { Page } from "./browser.js";
import { MAX_BODY_BYTES, readPlain } from "./plain.js";

// How long the render still has, from its start. Undefined outside public-only mode, which waits as it always did.
type Left = () => number | undefined;

async function settle(page: Tab, left: Left): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: left() ?? 15_000 }).catch(() => {});
}

// A page that is moving on to another cannot be read until it has arrived.
async function content(page: Tab, left: Left): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.content();
    } catch (err) {
      if (attempt >= 5) throw err;
      await page.waitForEvent("framenavigated", { timeout: Math.min(2_000, left() ?? 2_000) }).catch(() => {});
      await settle(page, left);
    }
  }
}

// The browser's only way out in public-only mode is the proxy. Loopback goes through it too: Chromium otherwise skips a proxy for it.
export const proxiedLaunch = (port: number) => ({ proxy: { server: `http://127.0.0.1:${port}`, bypass: "<-loopback>" }, args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });

export interface RenderOptions {
  publicOnly?: boolean;
  // Ends the render and closes the browser at once; the service passes the connection's end.
  signal?: AbortSignal;
  resolve?: ProbeDeps["resolve"];
  // Seams for tests of cancellation during a slow launch.
  launch?: typeof chromium.launch;
  startProxy?: typeof startPublicProxy;
  // Public-only mode takes the page as it stands this long after the render starts; the limit unless a test sets it.
  budgetMs?: number;
  // Public-only mode tries a plain request first, this long; a test sets it.
  plainMs?: number;
  // A certificate authority the plain request trusts, for a test's own page.
  plainCa?: string;
}

export async function render(address: string, executablePath: string, { publicOnly = false, signal, resolve = resolveAll, launch = (options) => chromium.launch(options), startProxy = startPublicProxy, budgetMs = RESEARCH_LIMITS.renderBudgetMs, plainMs = RESEARCH_LIMITS.plainMs, plainCa }: RenderOptions = {}): Promise<Page> {
  const url = new URL(address);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("not a web link");
  if (publicOnly && url.protocol !== "https:") throw new Error("only https addresses are opened here");
  signal?.throwIfAborted();
  // A page that keeps requesting never goes quiet, so a lookup reads what has loaded when the budget ends.
  // Repair and briefing reads are not given one: they wait for the page to settle.
  const started = Date.now();
  const left: Left = () => (publicOnly ? Math.max(1, budgetMs - (Date.now() - started)) : undefined);
  // In public-only mode all of the browser's traffic goes through the proxy, which judges and connects to each address itself.
  const proxy = publicOnly ? await startProxy(resolve) : undefined;
  let browser: Browser | undefined;
  // The proxy goes with the signal even while the browser is still starting, when there is no browser to close.
  const stop = () => {
    void browser?.close().catch(() => {});
    void proxy?.close().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    // The time the plain request takes is part of the render's budget, so a page it cannot read has less left for the browser.
    const plain = proxy && plainMs > 0 ? await readPlain(address, proxy.port, { signal, limitMs: Math.min(plainMs, left() ?? plainMs), ...(plainCa ? { ca: plainCa } : {}) }) : undefined;
    if (plain) return plain;
    const starting = launch({
      executablePath,
      chromiumSandbox: true,
      ...(proxy ? proxiedLaunch(proxy.port) : {}),
    });
    // A browser that arrives after the signal ended is closed, not leaked.
    starting.then((late) => (signal?.aborted ? late.close().catch(() => {}) : undefined), () => {});
    browser = await (signal ? Promise.race([starting, new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener("abort", () => reject(signal.reason), { once: true })))]) : starting);
    // The signal may have ended while the browser was starting, before it could close one.
    if (signal?.aborted) throw signal.reason;
    // The same browser, named as it is with a window: many sites refuse the
    // headless name outright, whoever is asking.
    const major = browser.version().split(".")[0];
    const context = await browser.newContext({
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
      acceptDownloads: false,
      ...(publicOnly ? { serviceWorkers: "block" as const } : {}),
    });
    if (publicOnly) {
      // Every request is judged, the page's own and each redirect's and script's: an address that
      // is public when asked for must not lead the browser to this machine's own network.
      const allowed = publicRequestGuard(resolve);
      await context.route("**/*", async (route) => ((await allowed(route.request().url())) ? route.continue() : route.abort("blockedbyclient")));
    }
    const page = await context.newPage();
    // A challenge page answers with an error and then loads the real one, so the
    // last navigation is the one that counts.
    let last = await page.goto("about:blank");
    page.on("response", (response) => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) last = response;
    });
    try {
      const first = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: left() ?? 45_000 });
      last ??= first;
    } catch (err) {
      if (/Download is starting/.test(String(err))) throw new Error("it is a file to download, not a page");
      // The budget ended after the site had answered: what has loaded is read. Nothing loaded fails as before.
      if (!(publicOnly && last && /Timeout/.test(String(err)))) throw new Error(`the browser could not open it: ${String(err).split("\n")[0]}`);
    }
    await settle(page, left);
    // A challenge page that passes reloads by itself a few seconds on.
    if (last && last.status() >= 400) {
      await page.waitForEvent("framenavigated", { predicate: (frame) => frame === page.mainFrame(), timeout: Math.min(10_000, left() ?? 10_000) }).catch(() => {});
      await settle(page, left);
    }
    if (!last) throw new Error("the site sent no answer");
    const contentType = ((await last.headerValue("content-type")) ?? "").split(";")[0]!.trim().toLowerCase();
    // A page is read as it stands after its scripts ran; anything else as sent.
    const body = contentType === "text/html" || contentType === "application/xhtml+xml" ? await content(page, left) : await last.text();
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error("the page is too large");
    return { status: last.status(), url: page.url(), contentType, body, ...(publicOnly ? { how: "browser" as const } : {}) };
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    throw err;
  } finally {
    signal?.removeEventListener("abort", stop);
    await browser?.close().catch(() => {});
    await proxy?.close();
  }
}
