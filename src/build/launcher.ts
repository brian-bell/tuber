// Run by systemd once per connection to tuber-claude.socket, with the socket as
// standard input and output, as the launcher's own account
// (deploy/systemd/tuber-claude@.service). Reads one request line, makes one
// Claude Code call, answers with one line. The connection staying open is what
// keeps the call going: when it closes, the call is ended.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD_LIMITS } from "./limits.js";
import { onHangup, readRequestLine } from "./stdio.js";
import { REQUEST, runClaude, type LauncherReply } from "./claude.js";

function answer(reply: LauncherReply): Promise<void> {
  return new Promise((resolve) => process.stdout.write(`${JSON.stringify(reply)}\n`, () => resolve()));
}

// The subscription token for unattended use, when the owner made one for this
// account. It is read from systemd's credentials folder, never from an
// environment variable, and goes to Claude Code alone.
function token(): string | undefined {
  const folder = process.env.CREDENTIALS_DIRECTORY;
  if (!folder) return undefined;
  try {
    return readFileSync(join(folder, "claude-token"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const bin = process.env.TUBER_CLAUDE_BIN;
  const home = process.env.TUBER_CLAUDE_HOME;
  const markFile = process.env.TUBER_CLAUDE_OVERAGE_MARK ?? "/etc/tuber-claude/no-overage";
  const credentials = token();
  // The unit's own settings, read before the environment is judged and not part
  // of what Claude Code is given.
  const environment = { ...process.env };
  delete environment.TUBER_CLAUDE_BIN;
  delete environment.TUBER_CLAUDE_HOME;
  delete environment.TUBER_CLAUDE_OVERAGE_MARK;
  delete environment.CREDENTIALS_DIRECTORY;
  let reply: LauncherReply;
  try {
    if (!bin || !home) throw new Error("not set up");
    const request = REQUEST.parse(JSON.parse(await readRequestLine(process.stdin, BUILD_LIMITS.promptBytes * 2)));
    const gone = new AbortController();
    // Anything arriving or ending on the connection after the request is the
    // caller leaving.
    onHangup(process.stdin, () => gone.abort());
    reply = await runClaude(request, { bin, home, markFile, token: credentials, environment, signal: gone.signal });
  } catch {
    reply = { ok: false, stop: "failed", message: "the launcher could not read a request" };
  }
  await answer(reply);
  process.exit(0);
}

void main();
