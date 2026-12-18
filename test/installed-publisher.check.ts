import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it needs Docker and a privileged container, and builds an
// image from the network. Run it with `npm run check:publish-unit` after any change to
// deploy/systemd/tuber-publish*, to deploy/systemd/tuber-build-check*, or to the way the
// publisher reaches the offline check. It installs the real publisher unit and service,
// and the real check socket, unit and entry point (vm-check), into a disposable
// container with systemd as its init, and sends a publication through the real
// publisher socket as Tuber's account. It then shows that taking out the publisher
// unit's group, its bind of the check's socket, or the checker's qemu changes the answer.
//
// Two things stand in, both outside what is being proved: GitHub (the in-memory fake
// of the tests, loaded into the publisher's process, signing nothing real) and the
// guest below the checker (a stand-in for qemu, which a container without KVM cannot
// run; it reports the digest of the files it was given). The checker unit has only its
// KVM device lines changed and its qemu named, in a copy of the file rather than a drop-in: a drop-in that resets BindPaths= made systemd 255 in a container fail the exec.
//
// The running container has no network at all (an image pull or build is separate), so a missing fake cannot reach GitHub.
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
const CHECK_UNIT = "/etc/systemd/system/tuber-build-check@.service";
const PERMIT_KEY = "k".repeat(40);

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS, stdio: ["ignore", "pipe", "pipe"] });
const inBox = (...args: string[]): string => docker("exec", NAME, ...args);
const asUser = (user: string, ...args: string[]): string => docker("exec", "-u", user, NAME, ...args);
function put(path: string, text: string): void {
  execFileSync("docker", ["exec", "-i", NAME, "sh", "-c", `cat > ${path}`], { input: text, env: DOCKER_ENV, timeout: CALL_MS });
}

// The guest below the checker: finds the edits the way qemu would be given them, and answers as the guest does.
const QEMU = `#!${NODE}
import { readFileSync } from "node:fs";
import { editsDigest } from "/opt/tuber/live/current/dist/src/build/check.js";
import { FakeGitHub } from "/opt/tuber/live/current/dist/test/github.js";
const argument = process.argv.find((a) => a.startsWith("name=opt/tuber/edits,file="));
const edits = JSON.parse(readFileSync(argument.slice("name=opt/tuber/edits,file=".length), "utf8"));
console.log("TUBER-RESULT " + JSON.stringify({ passed: true, diagnostics: "", base: new FakeGitHub().base, editsDigest: editsDigest(edits) }));
`;

// Loaded into the publisher's process by NODE_OPTIONS: GitHub is the tests' fake, keyed with the App key the unit was given.
const GITHUB = `
process.env.TUBER_FAKE_GITHUB_KEY_FILE = process.env.CREDENTIALS_DIRECTORY + "/app-key";
const { FakeGitHub } = await import("/opt/tuber/live/current/dist/test/github.js");
globalThis.fetch = new FakeGitHub().fetch;
`;

// Tuber's side: the request its bot would send, over the real publisher socket.
const CLIENT = `
import { socketPublisher } from "/opt/tuber/live/current/dist/src/publish/client.js";
import { mintPermit } from "/opt/tuber/live/current/dist/src/publish/permit.js";
import { patchDigest } from "/opt/tuber/live/current/dist/src/build/edits.js";
import { FakeGitHub, REPO } from "/opt/tuber/live/current/dist/test/github.js";
import { goodEdits, goodPatch } from "/opt/tuber/live/current/dist/test/skill-fixture.js";
const patch = goodPatch();
const permit = mintPermit(${JSON.stringify(PERMIT_KEY)}, { job: "bj_0123456789ab", digest: patchDigest(patch), base: new FakeGitHub().base, slug: goodEdits().slug, repo: REPO, owner: 1 }, Date.now());
console.log(JSON.stringify(await socketPublisher("/run/tuber-publish.sock")({ patch, permit }, AbortSignal.timeout(120000))));
`;

interface Reply {
  ok: boolean;
  created?: boolean;
  url?: string;
  kind?: string;
  reason?: string;
}

function publish(): Reply {
  return JSON.parse(asUser("tuber", NODE, "/opt/tuber/client.mjs").trim().split("\n").at(-1)!) as Reply;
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
  docker("run", "-d", "--network", "none", "--name", NAME, "--label", LABEL, "--privileged", "--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", "--tmpfs", "/run", "--tmpfs", "/run/lock", IMAGE);
  // Docker leaves the container's mounts private, so systemd's per-unit credential directory, which it builds in a child namespace and moves into place, never reaches the unit.
  docker("exec", NAME, "mount", "--make-rshared", "/");
  for (let i = 0; i < 60; i++) {
    const state = spawnSync("docker", ["exec", NAME, "systemctl", "is-system-running"], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS }).stdout.trim();
    if (state === "running" || state === "degraded") return;
    execFileSync("sleep", ["1"]);
  }
  throw new Error("systemd did not come up in the container");
}

// The shipped checker unit with only its /dev/kvm bind and allowance taken out (the proof container has no KVM guarantee) and the stand-in qemu named; every other directive stays as shipped.
function putChecker(qemu: string): void {
  let text = readFileSync(join(ROOT, "deploy", "systemd", "tuber-build-check@.service"), "utf8");
  const substitute = (what: string, from: RegExp, to: string): void => {
    const next = text.replace(from, to);
    assert.notEqual(next, text, `the shipped checker unit has ${what}`);
    text = next;
  };
  substitute("a /dev/kvm bind", /^(BindPaths=.*?)\/dev\/kvm ?/m, "$1");
  substitute("a /dev/kvm device allowance", /^DeviceAllow=\/dev\/kvm rw\n/m, "");
  substitute("a [Service] section", /^\[Service\]$/m, `[Service]\nEnvironment=TUBER_BUILD_QEMU=${qemu}`);
  assert.match(text, /^BindPaths=\/dev\/null \/dev\/urandom$/m, "the other shipped binds are kept");
  put(CHECK_UNIT, text);
}

function install(): void {
  inBox("mkdir", "-p", "/opt/tuber/releases/check", "/opt/tuber/live", "/opt/tuber/node/bin", "/etc/tuber-publish", "/var/lib/tuber-publish");
  docker("cp", process.execPath, `${NAME}:${NODE}`);
  for (const entry of ["dist", "node_modules", "package.json"]) docker("cp", join(ROOT, entry), `${NAME}:/opt/tuber/releases/check/${entry}`);
  inBox("ln", "-sfn", "/opt/tuber/releases/check", "/opt/tuber/live/current");
  // The accounts setup.sh makes: the group that may use the check's socket, the checker's (which also needs a group named kvm) and the publisher's own.
  inBox("sh", "-c", "groupadd --system tuber && groupadd --system kvm && useradd --system -g tuber -s /usr/sbin/nologin tuber && useradd --system --no-create-home -s /usr/sbin/nologin tuber-check && useradd --system --no-create-home -s /usr/sbin/nologin tuber-publish");
  // The App key is a real RSA key made here; the fake GitHub is keyed with the very file the unit loads.
  const key = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  put("/etc/tuber-publish/app-key.pem", key);
  put("/etc/tuber-publish/permit-key", PERMIT_KEY);
  put("/etc/tuber-publish/settings", "TUBER_PUBLISH_APP_ID=12345\nTUBER_PUBLISH_INSTALLATION_ID=777\nTUBER_PUBLISH_REPO=brian-bell/tuber\n");
  inBox("sh", "-c", "chmod 600 /etc/tuber-publish/* && chown tuber-publish /var/lib/tuber-publish");
  put("/opt/tuber/fake-qemu.mjs", QEMU);
  inBox("chmod", "755", "/opt/tuber/fake-qemu.mjs");
  put("/opt/tuber/github.mjs", GITHUB);
  put("/opt/tuber/client.mjs", CLIENT);
  // The real units and sockets. The checker's unit differs only where it names a KVM device and group's use, and its qemu.
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-build-check.socket"), `${NAME}:/etc/systemd/system/tuber-build-check.socket`);
  putChecker("/opt/tuber/fake-qemu.mjs");
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-publish.socket"), `${NAME}:/etc/systemd/system/tuber-publish.socket`);
  docker("cp", join(ROOT, "deploy", "systemd", "tuber-publish@.service"), `${NAME}:${UNIT}`);
  inBox("mkdir", "-p", `${UNIT}.d`);
  put(`${UNIT}.d/box.conf`, "[Service]\nEnvironment=NODE_OPTIONS=--import=/opt/tuber/github.mjs\n");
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

    const done = publish();
    assert.deepEqual([done.ok, done.created, done.url], [true, true, "https://github.com/brian-bell/tuber/pull/1"], `a publication goes through the real publisher and checker units: ${JSON.stringify(done)}`);

    // Each part of the path is needed: without it the same request is refused, with the check named as the reason.
    const refused = (what: string): void => {
      const reply = publish();
      assert.equal(reply.ok, false, `${what}: the request is no longer published (${JSON.stringify(reply)})`);
      assert.match(String(reply.reason), /offline check/, `${what}: the refusal comes from the offline check`);
    };
    editUnit(["SupplementaryGroups="]);
    refused("without the tuber group, the check's socket is closed to the publisher");
    restoreUnit();
    editUnit(["BindPaths="]);
    refused("without the bind of the check's socket, the unit cannot see it");
    restoreUnit();
    putChecker("/opt/tuber/absent");
    inBox("systemctl", "daemon-reload");
    refused("with no guest to run, the checker cannot pass");
    putChecker("/opt/tuber/fake-qemu.mjs");
    inBox("systemctl", "daemon-reload");
    assert.equal(publish().ok, true, "the units as shipped publish again");
    console.log("installed publisher: the real unit reaches the check's socket, and its checks can fail");
  } catch (err) {
    // The container is removed next, so what its units logged is printed first.
    const log = spawnSync("docker", ["exec", NAME, "journalctl", "--no-pager", "-n", "120", "-u", "tuber-publish@*", "-u", "tuber-build-check@*", "-u", "tuber-publish.socket", "-u", "tuber-build-check.socket"], { encoding: "utf8", env: DOCKER_ENV, timeout: CALL_MS });
    console.error(`unit log:\n${log.stdout}${log.stderr}`);
    throw err;
  } finally {
    cleanup();
  }
}

main();
