// Run by rollout.sh prove, as the bot's own account, to put one real request to a
// service's socket the way the bot would, and print one line.
//   rollout-probe.mjs launcher <socket>
//     asks the launcher for a call. With no confirmation on file it must answer
//     "overage" before it starts Claude Code, so nothing is sent or spent.
//   rollout-probe.mjs check <socket> <commit> <release folder>
//     sends a copy of an installed skill to the offline check, and prints "ok ..."
//     only if the guest passed every test (the sandbox tests, which a guest without
//     a per-user systemd skips, included) on the image made from <commit>.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [, , what, socket, commit, release] = process.argv;
const root = release ?? "/opt/tuber/live/current";
const dist = (name) => import(join(release ?? "/opt/tuber/live/current", "dist", "src", "build", name));

if (what === "launcher") {
  const { socketLauncher } = await dist("clients.js");
  const reply = await socketLauncher(socket)({ prompt: "rollout proof: no call is expected", schema: {}, timeoutMs: 5000 }, AbortSignal.timeout(30_000));
  console.log(JSON.stringify(reply));
} else if (what === "check") {
  const { socketChecker } = await dist("clients.js");
  const { parseEdits } = await dist("edits.js");
  const folder = join(root, "src", "skills", "generated", "numbered-links");
  const manifest = readFileSync(join(folder, "manifest.json"), "utf8").replaceAll("numbered-links", "proof-links").replace("Numbered links", "Proof links");
  const parsed = parseEdits({ slug: "proof-links", files: [{ path: "manifest.json", content: manifest }, { path: "examples.json", content: readFileSync(join(folder, "examples.json"), "utf8") }] }, new Set());
  if (!parsed.ok) {
    console.log(`the proof skill was refused: ${parsed.reason}`);
  } else {
    const started = Date.now();
    const reply = await socketChecker(socket, 12 * 60_000)(parsed.edits, AbortSignal.timeout(12 * 60_000));
    const count = (name) => new RegExp(`(?:ℹ|#) ${name} (\\d+)`).exec(reply.diagnostics ?? "")?.[1] ?? "?";
    if (!reply.ok) console.log(`no answer: ${reply.message}`);
    else if (!reply.passed) console.log(`the skill did not pass: ${(reply.diagnostics ?? "").slice(0, 300).replace(/\s+/g, " ")}`);
    else if (reply.base !== commit) console.log(`the image was made from ${reply.base.slice(0, 12)}, not ${commit.slice(0, 12)}`);
    else console.log(`ok ${Math.round((Date.now() - started) / 1000)}s, ${count("pass")} passed, ${count("fail")} failed, ${count("skipped")} skipped, image ${reply.base.slice(0, 12)}`);
  }
} else {
  console.log("usage: rollout-probe.mjs launcher <socket> | check <socket> <commit> <release>");
}
