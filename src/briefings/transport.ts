// The one transport a model-named feed is fetched through, at setup and at every run: a request whose connection can only go to a public
// address. The address checked is the address connected to, because the name is resolved here, once, by the socket's own lookup, and every
// address it answers with must be public. Checking a name's addresses in one step and connecting in another would let a name answer
// differently between the two (DNS rebinding).
import { lookup as systemLookup, type LookupAddress } from "node:dns";
import { Agent, request } from "node:https";
import { isIP } from "node:net";
import { brotliDecompress, gunzip, inflate, type ZlibOptions } from "node:zlib";
import { isPrivateAddress } from "./public.js";

type Resolver = (host: string, options: { all: true }, done: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

// A socket `lookup` that refuses to connect when any address the name has is not public.
export function publicLookup(resolve: Resolver = systemLookup as Resolver) {
  return (host: string, options: { all?: boolean }, done: (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void): void => {
    resolve(host, { all: true }, (err, addresses) => {
      if (err) return done(err);
      if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) return done(Object.assign(new Error(`${host} reaches a private or loopback address`), { code: "EPRIVATE" }));
      if (options.all) return done(null, addresses);
      done(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

const MAX_BYTES = 4_000_000;
const NO_BODY = new Set([101, 204, 205, 304]);

// The decoded body is held to the same limit as the network bytes, and decoded off the main thread, so a small compressed answer cannot grow into
// memory or hold up the bot.
function decoded(body: Buffer, encoding: string | undefined): Promise<Buffer> {
  const options: ZlibOptions = { maxOutputLength: MAX_BYTES };
  const run = (decode: (input: Buffer, options: ZlibOptions, done: (err: Error | null, out: Buffer) => void) => void) =>
    new Promise<Buffer>((resolve, reject) => decode(body, options, (err, out) => (err ? reject(new Error("the answer is too large or cannot be decoded")) : resolve(out))));
  switch ((encoding ?? "").toLowerCase()) {
    case "gzip":
      return run(gunzip);
    case "deflate":
      return run(inflate);
    case "br":
      return run(brotliDecompress);
    default:
      return Promise.resolve(body);
  }
}

// Its own agent, so the connection policy (a lookup that refuses non-public answers, no reuse of another request's socket) does not depend on the
// process-wide one.
const agent = new Agent({ keepAlive: false });

export interface TransportOptions {
  // How a name becomes the address connected to; production's refuses any non-public answer. Tests give their own to reach a disposable server.
  lookup?: ReturnType<typeof publicLookup>;
  // Extra trust for the connection, for a disposable server's own certificate.
  tls?: { ca?: string | Buffer };
}

// fetch for an https address, never following a redirect (a caller judges each hop) and never connecting anywhere but a public address.
export const createPublicFetch = (options: TransportOptions = {}): typeof fetch => (input, init) =>
  new Promise((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ?? undefined;
    if (url.protocol !== "https:") return reject(new Error("only https addresses are fetched"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isPrivateAddress(host)) return reject(new Error(`${host} is a private or loopback address`));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    const req = request(url, { agent, method: init?.method ?? "GET", headers, lookup: (options.lookup ?? publicLookup()) as never, ...(options.tls?.ca ? { ca: options.tls.ca } : {}), ...(signal ? { signal } : {}) }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) return req.destroy(new Error("the answer is too large"));
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", async () => {
        try {
          const status = res.statusCode ?? 0;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) responseHeaders.append(key, one);
          const body = NO_BODY.has(status) || (status >= 300 && status < 400) ? null : await decoded(Buffer.concat(chunks), res.headers["content-encoding"]);
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
          resolve(new Response(body ? new Uint8Array(body) : null, { status, headers: responseHeaders }));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.end();
  });

export const publicFetch: typeof fetch = createPublicFetch();
