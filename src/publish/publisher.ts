import { z } from "zod";
import { expectedPaths, readPatch } from "./patch.js";
import type { Edits } from "../build/edits.js";
import { checkPermit, type Permit } from "./permit.js";
import { Ambiguous, type Api } from "./github.js";
import { BRANCH_PREFIX, verifyProtection } from "./protection.js";

// The one thing the publisher does: turn a confirmed, checked skill patch into
// one draft pull request on a branch of its own. It never merges, never writes to
// main or to any ref outside tuber-auto/, and never repeats a write whose outcome
// it does not know: it reads GitHub and finds what is there.

export const REQUEST = z.strictObject({ patch: z.string().min(1).max(260 * 1024), permit: z.string().min(1).max(2048) });
export type PublishRequest = z.infer<typeof REQUEST>;

export type PublishReply =
  | { ok: true; url: string; number: number; branch: string; created: boolean }
  // Nothing was written, or what was written is left as it is.
  | { ok: false; kind: "refused"; reason: string }
  // A write's outcome could not be read back; asking again reads, never replays.
  | { ok: false; kind: "unknown"; reason: string };

export interface PublisherDeps {
  // A token narrowed to the repository, minted for this one publication.
  api: () => Promise<Api>;
  repo: string;
  permitKey: string;
  now?: () => number;
  // Keeps one line of what happened, whatever it was.
  audit?: (line: Record<string, unknown>) => void;
}

class Refuse extends Error {}
class Unknown extends Error {}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

export class Publisher {
  constructor(private readonly deps: PublisherDeps) {}

  async publish(raw: unknown): Promise<PublishReply> {
    let reply: PublishReply;
    const request = REQUEST.safeParse(raw);
    let job = "";
    try {
      if (!request.success) throw new Refuse("the request is not a patch and a permit");
      const now = (this.deps.now ?? Date.now)();
      const patch = readPatch(request.data.patch);
      if (!patch.ok) throw new Refuse(patch.reason);
      const permit = checkPermit(this.deps.permitKey, request.data.permit, { digest: patch.digest, repo: this.deps.repo }, now);
      if (!permit.ok) throw new Refuse(permit.reason);
      job = permit.permit.job;
      if (permit.permit.slug !== patch.edits.slug) throw new Refuse("the permit is for a different skill");
      const result = await this.send(permit.permit, patch.edits, patch.digest);
      reply = { ok: true, ...result };
    } catch (err) {
      if (err instanceof Refuse) reply = { ok: false, kind: "refused", reason: err.message };
      else if (err instanceof Unknown || err instanceof Ambiguous) reply = { ok: false, kind: "unknown", reason: err.message };
      // A failure before any write, or one that cannot be told apart from an unknown effect.
      else reply = { ok: false, kind: "unknown", reason: "publishing failed before its result was known; asking again reads GitHub first" };
    }
    this.deps.audit?.({ at: (this.deps.now ?? Date.now)(), job, ...(reply.ok ? { result: "published", number: reply.number, created: reply.created } : { result: reply.kind, reason: reply.reason }) });
    return reply;
  }

  private async send(permit: Permit, edits: Edits, digest: string) {
    const repo = this.deps.repo;
    const api = await this.deps.api().catch(() => {
      throw new Refuse("the App's installation token could not be made as narrow as asked");
    });
    const protection = await verifyProtection(api, repo);
    if (!protection.ok) throw new Refuse(`publication is off: ${protection.reason}`);

    const main = await api.get(`/repos/${repo}/git/ref/heads/main`);
    const head = obj(obj(main.json).object).sha;
    if (main.status !== 200 || typeof head !== "string") throw new Refuse("main cannot be read");
    // The check ran against this commit; a patch is not carried onto another.
    if (head !== permit.base) throw new Refuse("main has moved since this patch was checked; build it again");

    const branch = `${BRANCH_PREFIX}${permit.job}-${digest.slice(0, 12)}`;
    const found = await this.drafts(api, repo, branch);
    // Only the one draft for this patch may exist.
    if (found.others > 0) throw new Refuse("another draft from Tuber is still open; close or merge it first");
    if (found.own) return { ...this.finish(found.own, branch), created: false };

    const paths = expectedPaths(edits);
    let sha = await this.branchHead(api, repo, branch);
    if (sha === undefined) {
      const slug = await api.get(`/repos/${repo}/contents/src/skills/generated/${edits.slug}?ref=${head}`);
      if (slug.status !== 404) throw new Refuse(`a skill named ${edits.slug} already exists on main`);
      sha = await this.createBranch(api, repo, branch, head, edits, paths);
    }
    await this.verifyBranch(api, repo, sha, head, edits, paths);

    const opened = await this.openDraft(api, repo, branch, permit.job, digest, edits.slug, paths);
    return { ...this.finish(opened, branch), created: true };
  }

  private finish(pr: Record<string, unknown>, branch: string) {
    const base = obj(pr.base);
    if (pr.draft !== true || obj(base.repo).full_name !== this.deps.repo || base.ref !== "main" || pr.merged === true) {
      throw new Refuse("the pull request that exists for this patch is not an open draft into main; it is left alone");
    }
    return { url: String(pr.html_url), number: Number(pr.number), branch };
  }

  // The open draft for this branch, and how many other open pull requests come from the publisher's own branches.
  private async drafts(api: Api, repo: string, branch: string): Promise<{ own?: Record<string, unknown>; others: number }> {
    const open = await api.get(`/repos/${repo}/pulls?state=open&per_page=100`);
    if (open.status !== 200 || !Array.isArray(open.json)) throw new Refuse("open pull requests cannot be read");
    const mine = open.json.map(obj).filter((pr) => String(obj(pr.head).ref).startsWith(BRANCH_PREFIX));
    const own = mine.find((pr) => obj(pr.head).ref === branch);
    // A pull request for this branch in any other state is a patch already handled.
    if (!own) {
      const owner = repo.split("/")[0];
      const all = await api.get(`/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`);
      if (all.status !== 200 || !Array.isArray(all.json)) throw new Refuse("pull requests cannot be read");
      if (all.json.length > 0) throw new Refuse("this patch already has a pull request that is no longer open; build it again to publish it again");
    }
    return { ...(own ? { own } : {}), others: mine.length - (own ? 1 : 0) };
  }

  private async branchHead(api: Api, repo: string, branch: string): Promise<string | undefined> {
    const ref = await api.get(`/repos/${repo}/git/ref/heads/${branch}`);
    if (ref.status === 404) return undefined;
    const sha = obj(obj(ref.json).object).sha;
    if (ref.status !== 200 || typeof sha !== "string") throw new Refuse("the branch cannot be read");
    return sha;
  }

  private async createBranch(api: Api, repo: string, branch: string, base: string, edits: Edits, paths: string[]): Promise<string> {
    const baseCommit = await api.get(`/repos/${repo}/git/commits/${base}`);
    const baseTree = obj(obj(baseCommit.json).tree).sha;
    if (baseCommit.status !== 200 || typeof baseTree !== "string") throw new Refuse("the checked commit cannot be read");
    const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
    // Objects written before the branch exists reach nothing: an uncertain one is simply written again.
    for (const [i, file] of edits.files.entries()) {
      const blob = await this.write(api, "POST", `/repos/${repo}/git/blobs`, { content: file.content, encoding: "utf-8" });
      const sha = obj(blob.json).sha;
      if (blob.status !== 201 || typeof sha !== "string") throw new Refuse("GitHub did not accept a file");
      tree.push({ path: paths[i]!, mode: "100644", type: "blob", sha });
    }
    const made = await this.write(api, "POST", `/repos/${repo}/git/trees`, { base_tree: baseTree, tree });
    const treeSha = obj(made.json).sha;
    if (made.status !== 201 || typeof treeSha !== "string") throw new Refuse("GitHub did not accept the tree");
    const commit = await this.write(api, "POST", `/repos/${repo}/git/commits`, { message: `feat(skills): add ${edits.slug}\n\nBuilt by Tuber from an owner request and checked offline.`, tree: treeSha, parents: [base] });
    const commitSha = obj(commit.json).sha;
    if (commit.status !== 201 || typeof commitSha !== "string") throw new Refuse("GitHub did not accept the commit");
    try {
      const ref = await this.write(api, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commitSha });
      if (ref.status !== 201 && ref.status !== 422) throw new Refuse(`GitHub refused the branch (${ref.status})`);
    } catch (err) {
      if (!(err instanceof Ambiguous)) throw err;
      // Read, never write again: either the branch is there or it is not.
      const now = await this.branchHead(api, repo, branch);
      if (now === undefined) throw new Unknown("the branch may or may not have been created; ask again to find out");
    }
    const now = await this.branchHead(api, repo, branch);
    if (now === undefined) throw new Refuse("the branch was not created");
    return now;
  }

  // Writes that fail with no answer are tried once more only where a repeat is harmless.
  private async write(api: Api, method: "POST" | "PATCH", path: string, body: unknown) {
    try {
      return await api.write(method, path, body);
    } catch (err) {
      if (err instanceof Ambiguous && /\/git\/(blobs|trees|commits)$/.test(path)) return api.write(method, path, body);
      throw err;
    }
  }

  // The branch is the publisher's own work only if it holds this commit on the checked base and exactly these files.
  private async verifyBranch(api: Api, repo: string, sha: string, base: string, edits: Edits, paths: string[]) {
    const commit = await api.get(`/repos/${repo}/commits/${sha}`);
    const body = obj(commit.json);
    const parents = Array.isArray(body.parents) ? body.parents.map((p) => obj(p).sha) : [];
    const files = Array.isArray(body.files) ? body.files.map(obj) : [];
    const sameFiles =
      files.length === paths.length && paths.every((path) => files.some((f) => f.filename === path && f.status === "added"));
    if (commit.status !== 200 || parents.length !== 1 || parents[0] !== base || !sameFiles) {
      throw new Refuse("a branch of that name exists with other content; it is left alone");
    }
    for (const [i, file] of edits.files.entries()) {
      const content = await api.get(`/repos/${repo}/contents/${paths[i]}?ref=${sha}`);
      const data = obj(content.json);
      const text = typeof data.content === "string" ? Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8") : undefined;
      if (content.status !== 200 || text !== file.content) throw new Refuse("a branch of that name exists with other content; it is left alone");
    }
  }

  private async openDraft(api: Api, repo: string, branch: string, job: string, digest: string, slug: string, paths: string[]): Promise<Record<string, unknown>> {
    const body = [
      `Tuber built the skill \`${slug}\` from the owner's request and checked its examples offline.`,
      "",
      "Files, all new:",
      ...paths.map((path) => `- \`${path}\``),
      "",
      `Patch sha256: \`${digest}\``,
      "",
      "A draft only: Tuber does not merge or deploy it. Read the files before marking it ready.",
      "",
      `<!-- tuber-publication ${job} ${digest} -->`,
    ].join("\n");
    const input = { title: `feat(skills): add ${slug}`, head: branch, base: "main", body, draft: true };
    try {
      const made = await api.write("POST", `/repos/${repo}/pulls`, input);
      if (made.status === 201) return obj(made.json);
      if (made.status !== 422) throw new Refuse(`GitHub refused the pull request (${made.status})`);
    } catch (err) {
      if (!(err instanceof Ambiguous)) throw err;
    }
    // After an unknown answer or a duplicate answer: what is there decides.
    const found = await this.drafts(api, repo, branch);
    if (found.own) return found.own;
    throw new Unknown("the pull request may or may not have been created; ask again to find out");
  }
}
