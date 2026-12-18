// Run by rollout.sh, as the bot's own account, to use a service the way the bot would
// and print what came of it on one line.
//   rollout-probe.mjs launcher <socket> <release folder>
//     asks the launcher for a call. With no confirmation on file it must answer
//     "overage" before it starts Claude Code, so nothing is sent or spent.
//   rollout-probe.mjs check good|wrong <socket> <commit> <release folder>
//     sends a copy of an installed skill to the offline check. "good" prints "ok ..."
//     only if the guest passed every test (the sandbox tests, which a guest without
//     a per-user systemd skips, included) on the image made from <commit>. "wrong" has
//     one line of one example changed, and prints "ok ..." only if the guest ran on that
//     image and refused it for that example: a check that passes everything proves nothing.
//   rollout-probe.mjs request <socket> <milliseconds> <release folder>
//     the pilot's own launcher request. This one is a real Claude call. It prints what
//     came of it and the provider's own fields, never the prompt or the answer.
//   rollout-probe.mjs ledger <state folder> <release folder>
//     whether a pilot may start: the build starts left in the rolling day, and whether a
//     service lost earlier may still be running.
//   rollout-probe.mjs watch <state folder> <pilot id>
//     prints the pilot's job and each of its calls and checks from the ledger, one JSON
//     line now and one whenever they change, until its input ends. The owner's words are not read.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [, , what, ...args] = process.argv;
const dist = (name, release) => import(join(release, "dist", "src", "build", name));

async function launcher(socket, release) {
  const { socketLauncher } = await dist("clients.js", release);
  return JSON.stringify(await socketLauncher(socket)({ prompt: "rollout proof: no call is expected", schema: {}, timeoutMs: 5000 }, AbortSignal.timeout(30_000)));
}

// The two tests in test/skills.test.ts that run every installed skill's examples: in the process, and
// through the real service. A wrong example fails both, and nothing else.
const EXAMPLES_TEST = "every installed skill loads and gives the output of each of its examples";
const SERVICE_TEST = "under the unit's directives the real service runs a transform skill and refuses what a transform cannot be trusted to give";

async function check(kind, socket, commit, release) {
  const { socketChecker } = await dist("clients.js", release);
  const { parseEdits } = await dist("edits.js", release);
  const { editsDigest } = await dist("check.js", release);
  const folder = join(release, "src", "skills", "generated", "numbered-links");
  const manifest = readFileSync(join(folder, "manifest.json"), "utf8").replaceAll("numbered-links", "proof-links").replace("Numbered links", "Proof links");
  const examples = JSON.parse(readFileSync(join(folder, "examples.json"), "utf8"));
  // Its manifest, files and shape stay right, so only running the skill can tell.
  if (kind === "wrong") examples.examples[0].output[0] = "1. https://example.com/not-in-the-text";
  const parsed = parseEdits({ slug: "proof-links", files: [{ path: "manifest.json", content: manifest }, { path: "examples.json", content: JSON.stringify(examples, null, 2) }] }, new Set());
  if (!parsed.ok) return `the proof skill was refused before the guest: ${parsed.reason}`;
  const started = Date.now();
  const reply = await socketChecker(socket, 12 * 60_000)(parsed.edits, AbortSignal.timeout(12 * 60_000));
  if (!reply.ok) return `no answer: ${reply.message}`;
  const seconds = Math.round((Date.now() - started) / 1000);
  const count = (name) => new RegExp(`(?:ℹ|#) ${name} (\\d+)`).exec(reply.diagnostics)?.[1] ?? "?";
  const ran = `${seconds}s, ${count("pass")} passed, ${count("fail")} failed, ${count("skipped")} skipped, image ${reply.base.slice(0, 12)}`;
  if (reply.base !== commit) return `the image was made from ${reply.base.slice(0, 12)}, not ${commit.slice(0, 12)}`;
  if (reply.editsDigest !== editsDigest(parsed.edits)) return "the guest checked other files than it was given";
  const said = reply.diagnostics.slice(0, 300).replace(/\s+/g, " ");
  if (kind === "good") return reply.passed ? `ok ${ran}` : `the skill did not pass: ${said}`;
  if (reply.passed) return `a skill with a wrong example passed: ${ran}`;
  // The guest lists the tests that failed first; Node 22 writes them as TAP, later versions as marks.
  const failed = new Set([...reply.diagnostics.split("\n----\n")[0].matchAll(/^\s*(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm)].map((match) => match[1]).filter((name) => name !== "failing tests:"));
  return failed.has(EXAMPLES_TEST) && [...failed].every((name) => [EXAMPLES_TEST, SERVICE_TEST].includes(name)) ? `ok refused for its wrong example: ${ran}` : `it was refused for another reason: ${said}`;
}

// Small enough to cost next to nothing, and its answer is one this process made up, so an
// answer that repeats it came from a model that read the prompt.
async function request(socket, timeoutMs, release) {
  const { socketLauncher } = await dist("clients.js", release);
  const word = randomBytes(6).toString("hex");
  const schema = { type: "object", additionalProperties: false, required: ["word"], properties: { word: { type: "string" } } };
  const at = Date.now();
  const reply = await socketLauncher(socket)({ prompt: `Answer with the word ${word} and nothing else.`, schema, timeoutMs: Number(timeoutMs) }, AbortSignal.timeout(Number(timeoutMs) + 30_000));
  const outcome = !reply.ok ? reply.stop : reply.output?.word === word ? "answer" : "wrong answer";
  return JSON.stringify({ at, ms: Date.now() - at, outcome, ...(reply.provider ? { provider: reply.provider } : {}) });
}

// Read only, and while the bot writes: the wait covers one of its transactions.
const open = async (stateDir) => {
  // Loaded only here: Node 22 warns on use, and the other commands' output is read with their errors.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(stateDir, "ledger.sqlite"), { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
};
const has = (db, table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

async function ledger(stateDir, release) {
  const { BUILD_LIMITS } = await dist("limits.js", release);
  const db = await open(stateDir);
  const setting = (name) => Number(db.prepare("SELECT value FROM settings WHERE name = ?").get(name)?.value ?? 0);
  const starts = has(db, "build_jobs") ? Number(db.prepare("SELECT COUNT(*) AS n FROM build_jobs WHERE started_at > ?").get(Date.now() - BUILD_LIMITS.dayMs).n) : 0;
  return JSON.stringify({ startsLeft: BUILD_LIMITS.startsPerDay - starts, held: Math.max(setting("build_hold_until"), setting("publish_hold_until")) > Date.now() });
}

function state(db, pilot) {
  if (!has(db, "build_pilots")) return { steps: [] };
  const job = db
    .prepare("SELECT j.id, j.state, j.reason, j.calls, j.base, j.digest, j.created_at AS createdAt, j.started_at AS startedAt, j.finished_at AS finishedAt FROM build_pilots p JOIN build_jobs j ON j.id = p.job_id WHERE p.pilot = ?")
    .get(pilot);
  const steps = db.prepare("SELECT kind, at, ms, outcome, provider FROM build_pilot_steps WHERE pilot = ? ORDER BY id").all(pilot);
  const published = job && Number(db.prepare("SELECT COUNT(*) AS n FROM build_publications WHERE job_id = ?").get(job.id).n);
  return { ...(job ? { job: { ...job, published } } : {}), steps: steps.map((step) => ({ ...step, provider: step.provider ? JSON.parse(step.provider) : undefined })) };
}

async function watch(stateDir, pilot) {
  const db = await open(stateDir);
  let last = "";
  const look = () => {
    const now = JSON.stringify(state(db, pilot));
    if (now !== last) console.log((last = now));
  };
  look();
  setInterval(look, 500);
  // The pilot holds the other end, so this ends with it even if it was killed; it inherits the rollout's locks.
  process.stdin.resume().on("end", () => process.exit(0));
}

const USAGE = "usage: rollout-probe.mjs launcher <socket> <release> | check good|wrong <socket> <commit> <release> | request <socket> <ms> <release> | ledger <state> <release> | watch <state> <pilot>";
if (what === "launcher") console.log(await launcher(...args));
else if (what === "check" && (args[0] === "good" || args[0] === "wrong")) console.log(await check(...args));
else if (what === "request") console.log(await request(...args));
else if (what === "ledger") console.log(await ledger(...args));
else if (what === "watch") await watch(args[0], args[1]);
else console.log(USAGE);
