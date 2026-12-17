import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editsBytes, editsDigest, GUEST_ANSWER, type CheckReply } from "./check.js";
import { EDITS } from "./edits.js";

// The host half of the offline check, run by tuber-build-check@.service. A guest
// started from a prepared image holding a clean checkout of main and its
// dependencies takes the edits through a firmware configuration entry
// (read-only to the guest), puts the files in place, runs `npm test` and prints
// one line, "TUBER-RESULT {json}", on its serial port, naming the commit its
// image was made from and the sha256 of the bytes it read, before it powers off.
// The image is prepared by the rollout, not here. The guest has no network
// device, no shared folder and no disk that outlives it: it runs on a throwaway
// overlay of the image.

const MAX_SERIAL_BYTES = 1024 * 1024;

export function qemuArgs(image: string, editsFile: string): string[] {
  return [
    "-enable-kvm",
    "-machine", "q35",
    "-cpu", "host",
    "-m", "2048",
    "-smp", "2",
    // Nothing the guest was not given: no default devices and no network card.
    "-nodefaults",
    "-no-user-config",
    "-nic", "none",
    "-display", "none",
    "-monitor", "none",
    "-serial", "stdio",
    "-no-reboot",
    // Writes go to a temporary overlay, gone when the guest stops.
    "-snapshot",
    "-drive", `file=${image},if=virtio,format=qcow2`,
    "-fw_cfg", `name=opt/tuber/edits,file=${editsFile}`,
  ];
}

const unavailable = (message: string): CheckReply => ({ ok: false, message });

// A result is trusted only when it is the guest's last word: complete, of the
// exact shape, and for the bytes this host sent.
export function parseSerial(serial: string, expectedDigest: string): CheckReply {
  // Only a finished line counts: output cut off mid-line is not a result.
  const lines = serial.split("\n");
  lines.pop();
  const line = lines.reverse().find((l) => l.startsWith("TUBER-RESULT "));
  if (!line) return unavailable("the guest gave no result");
  let answer;
  try {
    answer = GUEST_ANSWER.parse(JSON.parse(line.slice("TUBER-RESULT ".length)));
  } catch {
    return unavailable("the guest's result was not in the expected form");
  }
  if (answer.editsDigest !== expectedDigest) return unavailable("the guest checked other files than it was given");
  return { ok: true, ...answer };
}

export async function checkInVm(
  edits: unknown,
  options: { qemu: string; image: string; timeoutMs: number; signal: AbortSignal },
): Promise<CheckReply> {
  const parsed = EDITS.safeParse(edits);
  if (!parsed.success) return unavailable("the edits are not a skill's files");
  const work = mkdtempSync(join(tmpdir(), "tuber-vm-"));
  try {
    const file = join(work, "edits.json");
    writeFileSync(file, editsBytes(parsed.data), { mode: 0o600 });
    // Resolves only when qemu has exited, so the input is never removed from
    // under a guest that is still running, and a job slot is not freed early.
    return await new Promise<CheckReply>((resolve) => {
      if (options.signal.aborted) return resolve(unavailable("cancelled"));
      const child = spawn(options.qemu, qemuArgs(options.image, file), { env: {}, stdio: ["ignore", "pipe", "ignore"] });
      const serial: Buffer[] = [];
      let bytes = 0;
      let cut: string | undefined;
      let exited = false;
      const end = (why: string) => {
        cut ??= why;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => end("the guest ran out of time"), options.timeoutMs);
      const abort = () => end("cancelled");
      options.signal.addEventListener("abort", abort, { once: true });
      const done = (reply: CheckReply) => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", abort);
        resolve(reply);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_SERIAL_BYTES) return end("the guest wrote too much");
        serial.push(chunk);
      });
      child.on("error", () => done(unavailable("the guest could not be started")));
      child.on("close", (code) => {
        if (cut) return done(unavailable(cut));
        if (code !== 0) return done(unavailable("the guest did not stop cleanly"));
        done(parseSerial(Buffer.concat(serial).toString("utf8"), editsDigest(parsed.data)));
      });
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
