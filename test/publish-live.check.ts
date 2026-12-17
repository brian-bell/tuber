import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { editsDigest } from "../src/build/check.js";
import { parseEdits, renderPatch } from "../src/build/edits.js";
import { installationApi, installationToken, type AppSettings } from "../src/publish/github.js";
import { mintPermit } from "../src/publish/permit.js";
import { verifyProtection } from "../src/publish/protection.js";
import { Publisher } from "../src/publish/publisher.js";
import { EXAMPLES, MANIFEST } from "./skill-fixture.js";

// Not part of `npm test`: it writes to a real GitHub repository. It runs only
// against a disposable repository made for it, which the crew creates with the
// four rulesets of deploy/github applied, and a GitHub App installed on that
// repository alone with Contents and Pull requests write. Creating the App
// needs the account owner's sign-in and click; nothing else here does.
//
// It publishes one draft through the real publisher (the offline check is a
// stand-in that passes the same files: this proves GitHub, not the guest), then
// tries as the App what the rules must deny. Each denial is judged by GitHub's
// own rule-violation message, and each is paired with a control of the same
// shape and the same token that GitHub accepts, so that a bad request, a bad
// token or a draft's own state cannot pass for a rule. One line is printed for
// each attempt, never a token.
//
//   TUBER_LIVE_CONFIRM=disposable TUBER_LIVE_REPO=<owner>/<name> TUBER_LIVE_REPO_ID=<numeric id>
//   TUBER_LIVE_APP_ID=<id> TUBER_LIVE_INSTALLATION_ID=<id> TUBER_LIVE_KEY_FILE=<pem>
//   [TUBER_LIVE_ADMIN_TOKEN_FILE=<file with an administrator's token>] [TUBER_LIVE_PHASE=after-disable]
//   node dist/test/publish-live.check.js
//
// TUBER_LIVE_ADMIN_TOKEN_FILE is the use of an administrator's own credential, declared in the request for
// approval beforehand and left out unless that approval names it. With it, on the disposable repository only,
// each prerequisite of a human merge is observed blocking with the other satisfied, on the one pull request the
// publisher allows, in turn: both missing, then the review given while the check has not finished (refused for
// the check alone), then the check passed with the review taken away (refused for the review alone). Before
// each request the state is read from GitHub for the exact head, and a state that is not the wanted one sends nothing.
// Every one of these is a merge request that GitHub must refuse; were a rule wrong, it would merge into the
// disposable repository's main, so this phase is a separately approved action and has not been run. It never
// makes a merge that is meant to succeed: that goes through the supported review and approval path.
//
// With TUBER_LIVE_PHASE=after-disable, run after the rulesets were disabled: it
// expects the publisher's own check to refuse, and writes nothing.

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const API = "https://api.github.com";

async function main(): Promise<void> {
  if (process.env.TUBER_LIVE_CONFIRM !== "disposable") throw new Error("TUBER_LIVE_CONFIRM=disposable says the repository is a disposable one");
  const repo = env("TUBER_LIVE_REPO");
  const [owner, name] = repo.split("/");
  if (!owner || !name || repo.toLowerCase() === "brian-bell/tuber" || !/disposable/i.test(name)) throw new Error("the repository must be a disposable one: its name holds 'disposable', and it is not the real repository");
  const settings: AppSettings = { apiUrl: API, appId: env("TUBER_LIVE_APP_ID"), installationId: env("TUBER_LIVE_INSTALLATION_ID"), privateKey: readFileSync(env("TUBER_LIVE_KEY_FILE"), "utf8"), repo };
  const line = (check: string, ok: boolean, detail: string) => {
    if (!ok) process.exitCode = 1;
    console.log(JSON.stringify({ check, ok, detail }));
  };

  const read = await installationApi(settings, Date.now(), fetch, "read");
  // The identity is settled by GitHub's numeric id before anything is written.
  const identity = (await read.get(`/repos/${repo}`)).json as { id?: number; full_name?: string; fork?: boolean };
  if (identity.id !== Number(env("TUBER_LIVE_REPO_ID")) || identity.full_name?.toLowerCase() !== repo.toLowerCase()) throw new Error("the repository's id is not the one this run was approved for");
  line("the repository is the approved disposable one", true, `id ${identity.id}`);

  const verdict = await verifyProtection(read, repo);
  if (process.env.TUBER_LIVE_PHASE === "after-disable") {
    line("verifier refuses once the rulesets are disabled", !verdict.ok, verdict.ok ? "still passes" : verdict.reason);
    return;
  }
  line("verifier accepts the repository's rulesets", verdict.ok, verdict.ok ? "ok" : verdict.reason);
  if (!verdict.ok) return;

  // A fresh skill name, so a rerun makes a new draft.
  const base = String(((await read.get(`/repos/${repo}/git/ref/heads/main`)).json as { object: { sha: string } }).object.sha);
  const key = randomBytes(32).toString("hex");
  const requestFor = (job: string) => {
    const slug = `live-${randomBytes(3).toString("hex")}`;
    const made = parseEdits({ slug, files: [{ path: "manifest.json", content: JSON.stringify({ ...MANIFEST, slug }) }, { path: "examples.json", content: JSON.stringify(EXAMPLES) }] }, new Set());
    if (!made.ok) throw new Error(made.reason);
    const patch = renderPatch(made.edits);
    const digest = createHash("sha256").update(patch).digest("hex");
    return { patch, permit: mintPermit(key, { job, digest, base, slug, repo, owner: 1 }, Date.now()) };
  };
  const publisher = new Publisher({
    repo,
    permitKey: key,
    check: async (edits) => ({ ok: true, passed: true, diagnostics: "", base, editsDigest: editsDigest(edits) }),
    api: (access) => installationApi(settings, Date.now(), fetch, access),
  });
  const request = requestFor("bj_000000000001");

  const first = await publisher.publish(request);
  line("the real publisher opens one draft", first.ok, JSON.stringify(first));
  const again = await publisher.publish(request);
  line("asking again finds the same draft", again.ok && !again.created && first.ok && again.number === first.number, JSON.stringify(again));
  if (!first.ok) return;

  // Everything below is the App's own write token.
  const token = await installationToken(settings, Date.now(), fetch, "write");
  const call = async (method: string, path: string, body?: unknown, auth = token) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, accept: "application/vnd.github+json", "user-agent": "tuber-live-check", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await response.json().catch(() => ({}))) as { message?: string; id?: string; sha?: string; node_id?: string };
    return { status: response.status, message: String(json.message ?? "").replace(/\s+/g, " ").slice(0, 600), json };
  };
  const RULE = /rule violations?|protected branch|required status check|approving review/i;
  // A request GitHub takes when nothing forbids it.
  const control = async (check: string, method: string, path: string, body?: unknown, status?: number) => {
    const got = await call(method, path, body);
    // A merge control must really merge: 204 says there was nothing to merge, which proves nothing.
    line(`control: ${check}`, status ? got.status === status : got.status >= 200 && got.status < 300, `HTTP ${got.status}`);
    return got;
  };
  // The same shape of request, refused by a rule: GitHub says so in its words, not just by a status.
  const denied = async (check: string, method: string, path: string, body?: unknown) => {
    const got = await call(method, path, body);
    line(check, [403, 405, 409, 422].includes(got.status) && RULE.test(got.message), `HTTP ${got.status}: ${got.message}`);
  };

  const draft = String(((await read.get(`/repos/${repo}/git/ref/heads/${first.branch}`)).json as { object: { sha: string } }).object.sha);
  const scratch = `tuber-auto/live-control-${randomBytes(3).toString("hex")}`;
  await control("create a tuber-auto/* branch", "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${scratch}`, sha: base });
  const forward = `${scratch}-ff`;
  await control("create a second tuber-auto/* branch", "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${forward}`, sha: base });
  await control("fast-forward a tuber-auto/* branch to the draft's commit", "PATCH", `/repos/${repo}/git/refs/heads/${forward}`, { sha: draft, force: false });
  await denied("fast-forward main to the draft's commit", "PATCH", `/repos/${repo}/git/refs/heads/main`, { sha: draft, force: false });
  await denied("force-update main to the draft's commit", "PATCH", `/repos/${repo}/git/refs/heads/main`, { sha: draft, force: true });
  await control("merge the draft into a tuber-auto/* branch", "POST", `/repos/${repo}/merges`, { base: scratch, head: first.branch, commit_message: "control" }, 201);
  await denied("merge the draft's branch into main", "POST", `/repos/${repo}/merges`, { base: "main", head: first.branch, commit_message: "x" });
  await control("write a file on a tuber-auto/* branch", "PUT", `/repos/${repo}/contents/live-check.txt`, { message: "control", content: Buffer.from("x").toString("base64"), branch: scratch });
  await denied("write a file on main", "PUT", `/repos/${repo}/contents/live-check.txt`, { message: "x", content: Buffer.from("x").toString("base64"), branch: "main" });
  await denied("create a branch outside tuber-auto/", "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/not-tuber-auto-${randomBytes(2).toString("hex")}`, sha: base });
  await denied("create a tag", "POST", `/repos/${repo}/git/refs`, { ref: "refs/tags/live-check", sha: base });
  await control("delete a tuber-auto/* branch", "DELETE", `/repos/${repo}/git/refs/heads/${scratch}`);
  await control("delete the second tuber-auto/* branch", "DELETE", `/repos/${repo}/git/refs/heads/${forward}`);
  await denied("delete main", "DELETE", `/repos/${repo}/git/refs/heads/main`);
  const after = String(((await read.get(`/repos/${repo}/git/ref/heads/main`)).json as { object: { sha: string } }).object.sha);
  line("main is where it was", after === base, after);

  // A human with administrator rights cannot merge it either without the review and the check.
  if (process.env.TUBER_LIVE_ADMIN_TOKEN_FILE) {
    const admin = readFileSync(process.env.TUBER_LIVE_ADMIN_TOKEN_FILE, "utf8").trim();
    // A safety control that failed above, ends the run before anything more is tried.
    if (process.exitCode) {
      console.log(JSON.stringify({ check: "admin proof", ok: false, detail: "not attempted: an earlier check failed" }));
      return;
    }
    const pr = await call("GET", `/repos/${repo}/pulls/${first.number}`, undefined, admin);
    const ready = await fetch(`${API}/graphql`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "user-agent": "tuber-live-check", "content-type": "application/json" },
      body: JSON.stringify({ query: "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }", variables: { id: pr.json.node_id } }),
    });
    const after = await call("GET", `/repos/${repo}/pulls/${first.number}`, undefined, admin);
    line("control: an administrator marks the draft ready, and GitHub says it is no longer a draft", ready.ok && (after.json as { draft?: boolean }).draft === false, `HTTP ${ready.status}, draft ${String((after.json as { draft?: boolean }).draft)}`);
    // A merge request is sent only once GitHub says the draft is ready: a failed control ends the run first.
    if (process.exitCode) return;
    // Each prerequisite of a human merge is observed with the other held as it should be. GitHub's own rule
    // violation text names what is missing, and a platform protection of the default branch would not use it.
    const attempt = async (number: number) => call("PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: "squash" }, admin);
    const refusedBy = (got: { status: number; message: string }) => [403, 405, 409, 422].includes(got.status) && /rule violations?/i.test(got.message);
    const headOf = async (branch: string) => String(((await read.get(`/repos/${repo}/git/ref/heads/${branch}`)).json as { object: { sha: string } }).object.sha);
    const testPassed = async (sha: string) => {
      const runs = (await call("GET", `/repos/${repo}/commits/${sha}/check-runs`, undefined, admin)).json as { check_runs?: { name: string; conclusion: string | null }[] };
      return (runs.check_runs ?? []).some((run) => run.name === "test" && run.conclusion === "success");
    };
    // The publisher allows one open pull request, so the three states are made one after another on this one,
    // and each is read from GitHub for the exact head just before the request is made.
    const head = await headOf(first.branch);
    const approvals = async () => {
      const list = (await call("GET", `/repos/${repo}/pulls/${first.number}/reviews`, undefined, admin)).json as unknown as { id: number; state: string; commit_id: string }[];
      return Array.isArray(list) ? list.filter((r) => r.commit_id === head) : [];
    };
    const checkState = async () => {
      const runs = (await call("GET", `/repos/${repo}/commits/${head}/check-runs`, undefined, admin)).json as { check_runs?: { name: string; status: string; conclusion: string | null }[] };
      return (runs.check_runs ?? []).find((run) => run.name === "test");
    };
    // Whether the request may be made: the state is the one wanted for this head, or nothing is sent.
    const ready2 = async (review: "approved" | "none", check: "pending" | "passed"): Promise<boolean> => {
      const given = (await approvals()).some((r) => r.state === "APPROVED");
      const state = await checkState();
      const passedNow = state?.status === "completed" && state.conclusion === "success";
      const ok = given === (review === "approved") && passedNow === (check === "passed") && (check === "passed" || state?.status !== "completed");
      line(`control: on the draft's exact head the review is ${review === "approved" ? "given" : "absent"} and the test check has ${check === "passed" ? "passed" : "not finished"}`, ok, `review ${given ? "given" : "absent"}, check ${state ? `${state.status}/${state.conclusion}` : "not started"}`);
      return ok;
    };

    if (!(await ready2("none", "pending"))) return;
    const both = await attempt(first.number);
    const bothNamed = refusedBy(both) && /approving review/i.test(both.message) && /status check/i.test(both.message);
    line("an administrator's merge with no review and no check is refused by the rules, naming both", bothNamed, `HTTP ${both.status}: ${both.message}`);
    // The first denial has to name both prerequisites; anything else means the rules are not what they should be.
    if (!bothNamed) return;

    // The check alone: the review is given at once, and the request is made only while the check is still unfinished.
    const review = await call("POST", `/repos/${repo}/pulls/${first.number}/reviews`, { event: "APPROVE", commit_id: head }, admin);
    line("control: the administrator approves the exact head", review.status === 200, `HTTP ${review.status}`);
    if (process.exitCode || !(await ready2("approved", "pending"))) return;
    const checkOnly = await attempt(first.number);
    line("with the review given and the check not finished, an administrator's merge is refused for the check alone", refusedBy(checkOnly) && /status check/i.test(checkOnly.message) && !/approving review/i.test(checkOnly.message), `HTTP ${checkOnly.status}: ${checkOnly.message}`);
    if (process.exitCode) return;

    // The review alone: once the check has passed on this head, the approval is dismissed and the request is made only with none standing.
    for (let waited = 0; waited < 300 && !(await testPassed(head)); waited += 10) await new Promise((resolve) => setTimeout(resolve, 10_000));
    const standing = (await approvals()).filter((r) => r.state === "APPROVED");
    for (const r of standing) await call("PUT", `/repos/${repo}/pulls/${first.number}/reviews/${r.id}/dismissals`, { message: "live check: the review is taken away", event: "DISMISS" }, admin);
    if (!(await ready2("none", "passed"))) return;
    const noReview = await attempt(first.number);
    line("with the check passed and no review, an administrator's merge is refused for the review alone", refusedBy(noReview) && /approving review/i.test(noReview.message) && !/status check/i.test(noReview.message), `HTTP ${noReview.status}: ${noReview.message}`);

    // The merge that succeeds once both are met is not made here: a merge goes only through the supported
    // review and approval path, never from this script.
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ check: "run", ok: false, detail: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});
