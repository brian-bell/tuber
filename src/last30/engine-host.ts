// Run by systemd once per connection to tuber-last30.socket, as an account of its own with no network but a
// loopback port that leads to the allowlist proxy (deploy/systemd/tuber-last30@.service). One request in, one answer out.
import { runEngine, type HostReply } from "./engine-run.js";

const MAX_REQUEST_BYTES = 8 * 1024;

async function main(): Promise<void> {
  let reply: HostReply;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) throw new Error("the request is too large");
      chunks.push(chunk);
    }
    reply = await runEngine(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    reply = { ok: false, error: "the request could not be read" };
  }
  process.stdout.write(JSON.stringify(reply), () => process.exit(0));
}

void main();
