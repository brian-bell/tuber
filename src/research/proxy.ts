// The network boundary of a public-only browser: every connection the browser makes, a page's own, a redirect's,
// a script's, a WebSocket's or a worker's, goes through this proxy and nowhere else. It refuses anything that is not
// a TLS connection to port 443 of a public host, and it connects to the very address it judged, so a name that
// answers differently a second time reaches nothing it was not judged for.
import { createServer } from "node:http";
import { connect, isIP, type AddressInfo, type Socket } from "node:net";
import { assertPublic, type ProbeDeps } from "../briefings/probe.js";

export interface PublicProxy {
  port: number;
  // Each refused request, for the service's log and for tests.
  refused: string[];
  close(): Promise<void>;
}

export type Dial = (address: string, port: number) => Socket;

export interface ProxyOptions {
  // When given, only these names are tunnelled to, still only to public addresses on port 443: the 30-day engine's
  // five hosts. The name is judged as written, never as the address it resolves to.
  allow?: ReadonlySet<string>;
  // Where to listen instead of an ephemeral loopback port: a socket path, or a descriptor systemd passed in.
  listen?: { path: string } | { fd: number };
  // Called at each CONNECT, so a host started by a socket can leave when nothing has used it for a while.
  onConnect?: () => void;
}

export async function startPublicProxy(resolve: ProbeDeps["resolve"], dial: Dial = (address, port) => connect({ host: address, port }), options: ProxyOptions = {}): Promise<PublicProxy> {
  const refused: string[] = [];
  const open = new Set<Socket>();
  let closing: Promise<void> | undefined;
  const server = createServer((req, res) => {
    // A plain http request is never public https.
    refused.push(`http ${req.url ?? ""}`);
    res.writeHead(403).end();
  });
  server.on("connect", async (req, client: Socket, head: Buffer) => {
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => {});
    // Read so that a client leaving is noticed while a name is looked up; it sends nothing more before the tunnel is open.
    let gone = false;
    client.on("end", () => (gone = true));
    client.on("close", () => (gone = true));
    client.resume();
    const refuse = () => {
      refused.push(`connect ${req.url ?? ""}`);
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    };
    options.onConnect?.();
    const target = /^(\[[^\]]+\]|[^:[\]]+):(\d+)$/.exec(req.url ?? "");
    if (!target || target[2] !== "443") return refuse();
    const host = target[1]!.replace(/^\[|\]$/g, "").toLowerCase();
    if (options.allow && !options.allow.has(host)) return refuse();
    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await resolve(host);
      await assertPublic(`https://${target[1]}`, { resolve: async () => addresses });
    } catch {
      return refuse();
    }
    // A client that gave up while its name was being looked up is not served.
    if (gone || client.destroyed) return;
    const upstream = dial(addresses[0]!, 443);
    open.add(upstream);
    upstream.on("close", () => {
      open.delete(upstream);
      client.destroy();
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    if (!options.listen) server.listen(0, "127.0.0.1", done);
    else server.listen(options.listen, done);
  });
  return {
    port: options.listen ? 0 : (server.address() as AddressInfo).port,
    refused,
    close: () => (closing ??= new Promise<void>((done) => {
      for (const socket of open) socket.destroy();
      server.close(() => done());
    })),
  };
}
