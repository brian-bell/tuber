// The destination policy for every address a source is read from: https on the standard port, no sign-in in it, and a host that is a public
// name or address. Setup checks it before each request and each redirect hop; recurring reads check the same (readers.ts).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class ProbeError extends Error {}

export const resolveAll = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((entry) => entry.address);

function v4(parts: number[]): boolean {
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

// The eight 16-bit groups of an IPv6 address, or undefined when it is not one. A dotted IPv4 tail counts as its two groups.
function groupsOf(ip: string): number[] | undefined {
  const tail = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  let text = ip;
  if (tail) {
    const octets = tail.slice(2).map(Number);
    if (octets.some((octet) => octet > 255)) return undefined;
    text = `${tail[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const side = (part: string) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const head = side(halves[0]!);
  const rest = halves.length === 2 ? side(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return undefined;
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
}

// Whether an address is anything but a public unicast one. IPv4 refuses loopback, private, link-local, shared, documentation, multicast and
// reserved ranges. IPv6 accepts only global unicast (2000::/3) outside the protocol-assignment, documentation, 6to4 and 6bone blocks, and judges
// an IPv4-mapped address by its IPv4 part; everything else, deprecated site-local and unique-local included, is refused. Both the literal-address
// check and the socket's lookup (transport.ts) use it.
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(ip) === 4) return v4(ip.split(".").map(Number));
  if (isIP(ip) !== 6) return true;
  const groups = groupsOf(ip.replace(/%.*$/, ""));
  if (!groups) return true;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return v4([groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255]);
  const [first, second] = groups as [number, number];
  if ((first & 0xe000) !== 0x2000) return true;
  return (first === 0x2001 && second < 0x0200) || (first === 0x2001 && second === 0x0db8) || first === 0x2002 || first === 0x3ffe || (first === 0x3fff && second < 0x1000);
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain)$|^[^.]+$/;

// Throws unless the address is an https one with no credentials whose host is a
// public name or address.
export async function assertPublic(raw: string, deps: { resolve?: ((host: string) => Promise<string[]>) | undefined }): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProbeError("that is not a web address");
  }
  if (url.protocol !== "https:") throw new ProbeError("only https addresses are accepted");
  if (url.username || url.password) throw new ProbeError("an address with a sign-in in it is refused");
  if (url.port && url.port !== "443") throw new ProbeError("only the standard https port is accepted");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new ProbeError("that address is on a private or loopback network, so it is refused");
    return url;
  }
  if (LOCAL_NAME.test(host)) throw new ProbeError("that name is local, so it is refused");
  // Without a resolver only the name itself is judged; the transport's own lookup (transport.ts) still refuses a private answer when it connects.
  if (!deps.resolve) return url;
  let addresses: string[];
  try {
    addresses = await deps.resolve(host);
  } catch {
    throw new ProbeError(`${host} does not resolve`);
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new ProbeError("that name reaches a private or loopback address, so it is refused");
  }
  return url;
}


export const MAX_HOPS = 3;

// A GET that follows redirects itself, judging every hop (the first address included) with assertPublic before the request is made. `transport`
// is what connects: in production publicFetch, which refuses a private address when it connects. Throws ProbeError for a refused destination, a
// redirect to nowhere or too many hops; a failure of the request itself is left to the caller to name.
export async function followPublic(raw: string, deps: { fetch: typeof fetch; resolve?: ((host: string) => Promise<string[]>) | undefined; headers: Record<string, string>; timeoutMs: number }): Promise<Response> {
  let target = raw;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    // One deadline covers the name check and the request of this hop, as the request alone was timed before the check existed.
    const signal = AbortSignal.timeout(deps.timeoutMs);
    let url: URL;
    // AbortSignal.timeout's timer does not keep the process alive, and a name lookup that never answers holds no handle of its own, so
    // without this one the timer CLI could exit before the deadline fires; the request that follows is held open by its socket.
    const holdOpen = setInterval(() => {}, 1_000);
    try {
      url = await assertPublic(target, { resolve: deps.resolve ? (host) => until(signal, deps.resolve!(host)) : undefined });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      clearInterval(holdOpen);
    }
    const res = await deps.fetch(url.toString(), { headers: deps.headers, signal, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) throw new ProbeError("it redirected nowhere");
      target = new URL(next, url).toString();
      continue;
    }
    return res;
  }
  throw new ProbeError("it redirected too many times");
}

// A promise that gives up when the signal aborts, for a step with no signal of its own (a name lookup, a Google call): the step may finish
// in the background, but nothing waits for it.
export function until<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
