import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it needs Docker and a privileged container, and builds an
// image from the network. Run it with `npm run check:skill-unit` after any change
// to the skill runner (src/skills/host.ts, src/skills/sandbox.ts) or to
// deploy/systemd/tuber-skill*. It installs the real socket and unit into a
// disposable container with systemd as its init, probes through the real
// socket-activated service with fixture files and sockets, runs real transforms,
// and then shows that taking a restriction out of the unit changes the answer.
//
// Intent: the TUBE-40 plan's "no network, no host mounts, no Tuber sockets" for an
// installed transform, at the boundary that enforces it; the captain's choice to keep
// this as a repeatable check for runner changes.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const IMAGE = "tuber-skill-unit-check:1";
const NAME = `tuber-skill-unit-check-${process.pid}`;
const UNIT = "/etc/systemd/system/tuber-skill@.service";

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const inBox = (...args: string[]): string => docker("exec", NAME, ...args);
const asUser = (user: string, ...args: string[]): string => docker("exec", "-u", user, NAME, ...args);
function put(path: string, text: string): void {
  execFileSync("docker", ["exec", "-i", NAME, "sh", "-c", `cat > ${path}`], { input: text });
}

const PROBE = `
const net = require("node:net"), fs = require("node:fs");
const out = { root: [] };
const read = (p) => { try { return fs.readFileSync(p, "utf8").trim(); } catch (e) { return e.code; } };
try { out.root = fs.readdirSync("/").sort(); } catch (e) { out.root = e.code; }
out.env = read("/etc/tuber/tuber.env"); out.state = read("/var/lib/tuber/state");
const tries = [
  ["unix", (n) => net.connect("/run/tuber-fixture.sock").on("connect", () => n("reached")).on("error", (e) => n(e.code))],
  ["abstract", (n) => net.connect("\\0tuber-fixture").on("connect", () => n("reached")).on("error", (e) => n(e.code))],
  ["tcp", (n) => net.connect(9000, "127.0.0.1").on("connect", () => n("reached")).on("error", (e) => n(e.code))],
  ["listen", (n) => { try { net.createServer().on("error", (e) => n(e.code)).listen("/tmp/probe-" + process.pid + ".sock", () => n("listening")); } catch (e) { n(e.code); } }],
];
(function next(i) {
  if (i === tries.length) { process.stdout.write(JSON.stringify(out), () => process.exit(0)); return; }
  let done = false;
  const t = setTimeout(() => { if (!done) { done = true; out[tries[i][0]] = "timeout"; next(i + 1); } }, 1500);
  tries[i][1]((r) => { if (!done) { done = true; clearTimeout(t); out[tries[i][0]] = r; next(i + 1); } });
})(0);
`;

const FIXTURES = `
const net = require("node:net"), fs = require("node:fs");
const serve = () => net.createServer((c) => c.end());
serve().listen("/run/tuber-fixture.sock", () => fs.chmodSync("/run/tuber-fixture.sock", 0o777));
serve().listen("\\0tuber-fixture");
serve().listen(9000, "127.0.0.1");
`;

// Connects like the bot does, but sends nothing: the probe replaces the host.
const PEEK = `
const s = require("node:net").connect("/run/tuber-skill.sock", () => s.end());
let out = ""; s.on("data", (d) => (out += d)); s.on("close", () => console.log(out));
`;

const CLIENT = `
import { socketTransform } from "/opt/tuber/live/current/dist/src/skills/sandbox.js";
const run = socketTransform("/run/tuber-skill.sock");
const show = async (code, input) => { try { return JSON.stringify(await run(code, input)); } catch (e) { return e.code + ": " + e.message; } };
console.log(await show("export function transform(h) { return h.map((x) => x + '!'); }", ["a.com", "b.org"]));
console.log(await show("export function transform(h) { while (true) {} }", []));
console.log(await show("export function transform(h) { throw null; }", []));
`;

interface Seen {
  root: string[] | string;
  env: string;
  state: string;
  unix: string;
  abstract: string;
  tcp: string;
  listen: string;
}

function probeUnit(): Seen {
  return JSON.parse(asUser("tuber", "/opt/tuber/node/bin/node", "-e", PEEK)) as Seen;
}

function start(): void {
  const have = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;
  if (!have) {
    const folder = mkdtempSync(join(tmpdir(), "tuber-unit-image-"));
    try {
      execFileSync("docker", ["build", "-t", IMAGE, "-"], {
        input: "FROM ubuntu:24.04\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd >/dev/null\nCMD [\"/lib/systemd/systemd\"]\n",
        stdio: ["pipe", "inherit", "inherit"],
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  docker("run", "-d", "--name", NAME, "--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "--tmpfs", "/run", "--tmpfs", "/run/lock", IMAGE);
  for (let i = 0; i < 60; i++) {
    const state = spawnSync("docker", ["exec", NAME, "systemctl", "is-system-running"], { encoding: "utf8" }).stdout.trim();
    if (state === "running" || state === "degraded") return;
    execFileSync("sleep", ["1"]);
  }
  throw new Error("systemd did not come up in the container");
}

function install(): void {
  const node = dirname(dirname(process.execPath));
  inBox("mkdir", "-p", "/opt/tuber/releases/check", "/opt/tuber/live", "/etc/tuber", "/var/lib/tuber");
  docker("cp", node, `${NAME}:/opt/tuber/node`);
  for (const entry of ["dist", "node_modules", "package.json"]) docker("cp", join(ROOT, entry), `${NAME}:/opt/tuber/releases/check/${entry}`);
  inBox("ln", "-sfn", "/opt/tuber/releases/check", "/opt/tuber/live/current");
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-skill.socket"), `${NAME}:/etc/systemd/system/tuber-skill.socket`);
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-skill@.service"), `${NAME}:${UNIT}`);
  // The accounts and fixtures setup.sh would make, with files readable by anyone so
  // that only the unit's own restrictions can hide them.
  inBox("sh", "-c", "groupadd --system tuber && useradd --system -g tuber -s /usr/sbin/nologin tuber && useradd --system --no-create-home -s /usr/sbin/nologin tuber-skill");
  inBox("sh", "-c", "echo token=secret > /etc/tuber/tuber.env && echo state > /var/lib/tuber/state && chmod 644 /etc/tuber/tuber.env /var/lib/tuber/state");
  put("/opt/tuber/fixtures.cjs", FIXTURES);
  put("/opt/tuber/probe.cjs", PROBE);
  put("/opt/tuber/client.mjs", CLIENT);
  inBox("systemctl", "daemon-reload");
  inBox("systemctl", "enable", "--now", "tuber-skill.socket");
  docker("exec", "-d", NAME, "/opt/tuber/node/bin/node", "/opt/tuber/fixtures.cjs");
  execFileSync("sleep", ["1"]);
}

// The unit with its ExecStart replaced by the probe, which answers over the socket.
function withProbe(): void {
  inBox("mkdir", "-p", `${UNIT}.d`);
  put(`${UNIT}.d/probe.conf`, "[Service]\nExecStart=\nExecStart=/opt/tuber/node/bin/node /opt/tuber/probe.cjs\n");
  inBox("systemctl", "daemon-reload");
}

function withoutProbe(): void {
  inBox("rm", "-f", `${UNIT}.d/probe.conf`);
  inBox("systemctl", "daemon-reload");
}

// The unit as shipped, with the lines starting with any of these removed.
function editUnit(drop: string[]): void {
  const lines = readFileSync(join(ROOT, "deploy", "systemd", "tuber-skill@.service"), "utf8").split("\n");
  const kept = lines.filter((line) => !drop.some((prefix) => line.startsWith(prefix)));
  assert.notEqual(kept.length, lines.length, `the unit has no line starting ${drop.join(" or ")}`);
  put(UNIT, kept.join("\n"));
  inBox("systemctl", "daemon-reload");
}

function restoreUnit(): void {
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-skill@.service"), `${NAME}:${UNIT}`);
  inBox("systemctl", "daemon-reload");
}

function main(): void {
  if (spawnSync("docker", ["version"], { stdio: "ignore" }).status !== 0) {
    console.error("This check needs Docker and permission to run a privileged container.");
    process.exit(2);
  }
  try {
    start();
    install();

    const control = JSON.parse(asUser("nobody", "/opt/tuber/node/bin/node", "/opt/tuber/probe.cjs")) as Seen;
    assert.deepEqual([control.unix, control.abstract, control.tcp, control.env, control.state], ["reached", "reached", "reached", "token=secret", "state"], "the probe reaches the fixtures when nothing restricts it");

    withProbe();
    const seen = probeUnit();
    assert.equal(seen.env, "ENOENT", "the agent's secrets file is hidden");
    assert.equal(seen.state, "ENOENT", "the agent's state is hidden");
    assert.equal(seen.unix, "EPERM", "a pathname socket cannot be connected");
    assert.equal(seen.abstract, "EPERM", "an abstract socket cannot be connected");
    assert.notEqual(seen.tcp, "reached", "loopback cannot be reached");
    assert.notEqual(seen.listen, "listening", "no new socket can be bound");
    for (const hidden of ["home", "root", "boot", "srv", "mnt", "media"]) assert.ok(!(seen.root as string[]).includes(hidden), `${hidden} is not in the unit's root`);

    editUnit(["TemporaryFileSystem=", "BindReadOnlyPaths="]);
    assert.equal(probeUnit().env, "token=secret", "without the empty root the secrets file is readable, so the check can fail");
    restoreUnit();
    editUnit(["SystemCallFilter=~", "PrivateNetwork=", "SystemCallErrorNumber="]);
    assert.equal(probeUnit().abstract, "reached", "without the connect filter and private network an abstract socket is reached, so the check can fail");
    restoreUnit();

    withoutProbe();
    const [harmless, loop, thrown] = asUser("tuber", "/opt/tuber/node/bin/node", "/opt/tuber/client.mjs").trim().split("\n");
    assert.equal(harmless, '["a.com!","b.org!"]');
    assert.match(loop!, /^timeout: /);
    assert.equal(thrown, "failed: the transform threw");
    console.log("installed skill runner: the real unit holds, and its checks can fail");
  } finally {
    spawnSync("docker", ["rm", "-f", NAME], { stdio: "ignore" });
  }
}

main();
