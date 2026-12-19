// The rule the browser service applies to every request a public page makes, redirects
// included: https only, and only to a host that is a public name or address.
import { assertPublic, type ProbeDeps } from "../briefings/probe.js";

const LOCAL = new Set(["about:", "data:", "blob:"]);

export function publicRequestGuard(resolve: ProbeDeps["resolve"]): (url: string) => Promise<boolean> {
  const verdicts = new Map<string, Promise<boolean>>();
  return (raw) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return Promise.resolve(false);
    }
    if (LOCAL.has(url.protocol)) return Promise.resolve(true);
    // A verdict is for an origin: http and https on one host are judged apart.
    const key = `${url.protocol}//${url.host}`;
    const held = verdicts.get(key);
    if (held) return held;
    const verdict = assertPublic(url.toString(), { resolve }).then(
      () => true,
      () => false,
    );
    verdicts.set(key, verdict);
    return verdict;
  };
}
