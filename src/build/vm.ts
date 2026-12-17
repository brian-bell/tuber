import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { EDITS } from "./edits.js";

// The host half of the offline check. A guest started from a prepared image
// holding a clean checkout of main and its dependencies takes the edits through
// a firmware configuration entry (read-only to the guest), puts the files in
// place, runs `npm test` and prints one line, "TUBER-RESULT {json}", on its
// serial port before it powers off. The image is prepared by the rollout, not
// here. The guest has no network device, no shared folder and no disk that
// outlives it: it runs as a throwaway overlay of the image.

const GUEST_ANSWER = z.strictObject({ passed: z.boolean(), diagnostics: z.string().max(100_000) });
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

export function parseSerial(serial: string): { passed: boolean; diagnostics: string } {
  const line = serial.split("\n").reverse().find((l) => l.startsWith("TUBER-RESULT "));
  if (line) {
    try {
      return GUEST_ANSWER.parse(JSON.parse(line.slice("TUBER-RESULT ".length)));
    } catch {
      // Falls through to the plain answer.
    }
  }
  return { passed: false, diagnostics: "the guest gave no result" };
}

export async function checkInVm(
  edits: unknown,
  options: { qemu: string; image: string; timeoutMs: number },
): Promise<{ passed: boolean; diagnostics: string }> {
  const parsed = EDITS.safeParse(edits);
  if (!parsed.success) return { passed: false, diagnostics: "the edits are not a skill's files" };
  const work = mkdtempSync(join(tmpdir(), "tuber-vm-"));
  try {
    const file = join(work, "edits.json");
    writeFileSync(file, JSON.stringify(parsed.data), { mode: 0o600 });
    return await new Promise((resolve) => {
      const child = spawn(options.qemu, qemuArgs(options.image, file), { env: {}, stdio: ["ignore", "pipe", "ignore"] });
      let serial = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        serial += chunk;
        if (serial.length > MAX_SERIAL_BYTES) child.kill("SIGKILL");
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve({ passed: false, diagnostics: "the guest could not be started" });
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolve(parseSerial(serial));
      });
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
