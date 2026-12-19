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
// five rulesets of deploy/github applied, and a GitHub App installed on that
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
// the owner's side of the rules is observed (the publisher allows one pull request open at a time, so the
// cases run on three in turn). Before each request the pull request is read back as ready, and the review and
// check are read from GitHub for its exact head; a read that fails or a state that is not the wanted one sends
// nothing and ends the run.
//   1. The App itself cannot merge the ready draft (refused by the rules, naming the review or the check).
//   2. An administrator cannot update main directly: the bypass is through a pull request only.
//   3. A draft whose test check fails, with no review: an administrator's merge is refused for the check
//      alone, which no one bypasses, and does not name the review, which an administrator bypasses.
//   4. A draft whose test check passes, with no review: an administrator's merge succeeds and main moves
//      to it. This is the owner's ordinary merge of their own pull request, and the line says how GitHub
//      answered it, whether a plain merge request or one that skips rules, with nothing but the pull request's
//      own number and head in it. It is the one merge here that is meant to succeed, on the disposable
//      repository only.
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
  const requestFor = (job: string, failing = false) => {
    const slug = `live-${randomBytes(3).toString("hex")}`;
    const made = parseEdits({ slug, files: [{ path: "manifest.json", content: JSON.stringify({ ...MANIFEST, slug }) }, { path: "examples.json", content: JSON.stringify(failing ? { examples: [{ ...EXAMPLES.examples[0]!, output: ["this is not what the skill prints"] }] } : EXAMPLES) }] }, new Set());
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
  // GitHub answers a ref creation a ruleset blocks with only "Reference update failed"; the paired control (a tuber-auto/* ref of the
  // same shape and token) is what shows the ruleset, not a bad request, is the cause.
  const denied = async (check: string, method: string, path: string, body?: unknown, auth = token, bare = false) => {
    const got = await call(method, path, body, auth);
    line(check, [403, 405, 409, 422].includes(got.status) && (RULE.test(got.message) || (bare && /^Reference update failed$/.test(got.message))), `HTTP ${got.status}: ${got.message}`);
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
  await denied("create a branch outside tuber-auto/", "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/not-tuber-auto-${randomBytes(2).toString("hex")}`, sha: base }, token, true);
  await denied("create a tag", "POST", `/repos/${repo}/git/refs`, { ref: "refs/tags/live-check", sha: base }, token, true);
  await control("delete a tuber-auto/* branch", "DELETE", `/repos/${repo}/git/refs/heads/${scratch}`);
  await control("delete the second tuber-auto/* branch", "DELETE", `/repos/${repo}/git/refs/heads/${forward}`);
  // GitHub itself refuses to delete the default branch, so this one shows the platform, not the deletion rule.
  const gone = await call("DELETE", `/repos/${repo}/git/refs/heads/main`);
  line("delete main (refused by GitHub's own default-branch protection)", gone.status === 422 && /default branch/i.test(gone.message), `HTTP ${gone.status}: ${gone.message}`);
  const after = String(((await read.get(`/repos/${repo}/git/ref/heads/main`)).json as { object: { sha: string } }).object.sha);
  line("main is where it was", after === base, after);

  // The owner's side: the check binds an administrator, the review does not, and main moves only by a merged pull request.
  if (process.env.TUBER_LIVE_ADMIN_TOKEN_FILE) {
    const admin = readFileSync(process.env.TUBER_LIVE_ADMIN_TOKEN_FILE, "utf8").trim();
    // A safety control that failed above, ends the run before anything more is tried.
    if (process.exitCode) {
      console.log(JSON.stringify({ check: "admin proof", ok: false, detail: "not attempted: an earlier check failed" }));
      return;
    }
    // Each prerequisite of a human merge is observed with the other held as it should be. GitHub's own rule
    // violation text names what is missing, and a platform protection of the default branch would not use it.
    // A draft is refused for being a draft whatever else is missing, so a merge request is sent only for a pull request GitHub reads back as ready.
    const ready = async (number: number): Promise<boolean> => {
      const pr = await call("GET", `/repos/${repo}/pulls/${number}`, undefined, admin);
      const marked = await fetch(`${API}/graphql`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin}`, "user-agent": "tuber-live-check", "content-type": "application/json" },
        body: JSON.stringify({ query: "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }", variables: { id: pr.json.node_id } }),
      });
      const after = await call("GET", `/repos/${repo}/pulls/${number}`, undefined, admin);
      const done = marked.ok && (after.json as { draft?: boolean }).draft === false;
      line(`control: an administrator marks pull request ${number} ready, and GitHub reads it back as not a draft`, done, `HTTP ${marked.status}, draft ${String((after.json as { draft?: boolean }).draft)}`);
      return done;
    };
    // The request names the head that was inspected, so GitHub refuses it if the head has moved: a refusal is then about that head.
    const attempt = async (number: number, head: string) => call("PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: "squash", sha: head }, admin);
    const refusedBy = (got: { status: number; message: string }) => [403, 405, 409, 422].includes(got.status) && /rule violations?/i.test(got.message);
    // A read that does not answer 200 stops the run: a failed read is never taken as "no review" or "no check".
    const api = async (path: string): Promise<any> => {
      const got = await call("GET", path, undefined, admin);
      if (got.status !== 200) throw new Error(`GET ${path} answered HTTP ${got.status}`);
      return got.json;
    };
    const approved = async (number: number, head: string): Promise<boolean> => {
      const list = await api(`/repos/${repo}/pulls/${number}/reviews`);
      if (!Array.isArray(list)) throw new Error("the reviews were not a list");
      return list.some((r: { state: string; commit_id: string }) => r.state === "APPROVED" && r.commit_id === head);
    };
    // The conclusion of the test check on this exact head, once it has completed; waits for it, and stops the run if it does not.
    const concluded = async (head: string): Promise<string> => {
      for (let waited = 0; waited <= 600; waited += 10) {
        const runs = (await api(`/repos/${repo}/commits/${head}/check-runs`)) as { check_runs?: { name: string; status: string; conclusion: string | null }[] };
        const found = (runs.check_runs ?? []).find((run) => run.name === "test");
        if (found?.status === "completed" && found.conclusion) return found.conclusion;
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
      throw new Error("the test check did not complete within ten minutes");
    };
    // Nothing is sent unless the exact head is in the state wanted, read from GitHub just before.
    const inState = async (number: number, head: string, review: boolean, check: "success" | "failure"): Promise<boolean> => {
      // The check is waited for first, so that everything else is read as close to the request as can be.
      const got = await concluded(head);
      const pull = await api(`/repos/${repo}/pulls/${number}`);
      if (pull.draft !== false || pull.head?.sha !== head) throw new Error(`pull request ${number} is not ready at the head the review and check are read for`);
      const given = await approved(number, head);
      const ok = given === review && got === check;
      line(`control: the exact head has the review ${given ? "given" : "absent"} and the test check ${got}`, ok, `wanted review ${review ? "given" : "absent"}, check ${check}`);
      return ok;
    };
    const close = async (number: number) => {
      const got = await call("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" }, admin);
      line(`control: pull request ${number} is closed, so the publisher may open the next`, got.status === 200, `HTTP ${got.status}`);
    };

    const headOf = async (branch: string) => String(((await read.get(`/repos/${repo}/git/ref/heads/${branch}`)).json as { object: { sha: string } }).object.sha);
    const firstHead = await headOf(first.branch);
    // 1. The App is no administrator and no one's bypass: the ready draft cannot be merged by it.
    if (!(await ready(first.number)) || !(await inState(first.number, firstHead, false, "success"))) return;
    await denied("the App cannot merge the ready draft into main", "PUT", `/repos/${repo}/pulls/${first.number}/merge`, { merge_method: "squash", sha: firstHead });
    // 2. The administrator's bypass is through a pull request only: a direct update of main is still refused.
    const direct = await call("PATCH", `/repos/${repo}/git/refs/heads/main`, { sha: firstHead, force: false }, admin);
    line("an administrator cannot update main directly, only through a pull request", refusedBy(direct), `HTTP ${direct.status}: ${direct.message}`);
    await close(first.number);
    if (process.exitCode) return;

    // 3. A skill whose example is wrong on purpose: its test check settles on failure and stays there.
    const second = await publisher.publish(requestFor("bj_000000000002", true));
    line("the real publisher opens the second draft once the first is closed", second.ok, JSON.stringify(second));
    if (!second.ok) return;
    const secondHead = await headOf(second.branch);
    if (!(await ready(second.number)) || !(await inState(second.number, secondHead, false, "failure"))) return;
    const checkOnly = await attempt(second.number, secondHead);
    line("with the check failing and no review, an administrator's merge is refused for the check alone", refusedBy(checkOnly) && /status check/i.test(checkOnly.message) && !/approving review/i.test(checkOnly.message), `HTTP ${checkOnly.status}: ${checkOnly.message}`);
    await close(second.number);
    if (process.exitCode) return;

    // 4. A good skill, the check passed, no review: the owner's merge. Its answer is the finding.
    const third = await publisher.publish(requestFor("bj_000000000003"));
    line("the real publisher opens the third draft once the second is closed", third.ok, JSON.stringify(third));
    if (!third.ok) return;
    const thirdHead = await headOf(third.branch);
    if (!(await ready(third.number)) || !(await inState(third.number, thirdHead, false, "success"))) return;
    const merged = await attempt(third.number, thirdHead);
    line("with the check passed and no review, an administrator's merge of the pull request succeeds, as a plain merge request with no rule-skipping field", merged.status === 200, `HTTP ${merged.status}: ${merged.message}`);
    const now = String(((await read.get(`/repos/${repo}/git/ref/heads/main`)).json as { object: { sha: string } }).object.sha);
    line("main is now the merged pull request's squash commit, not where it was", merged.status === 200 && now !== base, now);
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ check: "run", ok: false, detail: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});
