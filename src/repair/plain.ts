// A plain HTTPS GET through the public-only proxy, tried before Chromium. Most pages hold their text in the first answer, and
// reading one costs a request instead of a browser's start and its scripts. The request has no cookies and runs no script.
// Its only way out is the proxy, which judges the address of every hop, so a redirect to a private address is refused there.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { readHtml } from "../research/pages.js";
import type { Page } from "./browser.js";

export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// Chromium's major version is known only once it runs; a page that sniffs the version for a plain read sees this one.
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface PlainOptions {
  signal?: AbortSignal;
  // Ends the request when it passes; undefined waits only for the signal.
  limitMs: number;
  // Trusted certificate authority, for tests that serve a page of their own.
  ca?: string;
}

class Declined extends Error {}

// One request through a CONNECT tunnel the proxy opens only to a public host.
function tunnelled(proxyPort: number, url: URL, { signal, ca }: { signal: AbortSignal; ca?: string }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; location?: string }> {
  return new Promise((resolve, reject) => {
    const fail = (err: unknown) => reject(err instanceof Error ? err : new Error(String(err)));
    const connecting = httpRequest({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: `${url.hostname}:${url.port || 443}`, signal });
    connecting.on("error", fail);
    connecting.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return fail(new Declined("the proxy refused the address"));
      }
      const secure = tlsConnect({ socket, servername: url.hostname, ALPNProtocols: ["http/1.1"], ...(ca ? { ca } : {}) });
      const req = httpsRequest(
        {
          createConnection: () => secure,
          host: url.hostname,
          path: `${url.pathname}${url.search}`,
          method: "GET",
          signal,
          headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5", "accept-language": "en-US,en;q=0.9", "accept-encoding": "gzip, deflate, br", connection: "close" },
        },
        (answer) => {
          const encoding = String(answer.headers["content-encoding"] ?? "").toLowerCase();
          const inflater = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : undefined;
          const source = inflater ? answer.pipe(inflater) : answer;
          inflater?.on("error", fail);
          const chunks: Buffer[] = [];
          let size = 0;
          source.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              req.destroy();
              fail(new Declined("the page is too large"));
            } else chunks.push(chunk);
          });
          source.on("end", () => resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: Buffer.concat(chunks), location: String(answer.headers.location ?? "") || undefined }));
          source.on("error", fail);
        },
      );
      req.on("error", fail);
      req.end();
    });
    connecting.end();
  });
}

// What OpenClaw calls a shell: text a script was meant to replace. Under 2,000 characters with an empty app root,
// or text that only asks for scripts, or under 500 characters beside scripts.
export function isThin(html: string, text: string): boolean {
  const length = text.length;
  if (length < 2_000 && /<(?:div|main|section)[^>]+id=["'](?:root|__next|app)["'][^>]*>\s*<\/(?:div|main|section)>/i.test(html)) return true;
  if (/enable javascript|javascript is (?:required|disabled)|requires javascript|you need to enable javascript/i.test(text) && length < 2_000) return true;
  if (length < 500 && /<script[\s>]/i.test(html)) return true;
  return false;
}

// The page as the first answer holds it, or undefined when Chromium should read it: any failure, a status of 400 or more,
// a document that is not text, or a page whose text a script was meant to fill in.
export async function readPlain(address: string, proxyPort: number, { signal, limitMs, ca }: PlainOptions, now: number = Date.now()): Promise<Page | undefined> {
  const stop = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limitMs)]);
  try {
    let url = new URL(address);
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:" || url.username || url.password) return undefined;
      const answer = await tunnelled(proxyPort, url, { signal: stop, ...(ca ? { ca } : {}) });
      if (REDIRECTS.has(answer.status) && answer.location) {
        if (hop >= MAX_REDIRECTS) return undefined;
        url = new URL(answer.location, url);
        continue;
      }
      if (answer.status >= 400 || answer.status < 200) return undefined;
      const contentType = String(answer.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      const body = answer.body.toString("utf8");
      if (contentType === "text/html" || contentType === "application/xhtml+xml") {
        const read = readHtml(body, now, url.toString());
        if (read.passages.length === 0 || isThin(body, read.passages.join(" "))) return undefined;
      } else if (!/^(?:text\/plain|application\/(?:rss|atom|rdf)\+xml|application\/xml|text\/xml)$/.test(contentType) || body.trim().length === 0) return undefined;
      return { status: answer.status, url: url.toString(), contentType, body, how: "plain" };
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    return undefined;
  }
}
