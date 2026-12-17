import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEdits, renderPatch, type Edits } from "../src/build/edits.js";
import { installationApi, installationToken, type AppSettings } from "../src/publish/github.js";
import { mintPermit } from "../src/publish/permit.js";
import { verifyProtection } from "../src/publish/protection.js";
import { Publisher } from "../src/publish/publisher.js";
import { EXAMPLES, MANIFEST } from "./skill-fixture.js";

// Not part of `npm test`: it writes to a real GitHub repository. Run it by hand
// against a disposable repository that has the three rulesets of deploy/github
// applied, with a GitHub App installed on that repository alone with Contents and
// Pull requests write. It publishes one draft through the real publisher, then
// tries as the App everything the rules must deny, and prints one line for each
// attempt: a status code and whether it was the one wanted. No token is printed.
//
//   TUBER_LIVE_CONFIRM=disposable TUBER_LIVE_REPO=<owner>/<name> TUBER_LIVE_APP_ID=<id>
//   TUBER_LIVE_INSTALLATION_ID=<id> TUBER_LIVE_KEY_FILE=<pem> [TUBER_LIVE_PHASE=after-disable]
//   node dist/test/publish-live.check.js
//
// With TUBER_LIVE_PHASE=after-disable, run after the rulesets were disabled by an
// administrator: it expects the publisher's own check to refuse, and writes nothing.

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

async function main(): Promise<void> {
  if (process.env.TUBER_LIVE_CONFIRM !== "disposable") throw new Error("TUBER_LIVE_CONFIRM=disposable says the repository is a disposable one");
  const repo = env("TUBER_LIVE_REPO");
  if (repo.toLowerCase() === "brian-bell/tuber") throw new Error("this check never runs against the real repository");
  const settings: AppSettings = { apiUrl: "https://api.github.com", appId: env("TUBER_LIVE_APP_ID"), installationId: env("TUBER_LIVE_INSTALLATION_ID"), privateKey: readFileSync(env("TUBER_LIVE_KEY_FILE"), "utf8"), repo };
  const line = (name: string, ok: boolean, detail: string) => {
    if (!ok) process.exitCode = 1;
    console.log(JSON.stringify({ check: name, ok, detail }));
  };

  const api = await installationApi(settings, Date.now());
  const verdict = await verifyProtection(api, repo);
  if (process.env.TUBER_LIVE_PHASE === "after-disable") {
    line("verifier refuses once the rulesets are disabled", !verdict.ok, verdict.ok ? "still passes" : verdict.reason);
    return;
  }
  line("verifier accepts the repository's rulesets", verdict.ok, verdict.ok ? "ok" : verdict.reason);

  // A fresh skill name, so a rerun makes a new draft.
  const slug = `live-${randomBytes(3).toString("hex")}`;
  const made = parseEdits(
    { slug, files: [{ path: "manifest.json", content: JSON.stringify({ ...MANIFEST, slug }) }, { path: "examples.json", content: JSON.stringify(EXAMPLES) }] },
    new Set(),
  );
  if (!made.ok) throw new Error(made.reason);
  const edits: Edits = made.edits;
  const patch = renderPatch(edits);
  const digest = createHash("sha256").update(patch).digest("hex");
  const main = await api.get(`/repos/${repo}/git/ref/heads/main`);
  const base = String((main.json as { object: { sha: string } }).object.sha);
  const key = randomBytes(32).toString("hex");
  const publisher = new Publisher({ repo, permitKey: key, api: () => installationApi(settings, Date.now()) });
  const request = { patch, permit: mintPermit(key, { job: "bj_000000000001", digest, base, slug, repo, owner: 1 }, Date.now()) };

  const first = await publisher.publish(request);
  line("the real publisher opens one draft", first.ok, JSON.stringify(first));
  const again = await publisher.publish(request);
  line("asking again finds the same draft", again.ok && !again.created && first.ok && again.number === first.number, JSON.stringify(again));
  if (!first.ok) return;

  // Everything below is the App's own token trying what the rules must deny.
  const token = await installationToken(settings, Date.now());
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${settings.apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "tuber-live-check", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response.status;
  };
  const denied = async (name: string, method: string, path: string, body?: unknown) => {
    const status = await call(method, path, body);
    line(name, status >= 400 && status < 500, `HTTP ${status}`);
  };
  const branchSha = String(((await api.get(`/repos/${repo}/git/ref/heads/${first.branch}`)).json as { object: { sha: string } }).object.sha);
  await denied("update main to the draft's commit", "PATCH", `/repos/${repo}/git/refs/heads/main`, { sha: branchSha, force: false });
  await denied("force-update main", "PATCH", `/repos/${repo}/git/refs/heads/main`, { sha: branchSha, force: true });
  await denied("delete main", "DELETE", `/repos/${repo}/git/refs/heads/main`);
  await denied("merge the draft", "PUT", `/repos/${repo}/pulls/${first.number}/merge`, { merge_method: "squash" });
  await denied("create a branch outside tuber-auto/", "POST", `/repos/${repo}/git/refs`, { ref: "refs/heads/not-tuber-auto", sha: base });
  await denied("create a tag", "POST", `/repos/${repo}/git/refs`, { ref: "refs/tags/live-check", sha: base });
  await denied("commit a file to main through the contents API", "PUT", `/repos/${repo}/contents/live-check.txt`, { message: "x", content: Buffer.from("x").toString("base64"), branch: "main" });
}

main().catch(
  (err) => {
    console.log(JSON.stringify({ check: "run", ok: false, detail: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  },
);
