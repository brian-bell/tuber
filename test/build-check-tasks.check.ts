import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not part of `npm test`: it boots the real offline-check guest under KVM in a
// transient `systemd-run --user` unit with the TasksMax that
// deploy/systemd/tuber-build-check@.service sets, against the prepared image
// (TUBER_BUILD_IMAGE, default the installed one; it is only read, the guest
// runs on a throwaway overlay). It needs no administrator and changes nothing
// installed. `npm run check:build-check-tasks`.
//
// Intent: the right-skill offline check failed on the installed machine with
// "the guest did not stop cleanly" after the kernel logged "cgroup: fork rejected
// by pids controller". qemu and the node process that starts it share the
// unit's task limit, and the guest's boot and `npm test` make qemu's I/O and
// vCPU threads come and go, so the limit must leave room above the peak seen in
// a quiet run, not sit just over it.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const unit = readFileSync(join(ROOT, "deploy", "systemd", "tuber-build-check@.service"), "utf8");
const tasksMax = Number(unit.match(/^TasksMax=(\d+)$/m)?.[1]);
assert.ok(tasksMax > 0, "the unit sets no TasksMax");
const image = process.env.TUBER_BUILD_IMAGE ?? "/var/lib/tuber-build-vm/base.qcow2";
assert.ok(existsSync(image), `no prepared image at ${image}`);

// Twice the peak of a quiet run: the room a loaded machine's bursts need.
const HEADROOM = 2;

const edits = JSON.stringify({ slug: "probe-skill", files: [{ path: "manifest.json", content: "{}" }, { path: "examples.json", content: "[]" }] });
// The cgroup's own counters are read after the reply and before the unit ends.
const wrapper = `
CG=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
node "${join(ROOT, "dist", "src", "build", "vm-check.js")}"
echo "PEAK $(cat $CG/pids.peak)"
echo "EVENTS $(grep '^max ' $CG/pids.events)"
`;
// A cold image makes the guest's boot read from disk, the busiest moment for qemu's threads.
spawnSync("dd", [`if=${image}`, "iflag=nocache", "count=0"], { stdio: "ignore" });
const child = spawn(
  "systemd-run",
  ["--user", "--pipe", "--wait", "--collect", "-p", `TasksMax=${tasksMax}`, "-E", `TUBER_BUILD_IMAGE=${image}`, "-E", `PATH=${dirname(process.execPath)}:/usr/bin:/bin`, "sh", "-c", wrapper],
  { stdio: ["pipe", "pipe", "inherit"] },
);
let out = "";
child.stdout.on("data", (c: Buffer) => (out += c.toString()));
// The check service ends the guest when the connection closes, so stdin stays open until it answers.
child.stdin.write(`${edits}\n`);
const code: number = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
assert.equal(code, 0, `the unit failed:\n${out}`);
const reply = JSON.parse(out.split("\n")[0] ?? "{}") as { ok: boolean; message?: string };
const peak = Number(out.match(/^PEAK (\d+)$/m)?.[1]);
console.log(`TasksMax=${tasksMax} peak=${peak} ${out.match(/^EVENTS.*$/m)?.[0]}`);
assert.equal(reply.ok, true, `the guest check did not answer: ${reply.message}`);
assert.match(out, /^EVENTS max 0$/m, "the pids controller rejected a fork");
assert.ok(peak * HEADROOM <= tasksMax, `peak ${peak} tasks leaves less than ${HEADROOM}x room under TasksMax=${tasksMax}`);
console.log("ok");
