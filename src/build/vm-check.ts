// Run by systemd once per connection to tuber-build-check.socket, as an account
// of its own with KVM and nothing of Tuber's (deploy/systemd/tuber-build-check@.service).
// Reads one request line of edits, starts the guest, answers with one line. The
// connection staying open keeps the check going: when it closes, the guest is
// ended and its input removed before this exits.
import { checkInVm } from "./vm.js";
import type { CheckReply } from "./check.js";
import { onHangup, readRequestLine } from "./stdio.js";

async function main(): Promise<void> {
  let reply: CheckReply;
  try {
    const edits: unknown = JSON.parse(await readRequestLine(process.stdin, 400_000));
    const gone = new AbortController();
    onHangup(process.stdin, () => gone.abort());
    reply = await checkInVm(edits, {
      qemu: process.env.TUBER_BUILD_QEMU ?? "/usr/bin/qemu-system-x86_64",
      image: process.env.TUBER_BUILD_IMAGE ?? "/var/lib/tuber-build-vm/base.qcow2",
      timeoutMs: 10 * 60_000,
      signal: gone.signal,
    });
  } catch {
    reply = { ok: false, message: "the check could not run" };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`, () => process.exit(0));
}

void main();
