// The program Tuber runs as its offline check (deploy/build-vm-check): the
// edits on standard input, one JSON line out.
import { checkInVm } from "./vm.js";

async function main(): Promise<void> {
  let text = "";
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    text += chunk.toString("utf8");
    if (text.length > 400_000) break;
  }
  let result: { passed: boolean; diagnostics: string };
  try {
    result = await checkInVm(JSON.parse(text), {
      qemu: process.env.TUBER_BUILD_QEMU ?? "/usr/bin/qemu-system-x86_64",
      image: process.env.TUBER_BUILD_IMAGE ?? "/var/lib/tuber-build-vm/base.qcow2",
      timeoutMs: 10 * 60_000,
    });
  } catch {
    result = { passed: false, diagnostics: "the check could not run" };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
}

void main();
