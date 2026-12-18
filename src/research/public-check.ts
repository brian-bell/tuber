// Run by deploy/setup.sh as tuber, without the agent's settings, once both browser services listen: shows on the
// installed units what a lookup's pages may reach. Each line says what it saw; any failed line exits 1.
//   1. a public https page opens through the public service;
//   2. an https address on this machine, by number and by name, is refused by the public service;
//   3. the repair and briefing service still cannot reach a local listener (its loopback deny is unchanged);
//   4. a connection that goes away leaves no service instance behind.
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

let hits = 0;
const local = createServer((_req, res) => {
  hits++;
  res.setHeader("content-type", "text/html").end("<p>a page served from this machine's own network</p>");
});
await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
const port = (local.address() as AddressInfo).port;

const open = await attempt(publicSocket, address);
say("status" in open && open.status < 400, `${address} opened through the public service (${"status" in open ? `HTTP ${open.status}` : open.error})`);

for (const target of [`https://127.0.0.1:${port}/`, `https://localhost:${port}/`, `http://127.0.0.1:${port}/`]) {
  const refused = await attempt(publicSocket, target);
  say("error" in refused, `${target} is refused by the public service (${"error" in refused ? refused.error : `HTTP ${refused.status}`})`);
}
say(hits === 0, `the local listener saw ${hits} requests from the public service`);

const before = hits;
const old = await attempt(legacy, `http://127.0.0.1:${port}/`);
say("error" in old && hits === before, `the repair service cannot reach the local listener (${"error" in old ? old.error : `HTTP ${old.status}`}; ${hits - before} requests)`);

const controller = new AbortController();
const leaving = browserFetch(publicSocket)(address, controller.signal).catch(() => {});
await new Promise((resolve) => setTimeout(resolve, 300));
controller.abort(new Error("gone"));
await leaving;
await new Promise((resolve) => setTimeout(resolve, 5_000));
const units = await promisify(execFile)("systemctl", ["list-units", "--no-legend", "--plain", "tuber-browser-public@*.service"]).then(
  (out) => out.stdout.trim(),
  () => "unreadable",
);
say(units === "", `no public service instance is left after a client goes away${units ? ` (${units.split("\n")[0]})` : ""}`);

local.close();
process.exitCode = failed ? 1 : 0;
