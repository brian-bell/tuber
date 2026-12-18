// Run by deploy/setup.sh as tuber, without the agent's settings, once both browser services listen: shows on the
// installed units what a lookup's pages may reach. Each line says what it saw and whether a control showed the check can
// tell the cases apart; any failed line exits 1.
//   1. a public https page opens through the public service and through the repair service (positive controls);
//   2. a local listener answers the check itself (positive control), then an https or http address on this machine, by number
//      and by name, gets no request from the public service, and the service's refusal is not a port or certificate error;
//   3. the repair service, which opened a public page, still cannot reach the local listener (loopback deny unchanged);
//   4. a client that goes away while its page is loading ends that specific service instance.
// A private redirect or subrequest needs a public origin this check does not control; the real-Chromium proxy test covers it.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { errorText } from "../log.js";
import { browserFetch } from "../repair/browser.js";

const [legacy, publicSocket, address] = process.argv.slice(2);
if (!legacy || !publicSocket || !address) {
  console.error("usage: public-check.js <legacy socket> <public socket> <public https address>");
  process.exit(2);
}

let failed = false;
const say = (ok: boolean, line: string) => {
  console.log(`public browser: ${ok ? "ok" : "FAILED"}: ${line}`);
  if (!ok) failed = true;
};
const attempt = async (socket: string, url: string): Promise<{ status: number } | { error: string }> => {
  try {
    return { status: (await browserFetch(socket)(url, AbortSignal.timeout(60_000))).status };
  } catch (err) {
    return { error: errorText(err) };
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const instances = () =>
  promisify(execFile)("systemctl", ["list-units", "--no-legend", "--plain", "--all", "tuber-browser-public@*.service"]).then(
    (out) => out.stdout.split("\n").map((line) => line.trim().split(/\s+/)[0]!).filter(Boolean),
    () => undefined,
  );

let hits = 0;
const local = createServer((_req, res) => {
  hits++;
  res.setHeader("content-type", "text/html").end("<p>a page served from this machine's own network</p>");
});
await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
const port = (local.address() as AddressInfo).port;

const direct = await fetch(`http://127.0.0.1:${port}/`).then((answer) => answer.status, () => 0);
say(direct === 200 && hits === 1, `control: the local listener answers a client on this machine (HTTP ${direct}, ${hits} request)`);

const open = await attempt(publicSocket, address);
say("status" in open && open.status < 400, `${address} opened through the public service (${"status" in open ? `HTTP ${open.status}` : open.error})`);
const openOld = await attempt(legacy, address);
say("status" in openOld && openOld.status < 400, `control: ${address} opened through the repair service (${"status" in openOld ? `HTTP ${openOld.status}` : openOld.error})`);

const before = hits;
for (const target of [`https://127.0.0.1/`, `https://localhost/`, `http://127.0.0.1:${port}/`, `http://localhost:${port}/`]) {
  const refused = await attempt(publicSocket, target);
  const text = "error" in refused ? refused.error : "";
  // The refusal is the service's: not a certificate error, which would mean the connection was made.
  say("error" in refused && !/certificate|ERR_CERT|SSL/i.test(text), `${target} is refused by the public service (${"error" in refused ? text : `HTTP ${refused.status}`})`);
}
say(hits === before, `the local listener saw ${hits - before} requests from the public service`);

const old = await attempt(legacy, `http://127.0.0.1:${port}/`);
say("error" in old && hits === before, `the repair service, which opened a public page, cannot reach the local listener (${"error" in old ? old.error : `HTTP ${old.status}`}; ${hits - before} requests)`);

// A page that never finishes loading keeps its instance busy: the one that appears for it must be gone after the client leaves.
const idle = (await instances()) ?? [];
const controller = new AbortController();
const leaving = browserFetch(publicSocket)(`${address}?hold=${Date.now()}`, controller.signal).catch(() => {});
let mine: string[] = [];
for (let waited = 0; waited < 5_000 && mine.length === 0; waited += 100) {
  await sleep(100);
  mine = ((await instances()) ?? []).filter((name) => !idle.includes(name));
}
controller.abort(new Error("gone"));
await leaving;
let left = mine;
for (let waited = 0; waited < 30_000 && left.length > 0; waited += 500) {
  await sleep(500);
  const now = (await instances()) ?? left;
  left = left.filter((name) => now.includes(name));
}
say(mine.length > 0 && left.length === 0, mine.length === 0 ? "no service instance was seen for the page in flight, so cleanup was not observed" : `the instance ${mine[0]} ended after its client went away${left.length > 0 ? ` (still there: ${left[0]})` : ""}`);

local.close();
process.exitCode = failed ? 1 : 0;
