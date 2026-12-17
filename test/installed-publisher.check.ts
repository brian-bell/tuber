import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it needs Docker and a privileged container, and builds an
// image from the network. Run it with `npm run check:publish-unit` after any change to
// deploy/systemd/tuber-publish* or to the way the publisher reaches the offline check.
// It installs the real publisher unit and the real check socket into a disposable
// container with systemd as its init, runs the real client of the check's wire
// (`socketChecker`) as the publisher's own account inside the unit, and shows that
// taking out the unit's group or its bind of the check's socket changes the answer.
//
// The offline check itself is a stand-in service on the real socket (same account,
// group and mode): the container has no KVM, so the guest is not run here. What this
// proves is the path the publisher needs: account, group, mount and connection.
//
// The container is privileged with a writable cgroup mount, so it must never run on a
// daemon that holds anything else; it refuses to start under the same rules as
// `npm run check:skill-unit`: TUBER_UNIT_CHECK_DOCKER_HOST names the ssh:// Docker of a
// credential-free disposable Linux VM whose daemon.json carries the label
// tuber-unit-check=disposable-vm, and TUBER_UNIT_CHECK_DISPOSABLE=yes says so.
//
// Intent: the TUBE-40 plan's "an independent service reconstructs the patch against the
// recorded base", at the boundary where the publisher's unit meets the check's socket;
// the captain chose to prove that connection in a disposable installation before delivery.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const IMAGE = "tuber-skill-unit-check:1";
const RUN = randomUUID();
const NAME = `tuber-publish-unit-check-${RUN}`;
const LABEL = `tuber-publish-unit-check=${RUN}`;
const TARGET = process.env.TUBER_UNIT_CHECK_DOCKER_HOST ?? "";
const CALL_MS = 120_000;
const DOCKER_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: TARGET, DOCKER_CONTEXT: "", DOCKER_CONFIG: process.env.TUBER_UNIT_CHECK_DOCKER_CONFIG ?? "" };
const UNIT = "/etc/systemd/system/tuber-publish@.service";
const NODE = "/opt/tuber/node/bin/node";

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS, stdio: ["ignore", "pipe", "pipe"] });
const inBox = (...args: string[]): string => docker("exec", NAME, ...args);
const asUser = (user: string, ...args: string[]): string => docker("exec", "-u", user, NAME, ...args);
function put(path: string, text: string): void {
  execFileSync("docker", ["exec", "-i", NAME, "sh", "-c", `cat > ${path}`], { input: text, env: DOCKER_ENV, timeout: CALL_MS });
}

// The stand-in for the check's guest: it answers like the real service does, with the digest of the edits it was sent.
const CHECKER = `
import { editsDigest } from "/opt/tuber/live/current/dist/src/build/check.js";
let line = "";
process.stdin.on("data", (d) => { line += d; if (line.includes("\\n")) answer(); });
function answer() {
  const edits = JSON.parse(line);
  process.stdout.write(JSON.stringify({ ok: true, passed: true, diagnostics: "", base: "a".repeat(40), editsDigest: editsDigest(edits) }) + "\\n", () => process.exit(0));
}
`;

// What the publisher's own code does to reach the check, run as the unit's account and from its mounts.
const PROBE = `
import { socketChecker } from "/opt/tuber/live/current/dist/src/build/clients.js";
import { editsDigest } from "/opt/tuber/live/current/dist/src/build/check.js";
const edits = { slug: "unit-probe", files: [{ path: "manifest.json", content: "{}" }] };
const reply = await socketChecker("/run/tuber-build-check.sock", 20000)(edits, new AbortController().signal);
console.log(JSON.stringify({ uid: process.getuid(), reply, expected: editsDigest(edits) }));
`;

const PEEK = `
const s = require("node:net").connect("/run/tuber-publish.sock", () => s.end());
let out = ""; s.on("data", (d) => (out += d)); s.on("close", () => console.log(out));
`;

interface Seen {
  uid: number;
  reply: { ok: boolean; passed?: boolean; editsDigest?: string; message?: string };
  expected: string;
}

function probeUnit(): Seen {
  return JSON.parse(asUser("tuber", NODE, "-e", PEEK)) as Seen;
}

function start(): void {
  const have = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", env: DOCKER_ENV, timeout: CALL_MS }).status === 0;
  if (!have) {
    execFileSync("docker", ["build", "-t", IMAGE, "-"], {
      input: "FROM ubuntu:24.04\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd libstdc++6 >/dev/null\nCMD [\"/lib/systemd/systemd\"]\n",
      stdio: ["pipe", "inherit", "inherit"],
      env: DOCKER_ENV,
      timeout: 900_000,
    });
  }
  docker("run", "-d", "--name", NAME, "--label", LABEL, "--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "--tmpfs", "/run", "--tmpfs", "/run/lock", IMAGE);
  for (let i = 0; i < 60; i++) {
    const state = spawnSync("docker", ["exec", NAME, "systemctl", "is-system-running"], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS }).stdout.trim();
    if (state === "running" || state === "degraded") return;
    execFileSync("sleep", ["1"]);
  }
  throw new Error("systemd did not come up in the container");
}

function install(): void {
  inBox("mkdir", "-p", "/opt/tuber/releases/check", "/opt/tuber/live", "/opt/tuber/node/bin", "/etc/tuber-publish", "/var/lib/tuber-publish");
  docker("cp", process.execPath, `${NAME}:${NODE}`);
  for (const entry of ["dist", "node_modules", "package.json"]) docker("cp", join(ROOT, entry), `${NAME}:/opt/tuber/releases/check/${entry}`);
  inBox("ln", "-sfn", "/opt/tuber/releases/check", "/opt/tuber/live/current");
  // The accounts setup.sh makes: the group that may use the check's socket, the checker's and the publisher's own.
  inBox("sh", "-c", "groupadd --system tuber && useradd --system -g tuber -s /usr/sbin/nologin tuber && useradd --system --no-create-home -s /usr/sbin/nologin tuber-check && useradd --system --no-create-home -s /usr/sbin/nologin tuber-publish");
  inBox("sh", "-c", "touch /etc/tuber-publish/settings && echo key > /etc/tuber-publish/app-key.pem && echo key > /etc/tuber-publish/permit-key && chmod 600 /etc/tuber-publish/* && chown tuber-publish /var/lib/tuber-publish");
  put("/opt/tuber/checker.mjs", CHECKER);
  put("/opt/tuber/probe.mjs", PROBE);
  // The real socket of the check, with a service that answers without a guest.
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-build-check.socket"), `${NAME}:/etc/systemd/system/tuber-build-check.socket`);
  put("/etc/systemd/system/tuber-build-check@.service", `[Service]\nUser=tuber-check\nExecStart=${NODE} /opt/tuber/checker.mjs\nStandardInput=socket\nStandardOutput=socket\n`);
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-publish.socket"), `${NAME}:/etc/systemd/system/tuber-publish.socket`);
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-publish@.service"), `${NAME}:${UNIT}`);
  // The unit's own ExecStart is replaced by the probe, which answers over the publisher's socket.
  inBox("mkdir", "-p", `${UNIT}.d`);
  put(`${UNIT}.d/probe.conf`, `[Service]\nExecStart=\nExecStart=${NODE} /opt/tuber/probe.mjs\n`);
  inBox("systemctl", "daemon-reload");
  inBox("systemctl", "enable", "--now", "tuber-build-check.socket", "tuber-publish.socket");
}

// The unit as shipped, with the lines starting with any of these removed.
function editUnit(drop: string[]): void {
  const lines = readFileSync(join(ROOT, "deploy", "systemd", "tuber-publish@.service"), "utf8").split("\n");
  const kept = lines.filter((line) => !drop.some((prefix) => line.startsWith(prefix)));
  assert.notEqual(kept.length, lines.length, `the unit has no line starting ${drop.join(" or ")}`);
  put(UNIT, kept.join("\n"));
  inBox("systemctl", "daemon-reload");
}

function restoreUnit(): void {
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-publish@.service"), `${NAME}:${UNIT}`);
  inBox("systemctl", "daemon-reload");
}

let created = false;

function cleanup(): void {
  if (!created) return;
  created = false;
  const found = spawnSync("docker", ["ps", "-aq", "--filter", `label=${LABEL}`, "--filter", `name=^${NAME}$`], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS });
  if (found.status !== 0) {
    console.error(`could not look up container ${NAME}; the daemon could not be asked (${found.error?.message ?? found.stderr}); tear down the disposable check VM`);
    process.exitCode = 1;
    return;
  }
  const id = found.stdout.trim();
  if (!id) return;
  const removed = spawnSync("docker", ["rm", "-f", id], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS });
  if (removed.status !== 0) {
    console.error(`could not remove container ${NAME} (${removed.error?.message ?? removed.stderr}); tear down the disposable check VM`);
    process.exitCode = 1;
  }
}

function refuseUnlessDisposable(): void {
  const refuse = (why: string): never => {
    console.error(`${why}\nThis check starts a privileged container with a writable cgroup mount, so it runs only on a disposable Linux VM that holds no credentials. Set TUBER_UNIT_CHECK_DOCKER_HOST (ssh://) to that VM's Docker and TUBER_UNIT_CHECK_DISPOSABLE=yes.`);
    process.exit(2);
  };
  if (process.env.TUBER_UNIT_CHECK_DISPOSABLE !== "yes") refuse("TUBER_UNIT_CHECK_DISPOSABLE=yes is not set.");
  if (!/^ssh:\/\/\S+$/.test(TARGET)) refuse("TUBER_UNIT_CHECK_DOCKER_HOST must be an ssh:// address, which authenticates the daemon's host; the local Docker socket, contexts and plain tcp are not accepted.");
  if (!/^v22\./.test(process.version)) refuse(`Node 22 is required to stage the runtime; this is ${process.version}.`);
  const os = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS });
  if (os.status !== 0 || os.stdout.trim() !== "linux") refuse("The selected Docker daemon did not answer as a Linux daemon.");
  const labels = spawnSync("docker", ["info", "--format", "{{json .Labels}}"], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS });
  let held: unknown;
  try { held = JSON.parse(labels.stdout); } catch { held = undefined; }
  if (labels.status !== 0 || !Array.isArray(held) || !held.includes("tuber-unit-check=disposable-vm")) refuse('The daemon does not carry the label "tuber-unit-check=disposable-vm" in its daemon.json.');
}

function main(): void {
  refuseUnlessDisposable();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { cleanup(); process.exit(130); });
  try {
    created = true;
    start();
    install();

    const seen = probeUnit();
    const account = Number(inBox("id", "-u", "tuber-publish").trim());
    assert.ok(account > 0, "the publisher account is not root");
    assert.equal(seen.uid, account, "the probe ran as the publisher's own account");
    assert.equal(seen.reply.ok, true, `the publisher reaches the check's socket from its unit: ${JSON.stringify(seen.reply)}`);
    assert.equal(seen.reply.editsDigest, seen.expected, "the check answered for the files the publisher sent");

    // Each part of the path is needed: without it the same probe no longer reaches the check.
    editUnit(["SupplementaryGroups="]);
    assert.equal(probeUnit().reply.ok, false, "without the tuber group the socket is closed to the publisher, so the check can fail");
    restoreUnit();
    editUnit(["BindPaths="]);
    assert.equal(probeUnit().reply.ok, false, "without the bind of the check's socket the unit cannot see it, so the check can fail");
    restoreUnit();
    assert.equal(probeUnit().reply.ok, true, "the unit as shipped reaches the check again");
    console.log("installed publisher: the real unit reaches the check's socket, and its checks can fail");
  } finally {
    cleanup();
  }
}

main();
