// The destination policy for every address a source is read from: https on the standard port, no sign-in in it, and a host that is a public
// name or address. Setup checks it before each request and each redirect hop; recurring reads check the same (readers.ts).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class ProbeError extends Error {}

export const resolveAll = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((entry) => entry.address);

function v4(parts: number[]): boolean {
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

// Loopback, private, link-local, shared, multicast and reserved ranges.
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(ip) === 4) return v4(ip.split(".").map(Number));
  if (isIP(ip) !== 6) return true;
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip) ?? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return v4(mapped[1]!.split(".").map(Number));
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return v4([high >> 8, high & 255, low >> 8, low & 255]);
  }
  return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip);
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain)$|^[^.]+$/;

// Throws unless the address is an https one with no credentials whose host is a
// public name or address.
export async function assertPublic(raw: string, deps: { resolve: (host: string) => Promise<string[]> }): Promise<URL> {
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

