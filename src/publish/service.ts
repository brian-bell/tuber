// Run by systemd once per connection to tuber-publish.socket, as the
// publisher's own account (deploy/systemd/tuber-publish@.service): the only
// account that holds the GitHub App's key. Reads one request line, publishes at
// most one draft, answers with one line. GitHub's address is fixed here: the
// App's signed token is never sent anywhere else.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { socketChecker } from "../build/clients.js";
import { readRequestLine } from "../build/stdio.js";
import { installationApi } from "./github.js";
import { CHECK_WAIT_MS, REQUEST_LINE_MAX_BYTES } from "./limits.js";
import { Publisher, type PublishReply } from "./publisher.js";

const API = "https://api.github.com";

function credential(name: string): string {
  const folder = process.env.CREDENTIALS_DIRECTORY;
  if (!folder) throw new Error("no credentials");
  return readFileSync(join(folder, name), "utf8").trim();
}

function answer(reply: PublishReply): Promise<void> {
  return new Promise((resolve) => process.stdout.write(`${JSON.stringify(reply)}\n`, () => resolve()));
}

async function main(): Promise<void> {
  const repo = process.env.TUBER_PUBLISH_REPO ?? "brian-bell/tuber";
  const log = process.env.TUBER_PUBLISH_LOG;
  let reply: PublishReply;
  try {
    const request = JSON.parse(await readRequestLine(process.stdin, REQUEST_LINE_MAX_BYTES));
    const publisher = new Publisher({
      repo,
      permitKey: credential("permit-key"),
      api: (access) =>
        installationApi({ apiUrl: API, appId: process.env.TUBER_PUBLISH_APP_ID ?? "", installationId: process.env.TUBER_PUBLISH_INSTALLATION_ID ?? "", privateKey: credential("app-key"), repo }, Date.now(), fetch, access),
      check: socketChecker(process.env.TUBER_BUILD_CHECK_SOCKET ?? "/run/tuber-build-check.sock", CHECK_WAIT_MS),
      // One line for each publication, never a token or a patch.
      audit: (line) => {
        if (log) appendFileSync(log, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      },
    });
    reply = await publisher.publish(request);
  } catch {
    reply = { ok: false, kind: "refused", reason: "the publisher could not read a request or is not set up" };
  }
  await answer(reply);
  process.exit(0);
}

void main();
