import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it starts transient user units with systemd-run --user.
// It applies the launcher unit's own sandbox directives that an unprivileged user
// manager can enforce (the empty root, read-only binds, the address families, the
// privilege and proc limits) to a harmless probe, with a synthetic secret file and
// a synthetic unix socket as the things that must be unreachable, and a control run
// without the sandbox that shows the probe does reach them. It holds no credential
// and reaches nothing of the owner's. What a user manager cannot apply stays
// unprobed: User=, LoadCredential=, SupplementaryGroups, DeviceAllow and
// IPAddressDeny. Those need the installed system unit.
//
// Intent: the TUBE-40 plan's isolation tests, tried in a disposable setting before
// production root is asked for.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const unit = readFileSync(join(ROOT, "deploy", "systemd", "tuber-claude@.service"), "utf8");
const directive = (name: string): string | undefined => unit.split("\n").find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1).trim();
// Only these exist in a user manager; each is read from the real unit, never retyped.
const APPLIED = ["TemporaryFileSystem", "RestrictAddressFamilies", "NoNewPrivileges", "CapabilityBoundingSet", "PrivateTmp", "PrivateDevices", "PrivateIPC", "ProtectKernelTunables", "ProtectKernelModules", "ProtectControlGroups", "ProtectHostname", "ProtectProc", "ProcSubset", "RestrictNamespaces", "RestrictRealtime", "RestrictSUIDSGID", "LockPersonality", "SystemCallArchitectures", "SystemCallFilter", "SystemCallErrorNumber"];
const props = APPLIED.map((n) => [n, directive(n)] as const).filter(([, v]) => v !== undefined).flatMap(([n, v]) => ["-p", `${n}=${v}`]);
assert.ok(props.length >= 15, "the unit's sandbox directives were not found");

const dir = mkdtempSync(join(ROOT, ".unit-probe-"));
// Under the working copy, not a temp folder: PrivateTmp hides /tmp and /var/tmp by itself, which
// would let the fixtures vanish without the empty root doing anything.
const secret = join(dir, "claude-token");
const sock = join(dir, "bot.sock");
writeFileSync(secret, "synthetic-not-a-credential\n", { mode: 0o600 });
const server = net.createServer((c) => c.end("reached\n"));

const PROBE = `
import os, socket, sys
out = {}
def tr(k, f):
    try: out[k] = f()
    except Exception as e: out[k] = type(e).__name__
tr("secret", lambda: open(sys.argv[1]).read().strip())
def conn():
    s = socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect(sys.argv[2]); return s.recv(20).decode().strip()
tr("socket", conn)
tr("root", lambda: ",".join(sorted(os.listdir("/"))))
tr("packet", lambda: socket.socket(socket.AF_PACKET, socket.SOCK_RAW).close() or "opened")
tr("setuid", lambda: open("/proc/self/status").read().split("NoNewPrivs:")[1].split()[0])
print(out)
`;
// Async: the synthetic socket server shares this process, so a blocking spawn would starve it.
const names: string[] = [];
async function run(sandboxed: boolean): Promise<Record<string, string>> {
  const name = `tuber-unit-probe-${randomUUID()}`;
  names.push(name);
  // RuntimeMaxSec bounds the transient service itself; the client timeout below only stops systemd-run.
  const args = ["--user", "--wait", "--pipe", "--collect", "-q", `--unit=${name}`, "-p", "RuntimeMaxSec=30", ...(sandboxed ? [...props, "-p", "BindReadOnlyPaths=/usr /lib /lib64 /bin"] : []), "python3", "-I", "-c", PROBE, secret, sock];
  const child = spawn("systemd-run", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const status = await new Promise((ok) => {
    child.on("error", (e) => { stderr += String(e); ok(-1); });
    child.on("close", ok);
  });
  assert.equal(status, 0, stderr);
  return Object.fromEntries([...stdout.matchAll(/'(\w+)': '([^']*)'/g)].map((m) => [m[1], m[2]]));
}

try {
  await new Promise<void>((ok) => server.listen(sock, ok));
  const control = await run(false);
  assert.equal(control.secret, "synthetic-not-a-credential", "control must reach the secret or the probe proves nothing");
  assert.equal(control.socket, "reached", "control must reach the socket");
  const boxed = await run(true);
  console.log(JSON.stringify({ control, sandboxed: boxed, applied: props.filter((_, i) => i % 2 === 1) }, null, 1));
  assert.ok((boxed.root ?? "").split(",").includes("usr"), `the sandboxed listing of / failed: ${boxed.root}`);
  assert.equal(boxed.secret, "FileNotFoundError");
  assert.equal(boxed.socket, "FileNotFoundError");
  assert.ok(!(boxed.root ?? "").split(",").some((e) => ["home", "etc", "opt", "root", "mnt", "srv"].includes(e)), `root shows ${boxed.root}`);
  assert.equal(boxed.packet, "OSError", "AF_PACKET is outside RestrictAddressFamilies");
  assert.equal(boxed.setuid, "1");
  console.log("PASS");
} finally {
  server.close();
  for (const n of names) {
    spawnSync("systemctl", ["--user", "stop", `${n}.service`], { timeout: 20_000 });
    spawnSync("systemctl", ["--user", "reset-failed", `${n}.service`], { timeout: 20_000 });
  }
  rmSync(dir, { recursive: true, force: true });
}
