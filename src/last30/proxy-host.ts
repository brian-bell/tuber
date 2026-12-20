// The engine's one way out: started by tuber-last30-net.socket with its listening socket as descriptor 3. It tunnels
// to port 443 of the five hosts in ENGINE_HOSTS, only to public addresses, and leaves when nothing has used it for a while.
import { resolveAll } from "../briefings/probe.js";
import { startPublicProxy } from "../research/proxy.js";
import { ENGINE_HOSTS } from "./limits.js";

// Longer than one engine run, so a tunnel in use is never cut by the idle check.
const IDLE_MS = 150_000;
let last = Date.now();
const proxy = await startPublicProxy(resolveAll, undefined, { allow: new Set(ENGINE_HOSTS), listen: { fd: 3 }, onConnect: () => (last = Date.now()) });
setInterval(() => {
  if (Date.now() - last > IDLE_MS) void proxy.close().then(() => process.exit(0));
}, 5_000);
