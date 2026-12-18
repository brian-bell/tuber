import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PILOT_LIMITS } from "../src/build/pilot.js";

// Intent: a redacted result of the pilot that can be checked independently: each of its
// conditions fails when its own fact is wrong or missing, whatever verdict the file holds,
// and only named fields of the expected shape are kept.

const deploy = (name: string) => import(new URL(`../../deploy/${name}`, import.meta.url).href);
const { judge, LIMITS, STEP, BUILD } = await deploy("rollout-pilot.mjs");
const { judgeProof } = await deploy("rollout-denials.mjs");

// The file a whole pilot left on a hosted throwaway machine (npm run check:rollout): the real units,
// guest, bot and ledger, with a stand-in for Claude Code and for Telegram.
type Facts = Record<string, any>;
const recorded = (): Facts => JSON.parse(readFileSync(new URL("../../test/fixtures/rollout-pilot.json", import.meta.url), "utf8"));
const failing = (facts: Facts): string[] => judge(facts).filter((item: { ok: boolean }) => !item.ok).map((item: { what: string }) => item.what);

test("a pilot is held to the same limits by the bot and by the judge of its result", () => {
  assert.deepEqual(LIMITS, { ...PILOT_LIMITS });
});

const DAY = 24 * 60 * 60_000;
const last = (facts: Facts, kind: string): Facts => facts.build.steps.filter((step: Facts) => step.kind === kind).at(-1);
const broken: [condition: string, how: string, change: (facts: Facts) => void][] = [
  ["one commit throughout", "another release was left running", (f) => (f.after.release = "f".repeat(40))],
  ["one commit throughout", "the check's image is another commit's", (f) => (f.build.job.base = "f".repeat(40))],
  ["the installed units and the guest were proved", "the proof had failed", (f) => (f.proof.ok = false)],
  ["the installed units and the guest were proved", "the proof had expired", (f) => (f.proof.expiresAt = f.startedAt)],
  ["the installed units and the guest were proved", "a unit reached what it must not", (f) => (f.proof.denials[0].denied[0].inside = "reached")],
  ["paid use was confirmed off", "the confirmation lapsed meanwhile", (f) => (f.confirmation.expiresAt = f.endedAt)],
  ["paid use was confirmed off", "the confirmation is for more than 30 days", (f) => (f.confirmation.expiresAt += 1)],
  ["the launcher answered its request", "its answer was never seen", (f) => (f.request.outcome = "unknown")],
  ["the one /build ended in a checked patch", "the build was stopped", (f) => (f.build.job.state = "stopped")],
  ["the one /build ended in a checked patch", "the pilot was lost", (f) => (f.ended = "lost")],
  ["no more than six calls, all accounted for", "the socket took a call that no one recorded", (f) => (f.systemd.claude.accepted += 1)],
  [
    "no more than six calls, all accounted for",
    "seven calls, each recorded and answered",
    (f) => {
      const call = last(f, "call");
      while (f.build.steps.filter((step: Facts) => step.kind === "call").length < 6) f.build.steps.unshift(structuredClone(call));
      f.build.job.calls = 6;
      f.systemd.claude.accepted = 7;
    },
  ],
  ["no more than 15 minutes", "the build took 15 minutes after the request", (f) => (f.build.job.finishedAt = f.build.job.startedAt + 15 * 60_000)],
  ["every call was answered", "a call's end was never seen", (f) => (last(f, "call").outcome = "sent")],
  ["the offline check ran and passed the patch", "an earlier check was not made", (f) => (f.build.steps.find((step: Facts) => step.kind === "check").outcome = "unmade")],
  ["the offline check ran and passed the patch", "the last check refused it", (f) => (last(f, "check").outcome = "refused")],
  ["the offline check ran and passed the patch", "a check that systemd did not start", (f) => (f.systemd.check.accepted -= 1)],
  ["every reply came through the subscription, within its allowance and with no paid use", "paid use in a reply", (f) => (f.request.provider.limits[0].isUsingOverage = true)],
  ["every reply came through the subscription, within its allowance and with no paid use", "a reply at the plan's limit", (f) => (last(f, "call").provider.limits[0].status = "rejected")],
  ["every reply came through the subscription, within its allowance and with no paid use", "an API key signed a call in", (f) => (last(f, "call").provider.signIn = "(other)")],
  ["every reply came through the subscription, within its allowance and with no paid use", "a reply without the provider's fields", (f) => delete last(f, "call").provider],
  [
    "paid use was off by the reply itself, or within a day of the confirmation",
    "a reply that does not say, more than a day after the confirmation",
    (f) => {
      delete f.request.provider.limits[0].overageDisabledReason;
      f.confirmation.confirmedAt -= DAY;
      f.confirmation.expiresAt -= DAY;
    },
  ],
  ["nothing was published", "the publisher took a request", (f) => (f.systemd.publish.accepted = 1)],
  ["nothing was published", "the ledger holds a publication", (f) => (f.build.job.published = 1)],
  ["peak memory was measured", "the offline check's was not read", (f) => delete f.systemd.check.peakBytes],
  ["everything is off again", "the ticket is still there", (f) => (f.after.ticket = true)],
  ["everything is off again", "a socket is still on", (f) => (f.after.socketsOff = false)],
  ["everything is off again", "nobody looked afterwards", (f) => delete f.after.servicesRunning],
];

test("the recorded pilot passes every condition, judged from its facts", () => {
  assert.deepEqual(failing(recorded()), []);
});

for (const [condition, how, change] of broken) {
  test(`a pilot fails "${condition}", and only that, when ${how}`, () => {
    const facts = recorded();
    change(facts);
    assert.equal(facts.ok, true, "the verdict written in the file still says it passed");
    assert.deepEqual(failing(facts), [condition]);
  });
}

test("a pilot stopped by a paid-use answer to its first request fails for that and what never came, not for what was kept off", () => {
  const facts = recorded();
  Object.assign(facts, { ended: "the launcher request came to: overage", build: { steps: [] } });
  Object.assign(facts.request, { outcome: "overage", provider: { sent: true, signIn: "oauth", limits: [{ status: "allowed", isUsingOverage: false, overageStatus: "allowed" }], ms: 90 } });
  facts.systemd = { claude: { accepted: 1 }, check: {}, publish: { accepted: 0 } };
  const stopped = [
    "the launcher answered its request",
    "the one /build ended in a checked patch",
    "every call was answered",
    "the offline check ran and passed the patch",
    "every reply came through the subscription, within its allowance and with no paid use",
    "peak memory was measured",
  ];
  assert.deepEqual(failing(facts), stopped);
  delete facts.build;
  assert.ok(failing(facts).includes("nothing was published"), "a ledger nobody read shows nothing about publication");
});

test("a result with no facts in it fails every condition", () => {
  assert.equal(failing({ ok: true }).length, judge(recorded()).length);
});

// What each unit was tried on, from the same recorded proof.
const opened: [problem: RegExp, change: (proof: Facts) => void][] = [
  [/^tuber-claude was not tried$/, (p) => p.denials.shift()],
  [/^tuber-claude did not run as its own account$/, (p) => (p.denials[0].account = "another")],
  [/^tuber-claude held a privilege$/, (p) => (p.denials[0].unprivileged = false)],
  [/^tuber-build-check was not tried on an internet address$/, (p) => (p.denials[1].denied = p.denials[1].denied.filter((row: Facts) => row.what !== "tcp an internet address"))],
  [/^tuber-publish reached what it must not: read \/etc\/tuber\/tuber\.env$/, (p) => (p.denials[2].denied.find((row: Facts) => row.what === "read /etc/tuber/tuber.env").inside = "reached")],
  [/^read \/etc\/shadow was not there to be reached \(ENOENT\), so its refusal in tuber-claude shows nothing$/, (p) => (p.denials[0].denied.find((row: Facts) => row.what === "read /etc/shadow").outside = "ENOENT")],
  [/^tuber-build-check could not use what it needs: device \/dev\/kvm \(EACCES\)$/, (p) => (p.denials[1].allowed.find((row: Facts) => row.what === "device /dev/kvm").inside = "EACCES")],
  [/^the offline check of a wrong skill did not pass$/, (p) => (p.checks.find((check: Facts) => check.name === "offline check of a wrong skill").ok = false)],
  [/^the offline check of a skill did not pass$/, (p) => (p.checks = p.checks.filter((check: Facts) => check.name !== "offline check of a skill"))],
];

test("a proof falls on each unit left out, opened, or refused something that was not there, and on either skill's check", () => {
  assert.deepEqual(judgeProof(recorded().proof), []);
  for (const [problem, change] of opened) {
    const { proof } = recorded();
    change(proof);
    const found = judgeProof(proof);
    assert.equal(found.length, 1, `${problem}: ${found.join("; ")}`);
    assert.match(found[0], problem);
  }
});

test("only the named fields of a call and a build are kept, and only in their own shape", () => {
  const { request, build } = recorded();
  assert.deepEqual(STEP(request), request, "nothing of a real one is lost");
  assert.deepEqual(BUILD(build), build);

  const limit = request.provider.limits[0];
  const full = { ...request, prompt: "the prompt", output: { word: "the answer" }, provider: { ...request.provider, account: "someone@example.com", limits: [{ ...limit, resetsAt: 1, overageDisabledReason: "someone@example.com" }] } };
  const { overageDisabledReason, ...rest } = limit;
  assert.ok(overageDisabledReason);
  assert.deepEqual(STEP(full), { ...request, provider: { ...request.provider, limits: [rest] } });

  const secret = "fake-0123456789abcdef0123456789abcdef";
  const kept = BUILD({ ...build, ask: "number my shopping list", job: { ...build.job, ask: "number my shopping list", reason: `stopped by ${secret}` } });
  assert.deepEqual(kept, { ...build, job: { ...build.job, reason: "stopped by [removed]" } });
});
