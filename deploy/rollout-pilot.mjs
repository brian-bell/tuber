// The one pilot of the build route, and its result. rollout.sh pilot runs the first
// three as root, around its own checks and its own switching off; anyone may run verify:
//   rollout-pilot.mjs begin <commit>
//     starts the result file, holding the proof and confirmation the pilot rests on.
//   rollout-pilot.mjs run
//     makes one launcher request and, only if it is answered, gives the running bot a
//     ticket for one /build and watches until that job ends or its time passes.
//   rollout-pilot.mjs finish
//     after everything was switched off: reads what the ledger kept and what is still on,
//     judges it all and completes the file.
//   rollout-pilot.mjs verify [<file>]
//     judges the file again from the facts in it, trusting neither its verdict nor
//     the script that wrote it, and changes nothing. Exits 0 only if everything holds.
//
// /var/lib/tuber-rollout/pilot.json is root's and readable by anyone. Every field is
// built by name below, so no prompt, answer, request of the owner's, token, digest of
// one or address can come into it with something else that was read.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeProof } from "./rollout-denials.mjs";

// What the pilot was approved with; src/build/pilot.ts holds the bot to the same numbers, and a test holds the two together.
export const LIMITS = { calls: 6, codingMs: 15 * 60_000, windowMs: 30 * 60_000 };
// A confirmation alone, with no reply showing that paid use is off, is trusted this long: see src/build/claude.ts.
const UNPROVEN_MS = 24 * 60 * 60_000;
const REQUEST_MS = 120_000;
const DAY_MS = 24 * 60 * 60_000;

const RESULTS = "/var/lib/tuber-rollout";
const FILE = join(RESULTS, "pilot.json");
const STATE = "/var/lib/tuber";
const ENV = "/etc/tuber/tuber.env";
const DROPIN = "/run/systemd/system/tuber.service.d/50-tuber-pilot.conf";
const READY = "/run/tuber/ready";
const LIVE = "/opt/tuber/live/current";
const SERVICES = { claude: "tuber-claude", check: "tuber-build-check", publish: "tuber-publish" };
const NODE = process.execPath;
const PROBE = join(dirname(fileURLToPath(import.meta.url)), "rollout-probe.mjs");

// ---------------------------------------------------------------- what is kept, field by field

const int = (value) => (Number.isSafeInteger(value) ? value : undefined);
const yes = (value) => (typeof value === "boolean" ? value : undefined);
const text = (pattern) => (value) => (typeof value === "string" && pattern.test(value) ? value : undefined);
const word = text(/^(?:[A-Za-z][A-Za-z0-9_ -]{0,63}|\(other\))$/);
const commitId = text(/^[0-9a-f]{40}$/);
// The service's own fixed sentences; a long run of characters, which no sentence of its has, is cut out.
const sentence = (value) => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, "?").replace(/[A-Za-z0-9_-]{32,}/g, "[removed]").slice(0, 200) : undefined);
const only = (shape) => (value) =>
  value && typeof value === "object" ? Object.fromEntries(Object.entries(shape).flatMap(([name, keep]) => (keep(value[name]) === undefined ? [] : [[name, keep(value[name])]]))) : undefined;
const list = (keep, most) => (value) => (Array.isArray(value) ? value.slice(0, most).map(keep) : undefined);

const PROVIDER = only({
  sent: yes,
  signIn: word,
  limits: list(only({ status: word, rateLimitType: word, isUsingOverage: yes, overageStatus: word, overageDisabledReason: word }), 8),
  ms: int,
});
export const STEP = only({ kind: word, at: int, ms: int, outcome: word, provider: PROVIDER });
export const BUILD = only({
  job: only({ id: text(/^bj_[0-9a-f]{12}$/), state: word, reason: sentence, calls: int, base: commitId, digest: text(/^[0-9a-f]{64}$/), createdAt: int, startedAt: int, finishedAt: int, published: int }),
  steps: list(STEP, 50),
});

// ---------------------------------------------------------------- the judgement

const seconds = (ms) => `${Math.round(ms / 100) / 10}s`;
const mib = (bytes) => `${Math.round(bytes / 2 ** 20)} MiB`;
const showsOff = (provider) => (provider?.limits ?? []).some((limit) => limit.overageStatus === "rejected" && typeof limit.overageDisabledReason === "string" && limit.overageDisabledReason !== "");

// Every condition of a pilot that passed, each from the facts alone. A fact that is missing fails its condition.
export function judge(facts) {
  const out = [];
  // `shown` is what the facts say, and reads right whether or not it is enough.
  const holds = (what, ok, shown) => out.push({ what, ok: ok === true, detail: shown });
  const { commit, startedAt, request, build, proof, confirmation, systemd, after } = facts;
  const job = build?.job;
  const steps = build?.steps ?? [];
  const calls = steps.filter((step) => step.kind === "call");
  const checks = steps.filter((step) => step.kind === "check");
  const short = (id) => (id ? String(id).slice(0, 12) : "none");

  // A build that ended without a patch has no image of its own to name.
  const commits = [proof?.commit, after?.release, ...(job?.state === "checked" ? [job.base] : [])];
  holds("one commit throughout", /^[0-9a-f]{40}$/.test(commit ?? "") && commits.every((other) => other === commit), `pilot ${short(commit)}, proof ${short(proof?.commit)}, the check's image ${short(job?.base)}, the release left running ${short(after?.release)}`);
  const proved = judgeProof(proof);
  const inTime = proof?.at <= startedAt && startedAt < proof?.expiresAt;
  holds("the installed units and the guest were proved", proof?.ok === true && inTime && proved.length === 0, proved.length > 0 ? proved.join("; ") : inTime ? "each unit was refused what it must not reach; the guest passed a right skill and refused a wrong one" : "the proof was not good when the pilot started");
  const confirmed = confirmation?.confirmedAt <= startedAt && (facts.endedAt ?? Infinity) < confirmation?.expiresAt && confirmation.expiresAt - confirmation.confirmedAt <= 30 * DAY_MS;
  holds("paid use was confirmed off", confirmed, confirmed ? "the confirmation held from start to end" : "no confirmation that held from start to end");
  holds("the launcher answered its request", request?.outcome === "answer", `${request?.outcome ?? "not made"}${request?.ms === undefined ? "" : ` in ${seconds(request.ms)}`}`);
  holds("the one /build ended in a checked patch", facts.ended === "finished" && job?.state === "checked" && /^[0-9a-f]{64}$/.test(job?.digest ?? ""), job ? `${job.state}: ${job.reason || "no reason kept"}` : "there was no build");

  const made = (request ? 1 : 0) + calls.length;
  const counted = build ? (job?.calls ?? 0) : undefined;
  holds("no more than six calls, all accounted for", made >= 1 && made <= LIMITS.calls && counted === calls.length && systemd?.claude?.accepted === made, `${made} made, ${systemd?.claude?.accepted ?? "an unknown number"} taken by the launcher's socket`);
  const building = job ? job.finishedAt - job.startedAt : build ? 0 : NaN;
  const coding = (request?.ms ?? NaN) + building;
  holds("no more than 15 minutes", coding <= LIMITS.codingMs, Number.isFinite(coding) ? `${seconds(coding)} of request, calls and checks` : "not all of it was timed");
  holds("every call was answered", calls.length > 0 && calls.every((step) => step.outcome === "answer"), calls.map((step) => `${step.outcome}${step.ms === undefined ? "" : ` in ${seconds(step.ms)}`}`).join(", ") || "the build made none");
  holds("the offline check ran and passed the patch", checks.at(-1)?.outcome === "passed" && checks.every((step) => ["passed", "refused"].includes(step.outcome)) && systemd?.check?.accepted === checks.length, checks.map((step) => `${step.outcome}${step.ms === undefined ? "" : ` in ${seconds(step.ms)}`}`).join(", ") || "there was none");

  const replies = [request, ...calls];
  const bad = replies.filter(({ provider } = {}) => provider?.sent !== true || !["oauth", "none"].includes(provider.signIn) || (provider.limits ?? []).some((limit) => limit.isUsingOverage === true || ["allowed", "allowed_warning"].includes(limit.overageStatus) || limit.status === "rejected"));
  holds("every reply came through the subscription, within its allowance and with no paid use", request !== undefined && bad.length === 0, `${replies.length - bad.length} of ${replies.length}`);
  const off = replies.filter((reply) => showsOff(reply?.provider)).length;
  const late = replies.filter((reply) => !showsOff(reply?.provider) && !(reply?.at + (reply?.ms ?? 0) < confirmation?.confirmedAt + UNPROVEN_MS));
  holds("paid use was off by the reply itself, or within a day of the confirmation", late.length === 0, `${off} of ${replies.length} replies said it is off (overageStatus rejected, with a reason)${off < replies.length ? "; for the others only the first 24 hours after the confirmation stand" : ""}`);
  holds("nothing was published", build !== undefined && (job === undefined || job.published === 0) && systemd?.publish?.accepted === 0 && after?.publishSettings === false, `${job?.published ?? 0} publications recorded, ${systemd?.publish?.accepted ?? "an unknown number of"} requests taken by the publisher`);
  const peak = (bytes) => (bytes > 0 ? mib(bytes) : "not measured");
  holds("peak memory was measured", systemd?.claude?.peakBytes > 0 && systemd?.check?.peakBytes > 0 && facts.host?.lowestAvailableBytes > 0, `launcher ${peak(systemd?.claude?.peakBytes)}, offline check ${peak(systemd?.check?.peakBytes)}, least memory left on the machine ${peak(facts.host?.lowestAvailableBytes)}`);
  const left = [
    ["a ticket", after?.ticket],
    ["a build setting", after?.buildSettings],
    ["a publication setting", after?.publishSettings],
    ["a socket", after && after.socketsOff !== true],
    ["a service", after && after.servicesRunning !== 0],
    ["a bot that is not running", after && after.bot !== "active"],
  ].flatMap(([name, there]) => (there === false ? [] : [name]));
  holds("everything is off again", after !== undefined && left.length === 0, after === undefined ? "nobody looked" : left.length > 0 ? `left: ${left.join(", ")}` : "no ticket, setting, socket or service left, and the bot is running");
  return out;
}

// ---------------------------------------------------------------- the file

const load = () => JSON.parse(readFileSync(FILE, "utf8"));
function save(facts) {
  writeFileSync(`${FILE}.tmp`, `${JSON.stringify(facts, null, 1)}\n`, { mode: 0o644 });
  chmodSync(`${FILE}.tmp`, 0o644);
  renameSync(`${FILE}.tmp`, FILE);
}

// ---------------------------------------------------------------- the machine

const systemctl = (...args) => execFileSync("systemctl", args, { encoding: "utf8" }).trim();
// An inactive or disabled unit is an answer too, and systemctl gives it with a failing status.
const state = (verb, unit) => {
  try {
    return systemctl(verb, unit);
  } catch (error) {
    return String(error.stdout ?? "").trim() || "unknown";
  }
};
const accepted = (service) => Number(systemctl("show", `${service}.socket`, "-p", "NAccepted", "--value"));
const slice = (service) => `/sys/fs/cgroup/system.slice/system-${service.replaceAll("-", "\\x2d")}.slice`;
const runs = (service) => {
  try {
    return readdirSync(slice(service)).filter((name) => name.startsWith(`${service}@`));
  } catch {
    return [];
  }
};

// A run of these services is gone with its memory counter the moment it ends, so the counter is read while it lives.
function sample(facts) {
  for (const [name, service] of Object.entries(SERVICES)) {
    for (const run of runs(service)) {
      try {
        facts.systemd[name].peakBytes = Math.max(facts.systemd[name].peakBytes ?? 0, Number(readFileSync(join(slice(service), run, "memory.peak"), "utf8")));
      } catch {
        // It ended between the listing and the read.
      }
    }
  }
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  const bytes = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(meminfo)[1]) * 1024;
  facts.host = { totalBytes: bytes("MemTotal"), lowestAvailableBytes: Math.min(facts.host?.lowestAvailableBytes ?? Infinity, bytes("MemAvailable")) };
}

// As the bot's own account, with nothing of root's in its environment.
function asBot(...args) {
  const id = (flag) => Number(execFileSync("id", [flag, "tuber"], { encoding: "utf8" }));
  const child = spawn(NODE, ["--disable-warning=ExperimentalWarning", PROBE, ...args], { uid: id("-u"), gid: id("-g"), env: { PATH: "/usr/bin:/bin" }, cwd: "/", stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  const ended = new Promise((resolve) => child.on("close", resolve));
  return { child, lines, ended };
}
async function askAsBot(...args) {
  const { lines, ended } = asBot(...args);
  let last = "";
  lines.on("line", (line) => (last = line));
  await ended;
  try {
    return JSON.parse(last);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- commands

function begin(commit) {
  const proof = JSON.parse(readFileSync(join(RESULTS, "proof.json"), "utf8"));
  const [, , confirmedAt, expiresAt] = readFileSync("/etc/tuber-claude/no-overage", "utf8").trim().split(" ").map(Number);
  if (existsSync(FILE)) {
    const { pilot } = load();
    renameSync(FILE, join(RESULTS, `pilot-${text(/^pl_[0-9a-f]{12}$/)(pilot) ?? "unnamed"}.json`));
  }
  save({ schema: 1, pilot: `pl_${randomBytes(6).toString("hex")}`, commit, limits: LIMITS, startedAt: Date.now(), proof, confirmation: { confirmedAt, expiresAt } });
}

class Ended extends Error {}

async function run() {
  const facts = load();
  facts.systemd = { claude: {}, check: {}, publish: {} };
  const before = Object.fromEntries(Object.entries(SERVICES).map(([name, service]) => [name, accepted(service)]));
  const count = () => {
    for (const [name, service] of Object.entries(SERVICES)) facts.systemd[name].accepted = accepted(service) - before[name];
  };
  const start = (name) => {
    systemctl("start", `${SERVICES[name]}.socket`);
    before[name] = accepted(SERVICES[name]);
  };
  const end = (why) => {
    count();
    facts.ended = why;
    facts.endedAt = Date.now();
    save(facts);
    process.exit(why === "finished" ? 0 : 1);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => end("interrupted"));
  sample(facts);
  const sampling = setInterval(() => sample(facts), 250);
  try {
    await launcherRequest(facts, start);
    await oneBuild(facts, start, count);
  } catch (error) {
    if (!(error instanceof Ended)) console.error(`rollout: ${error.message}`);
    end(error instanceof Ended ? error.message : "an error of the pilot's own");
  } finally {
    clearInterval(sampling);
  }
}

async function launcherRequest(facts, start) {
  console.log("\n== One request to Claude through the launcher");
  start("claude");
  // Written first: a pilot that is lost from here on shows a call that was sent and never accounted for.
  facts.request = { at: Date.now(), outcome: "sent" };
  save(facts);
  facts.request = STEP(await askAsBot("request", `/run/${SERVICES.claude}.sock`, String(REQUEST_MS), LIVE)) ?? { ...facts.request, outcome: "unknown" };
  save(facts);
  const { outcome, ms, provider } = facts.request;
  console.log(`${outcome}${ms === undefined ? "" : ` in ${seconds(ms)}`}; ${showsOff(provider) ? "the reply says paid use is off" : "the reply does not say that paid use is off"}`);
  if (outcome !== "answer") throw new Ended(`the launcher request came to: ${outcome}`);
}

async function oneBuild(facts, start, count) {
  console.log("\n== The bot, for one /build");
  const left = LIMITS.codingMs - facts.request.ms;
  start("check");
  const until = Date.now() + LIMITS.windowMs;
  mkdirSync(dirname(DROPIN), { recursive: true });
  writeFileSync(DROPIN, `[Service]\nEnvironment=TUBER_BUILD=pilot TUBER_BUILD_BASE=${facts.commit} TUBER_BUILD_PILOT=${facts.pilot}:${until}:${left}\n`, { mode: 0o644 });
  facts.armed = { at: Date.now(), until };
  save(facts);
  rmSync(READY, { force: true });
  systemctl("daemon-reload");
  systemctl("restart", "tuber.service");
  const ready = () => existsSync(READY) && readFileSync(READY, "utf8").trim() === facts.commit.slice(0, 12);
  for (let waited = 0; !ready(); waited += 1) {
    if (waited === 120) throw new Ended("the bot did not come back with the ticket");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log(`Ready. In your private chat with Tuber, type one /build within ${LIMITS.windowMs / 60_000} minutes, such as:`);
  console.log("  /build a skill that numbers the lines of my text");
  console.log("Nothing is published. Ctrl-C here ends the pilot and switches everything off.");

  const watching = asBot("watch", STATE, facts.pilot);
  let lost = false;
  void watching.ended.then(() => (lost = true));
  let told = "";
  watching.lines.on("line", (line) => {
    facts.build = BUILD(JSON.parse(line));
    save(facts);
    const { job, steps } = facts.build;
    const now = job ? `${job.state}, ${job.calls} call${job.calls === 1 ? "" : "s"}, ${steps.filter((step) => step.kind === "check").length} checked` : "";
    if (now && now !== told) console.log(`  ${(told = now)}`);
  });
  for (let tick = 0; ; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const job = facts.build?.job;
    if (job && !["queued", "running"].includes(job.state)) break;
    if (lost) throw new Ended("the bot's ledger could not be read");
    if (tick % 8 !== 0) continue;
    count();
    if (facts.systemd.claude.accepted > LIMITS.calls) throw new Ended("more calls were made than a pilot may make");
    if (!existsSync(DROPIN) || state("is-active", `${SERVICES.claude}.socket`) !== "active") throw new Ended("it was switched off from elsewhere");
    if (!job && Date.now() > until) throw new Ended("no /build came in time");
    // The bot ends the job itself at its own limit; this is for a bot that does not.
    if (Date.now() > (job?.startedAt ?? until) + LIMITS.codingMs + 120_000) throw new Ended("the build did not end in time");
  }
  // A service's last run may still be ending, and its counter is read while it does.
  for (let waited = 0; waited < 40 && Object.values(SERVICES).some((service) => runs(service).length > 0); waited += 1) await new Promise((resolve) => setTimeout(resolve, 250));
  throw new Ended("finished");
}

async function finish() {
  const facts = load();
  facts.ended ??= "lost";
  facts.endedAt ??= Date.now();
  const seen = await new Promise((resolve) => {
    const { child, lines, ended } = asBot("watch", STATE, facts.pilot);
    lines.once("line", (line) => {
      child.stdin.end();
      resolve(BUILD(JSON.parse(line)));
    });
    void ended.then(() => resolve(undefined));
  });
  if (seen) facts.build = seen;
  const settings = readFileSync(ENV, "utf8");
  facts.after = {
    at: Date.now(),
    ticket: existsSync(DROPIN) || /TUBER_BUILD/.test(systemctl("show", "tuber.service", "-p", "Environment", "--value")),
    buildSettings: /^TUBER_BUILD/m.test(settings),
    publishSettings: /^TUBER_PUBLISH=/m.test(settings),
    socketsOff: Object.values(SERVICES).every((service) => state("is-active", `${service}.socket`) !== "active" && state("is-enabled", `${service}.socket`) === "disabled"),
    servicesRunning: Object.values(SERVICES).reduce((sum, service) => sum + runs(service).length, 0),
    bot: word(state("is-active", "tuber.service")),
    release: commitId(basename(readlinkSync(LIVE))),
  };
  const verdict = judge(facts);
  facts.ok = verdict.every(({ ok }) => ok);
  facts.verdict = verdict;
  save(facts);
  show(facts, verdict);
  process.exitCode = facts.ok ? 0 : 1;
}

function show({ pilot, ended }, verdict) {
  console.log(`\n== ${sentence(pilot)}; it ended: ${sentence(ended) ?? "never"}`);
  for (const { what, ok, detail } of verdict) console.log(`  ${ok ? "ok  " : "fail"} ${what}: ${detail}`);
}

function verify(file = FILE) {
  const { uid, mode } = statSync(file);
  const facts = JSON.parse(readFileSync(file, "utf8"));
  const verdict = judge(facts);
  if (uid !== 0 || (mode & 0o022) !== 0) verdict.unshift({ what: "the file is root's alone to write", ok: false, detail: "another account could have changed it" });
  show(facts, verdict);
  const ok = verdict.every((item) => item.ok);
  console.log(ok ? "Every condition holds, judged again from the facts in the file." : "This pilot did not pass.");
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [, , command, argument] = process.argv;
  const commands = { begin, run, finish, verify };
  if (!Object.hasOwn(commands, command)) {
    console.error("usage: rollout-pilot.mjs verify [<file>]; rollout.sh pilot runs the rest");
    process.exitCode = 2;
  } else await commands[command](argument);
}
