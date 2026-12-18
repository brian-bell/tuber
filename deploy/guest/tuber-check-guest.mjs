// Runs inside the offline check's guest as root, started by tuber-guest.service
// at boot. The host (src/build/vm.ts) hands the files of one skill through the
// firmware configuration entry opt/tuber/edits, which the guest can only read.
// This puts them into the clean checkout the image holds, runs `npm test` there as
// an unprivileged account that has a per-user systemd (the skill sandbox tests
// need one), and prints one line, "TUBER-RESULT {json}", on the serial port: the
// commit the image was made from, the sha256 of the bytes it read and whether
// every test passed. The guest then powers off.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const UID = 1500;
const CHECKOUT = "/home/check/tuber";
const serial = (text) => writeFileSync("/dev/ttyS0", text);
const base = readFileSync("/etc/tuber-guest-base", "utf8").trim();
const started = Date.now();

function answer(passed, diagnostics, editsDigest) {
  serial(`\nTUBER-RESULT ${JSON.stringify({ passed, diagnostics: diagnostics.slice(0, 20_000), base, editsDigest })}\n`);
}

let raw;
try {
  try {
    execFileSync("modprobe", ["qemu_fw_cfg"]);
  } catch {
    // Built in, or already loaded: the entry below says which.
  }
  raw = readFileSync("/sys/firmware/qemu_fw_cfg/by_name/opt/tuber/edits/raw");
} catch (error) {
  answer(false, `the guest could not read the files it was given: ${error.message}`, "");
  process.exit(0);
}
const editsDigest = createHash("sha256").update(raw).digest("hex");

try {
  const edits = JSON.parse(raw.toString("utf8"));
  const folder = `${CHECKOUT}/src/skills/generated/${edits.slug}`;
  mkdirSync(folder);
  chownSync(folder, UID, UID);
  for (const file of edits.files) {
    writeFileSync(`${folder}/${file.path}`, file.content);
    chownSync(`${folder}/${file.path}`, UID, UID);
  }
  // The skill sandbox tests run generated code under the skill unit's directives,
  // through this account's own systemd; without it they would be skipped, and a
  // skipped sandbox is not a pass.
  spawnSync("systemctl", ["start", `user@${UID}.service`], { stdio: "ignore" });
  for (let i = 0; i < 30 && !existsSync(`/run/user/${UID}/bus`); i++) spawnSync("sleep", ["1"]);
  const env = `export PATH=/opt/node/bin:/usr/bin:/bin HOME=/home/check XDG_RUNTIME_DIR=/run/user/${UID} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${UID}/bus`;
  const run = spawnSync("setpriv", [`--reuid=${UID}`, `--regid=${UID}`, "--init-groups", "--reset-env", "bash", "-c", `${env}; cd ${CHECKOUT} && npm test 2>&1`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 9 * 60_000,
  });
  const output = run.stdout ?? "";
  const notes = output.split("\n").filter((line) => /^\s*(✖|not ok|(ℹ|#) (tests|pass|fail|skipped) )/.test(line)).join("\n");
  const sandboxSkipped = /# SKIP no per-user systemd here/.test(output);
  const passed = run.status === 0 && !sandboxSkipped;
  const why = sandboxSkipped ? "the skill sandbox tests were skipped: the guest has no usable per-user systemd\n" : "";
  answer(passed, `${why}secs=${Math.round((Date.now() - started) / 1000)} status=${run.status}\n${notes}\n----\n${output.slice(-6000)}`, editsDigest);
} catch (error) {
  answer(false, `the guest could not check the files: ${error.message}`, editsDigest);
}
