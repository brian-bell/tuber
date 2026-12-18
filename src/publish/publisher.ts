import { z } from "zod";
import type { Edits } from "../build/edits.js";
import { editsDigest, type Checker } from "../build/check.js";
import { expectedPaths, readPatch } from "./patch.js";
import { CHECK_WAIT_MS, PATCH_MAX_BYTES, PERMIT_MAX_BYTES } from "./limits.js";
import { checkPermit, type Permit } from "./permit.js";
import { Ambiguous, type Access, type Api } from "./github.js";
import { BRANCH_PREFIX, verifyProtection } from "./protection.js";

// Begins the refusal for a check that gave no answer: its own unit may still be stopping its guest, which the caller keeps in mind.
export const CHECK_NOT_MADE = "the offline check could not be made";

// The one thing the publisher does: turn a confirmed, checked skill patch into
// one draft pull request on a branch of its own. It never merges, never writes to
// main or to any ref outside tuber-auto/, and never repeats a write whose outcome
// it does not know: it reads GitHub and finds what is there.
//
// Order matters: everything that can be decided by reading is decided with a
// read-only token, the offline check is repeated, and only then is a write token
// asked for.

export const REQUEST = z.strictObject({ patch: z.string().min(1).max(PATCH_MAX_BYTES), permit: z.string().min(1).max(PERMIT_MAX_BYTES) });
export type PublishRequest = z.infer<typeof REQUEST>;

export type PublishReply =
  | { ok: true; url: string; number: number; branch: string; created: boolean }
  // Nothing was written, or what was written is left as it is.
  | { ok: false; kind: "refused"; reason: string }
  // A write's outcome could not be read back; asking again reads, never replays. The branch is
  // named when it is public and its draft is the part that is not known.
  | { ok: false; kind: "unknown"; reason: string; branch?: string }
  // The branch is public and verified, and the draft is not open.
  | { ok: false; kind: "branch"; branch: string; reason: string };

export interface PublisherDeps {
  // A token narrowed to the repository and to this access, minted when asked for.
  api: (access: Access) => Promise<Api>;
  // The offline check, run again here on the files the patch holds.
  check: Checker;
  repo: string;
  permitKey: string;
  now?: () => number;
  // Keeps one line of what happened, whatever it was. A failure to keep it changes nothing else.
  audit?: (line: Record<string, unknown>) => void;
}

class Refuse extends Error {}
class Unknown extends Error {}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

const marker = (job: string, digest: string) => `<!-- tuber-publication ${job} ${digest} -->`;

export class Publisher {
  constructor(private readonly deps: PublisherDeps) {}

  async publish(raw: unknown): Promise<PublishReply> {
    let reply: PublishReply;
    const request = REQUEST.safeParse(raw);
    let job = "";
    // Set once the branch is public and holds exactly this patch.
    const progress: { branch?: string } = {};
    try {
      if (!request.success) throw new Refuse("the request is not a patch and a permit");
      const now = (this.deps.now ?? Date.now)();
      const patch = readPatch(request.data.patch);
      if (!patch.ok) throw new Refuse(patch.reason);
      const permit = checkPermit(this.deps.permitKey, request.data.permit, { digest: patch.digest, repo: this.deps.repo }, now);
      if (!permit.ok) throw new Refuse(permit.reason);
      job = permit.permit.job;
      if (permit.permit.slug !== patch.edits.slug) throw new Refuse("the permit is for a different skill");
      const fresh = () => {
        const again = checkPermit(this.deps.permitKey, request.data.permit, { digest: patch.digest, repo: this.deps.repo }, (this.deps.now ?? Date.now)());
        if (!again.ok) throw new Refuse(again.reason);
      };
      reply = { ok: true, ...(await this.send(permit.permit, patch.edits, patch.digest, progress, fresh)) };
    } catch (err) {
      const reason =
        err instanceof Refuse || err instanceof Unknown || err instanceof Ambiguous
          ? err.message
          : "publishing failed before its result was known; asking again reads GitHub first";
      // A pull request that may exist is not a draft known to be missing.
      if (progress.branch && err instanceof Unknown) reply = { ok: false, kind: "unknown", reason, branch: progress.branch };
      else if (progress.branch) reply = { ok: false, kind: "branch", branch: progress.branch, reason };
      else reply = { ok: false, kind: err instanceof Refuse ? "refused" : "unknown", reason };
    }
    try {
      this.deps.audit?.({ at: (this.deps.now ?? Date.now)(), job, ...(reply.ok ? { result: "published", number: reply.number, created: reply.created } : { result: reply.kind, reason: reply.reason }) });
    } catch {
      /* the record is not the publication */
    }
    return reply;
  }

  private async send(permit: Permit, edits: Edits, digest: string, progress: { branch?: string }, fresh: () => void) {
    const repo = this.deps.repo;
    const read = await this.deps.api("read").catch(() => {
      throw new Refuse("the App's installation token could not be made as narrow as asked");
    });
    // A read that throws is the same as one that is refused: it blocks writes, not the report of what stands.
    const protection = await verifyProtection(read, repo).catch(() => ({ ok: false as const, reason: "the repository's rules could not be read" }));
    // What stands on GitHub is read and reported even when the rules cannot be verified; only a write needs them.
    const blocked = protection.ok ? undefined : `publication is off: ${protection.reason}`;

    const branch = `${BRANCH_PREFIX}${permit.job}-${digest.slice(0, 12)}`;
    const paths = expectedPaths(edits);
    const found = await this.drafts(read, repo, branch, permit.job, digest);

    // What already exists is reported whatever main has done since.
    if (found.own) {
      // The branch itself is read, not taken from the pull request's own account of it.
      const sha = await this.branchHead(read, repo, branch);
      if (sha === undefined || sha !== obj(found.own.head).sha) throw new Refuse("the draft's branch is not at the commit the draft names; it is left alone");
      await this.verifyBranch(read, repo, sha, permit.base, edits, paths);
      progress.branch = branch;
      return { ...this.exact(found.own, branch, sha, permit.job, digest), created: false };
    }
    let sha = await this.branchHead(read, repo, branch);
    if (sha !== undefined) {
      await this.verifyBranch(read, repo, sha, permit.base, edits, paths);
      progress.branch = branch;
    }
    if (blocked) throw new Refuse(blocked);
    // Only one draft from Tuber is open at a time.
    if (found.others > 0) throw new Refuse("another draft from Tuber is still open; close or merge it first");

    const head = await this.mainIsBase(read, repo, permit.base);
    if (sha === undefined) {
      const slug = await read.get(`/repos/${repo}/contents/src/skills/generated/${edits.slug}?ref=${head}`);
      if (slug.status !== 404) throw new Refuse(`a skill named ${edits.slug} already exists on main`);
    }

    // The tests are run again on these exact files, against the commit named, before any write.
    const check = await this.deps.check(edits, AbortSignal.timeout(CHECK_WAIT_MS));
    if (!check.ok) throw new Refuse(`${CHECK_NOT_MADE}: ${check.message}`);
    if (!check.passed) throw new Refuse("the offline check does not pass on these files");
    if (check.base !== permit.base) throw new Refuse("the offline check ran against another commit of main than the patch's");
    if (check.editsDigest !== editsDigest(edits)) throw new Refuse("the offline check did not report the files in the patch");

    // The check can take longer than the permit lives and than GitHub stays as it was.
    await this.mainIsBase(read, repo, permit.base);
    const again = await verifyProtection(read, repo);
    if (!again.ok) throw new Refuse(`publication is off: ${again.reason}`);

    // Last before write access exists: nothing after this is slower than the permit's life but the writes.
    fresh();
    const write = await this.deps.api("write").catch(() => {
      throw new Refuse("the App's installation token could not be made as narrow as asked");
    });
    if (sha === undefined) {
      sha = await this.createBranch(read, write, repo, branch, head, edits, paths, permit.base, fresh);
      await this.verifyBranch(read, repo, sha, permit.base, edits, paths);
      progress.branch = branch;
    }
    // The ref and base the draft will name are what they were verified to be, and the permit still stands, read last.
    await this.mainIsBase(read, repo, permit.base);
    if ((await this.branchHead(read, repo, branch)) !== sha) throw new Unknown("the branch changed before the draft was opened; ask again to find out");
    // After the last read, so that nothing slow stands between this and the write.
    fresh();
    const opened = await this.openDraft(read, write, repo, branch, sha, permit.job, digest, edits.slug, paths);
    return { ...this.exact(opened, branch, sha, permit.job, digest), created: true };
  }

  // The check ran against this commit; a patch is not carried onto another.
  private async mainIsBase(api: Api, repo: string, base: string): Promise<string> {
    const main = await api.get(`/repos/${repo}/git/ref/heads/main`);
    const head = obj(obj(main.json).object).sha;
    if (main.status !== 200 || typeof head !== "string") throw new Refuse("main cannot be read");
    if (head !== base) throw new Refuse("main has moved since this patch was checked; build it again");
    return head;
  }

  // The pull request is this publication's open draft, on this repository's own branch, at this head.
  private exact(pr: Record<string, unknown>, branch: string, sha: string, job: string, digest: string) {
    const base = obj(pr.base);
    const head = obj(pr.head);
    const exact =
      pr.draft === true &&
      pr.state === "open" &&
      pr.merged !== true &&
      base.ref === "main" &&
      obj(base.repo).full_name === this.deps.repo &&
      head.ref === branch &&
      obj(head.repo).full_name === this.deps.repo &&
      head.sha === sha &&
      typeof pr.body === "string" &&
      pr.body.includes(marker(job, digest));
    if (!exact) throw new Refuse("the pull request that exists for this patch is not its open draft into main; it is left alone");
    return { url: String(pr.html_url), number: Number(pr.number), branch };
  }

  // The open draft for this branch, and how many other open pull requests come from branches of the publisher's kind.
  private async drafts(api: Api, repo: string, branch: string, job: string, digest: string): Promise<{ own?: Record<string, unknown>; others: number }> {
    const open: Record<string, unknown>[] = [];
    for (let page = 1; ; page += 1) {
      const got = await api.get(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
      if (got.status !== 200 || !Array.isArray(got.json)) throw new Refuse("open pull requests cannot be read");
      open.push(...got.json.map(obj));
      if (got.json.length < 100) break;
      if (page === 10) throw new Refuse("there are too many open pull requests to account for");
    }
    // Only the publisher's own branches count; a fork's branch of the same name is not its draft.
    const mine = open.filter((pr) => String(obj(pr.head).ref).startsWith(BRANCH_PREFIX) && obj(obj(pr.head).repo).full_name === repo);
    const same = mine.filter((pr) => obj(pr.head).ref === branch);
    const own = same.find((pr) => obj(obj(pr.head).repo).full_name === repo && typeof pr.body === "string" && pr.body.includes(marker(job, digest)));
    if (same.length > 0 && !own) throw new Refuse("a pull request exists for that branch name but is not this publication; it is left alone");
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

  private async createBranch(read: Api, write: Api, repo: string, branch: string, base: string, edits: Edits, paths: string[], checked: string, fresh: () => void): Promise<string> {
    const baseCommit = await read.get(`/repos/${repo}/git/commits/${base}`);
    const baseTree = obj(obj(baseCommit.json).tree).sha;
    const stamp = obj(obj(baseCommit.json).committer).date;
    if (baseCommit.status !== 200 || typeof baseTree !== "string" || typeof stamp !== "string") throw new Refuse("the checked commit cannot be read");
    const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
    // Objects written before the branch exists reach nothing: an uncertain one is simply written again. The
    // commit's author and date are fixed, since GitHub would stamp the time otherwise and a repeat would be another commit.
    for (const [i, file] of edits.files.entries()) {
      const blob = await this.write(write, `/repos/${repo}/git/blobs`, { content: file.content, encoding: "utf-8" });
      const sha = obj(blob.json).sha;
      if (blob.status !== 201 || typeof sha !== "string") throw new Refuse("GitHub did not accept a file");
      tree.push({ path: paths[i]!, mode: "100644", type: "blob", sha });
    }
    const made = await this.write(write, `/repos/${repo}/git/trees`, { base_tree: baseTree, tree });
    const treeSha = obj(made.json).sha;
    if (made.status !== 201 || typeof treeSha !== "string") throw new Refuse("GitHub did not accept the tree");
    const commit = await this.write(write, `/repos/${repo}/git/commits`, { message: `feat(skills): add ${edits.slug}\n\nBuilt by Tuber from an owner request and checked offline.`, tree: treeSha, parents: [base], author: { name: "Tuber", email: "tuber@users.noreply.github.com", date: stamp }, committer: { name: "Tuber", email: "tuber@users.noreply.github.com", date: stamp } });
    const commitSha = obj(commit.json).sha;
    if (commit.status !== 201 || typeof commitSha !== "string") throw new Refuse("GitHub did not accept the commit");
    // The ref is what makes the files public: main and the permit are read last, next to it.
    await this.mainIsBase(read, repo, checked);
    fresh();
    try {
      const ref = await write.write("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commitSha });
      if (ref.status !== 201 && ref.status !== 422) throw new Refuse(`GitHub refused the branch (${ref.status})`);
    } catch (err) {
      if (!(err instanceof Ambiguous)) throw err;
      // Read, never write again: either the branch is there or it is not.
      if ((await this.branchHead(read, repo, branch)) === undefined) throw new Unknown("the branch may or may not have been created; ask again to find out");
    }
    const now = await this.branchHead(read, repo, branch);
    if (now === undefined) throw new Refuse("the branch was not created");
    return now;
  }

  // Objects are content-addressed, so writing one again changes nothing.
  private async write(api: Api, path: string, body: unknown) {
    try {
      return await api.write("POST", path, body);
    } catch (err) {
      if (err instanceof Ambiguous) return api.write("POST", path, body);
      throw err;
    }
  }

  // The branch is the publisher's own work only if it is one commit on the checked base with exactly these
  // files, each a regular file with the bytes of the patch.
  private async verifyBranch(api: Api, repo: string, sha: string, base: string, edits: Edits, paths: string[]) {
    const left = () => new Refuse("a branch of that name exists with other content; it is left alone");
    const commit = await api.get(`/repos/${repo}/commits/${sha}`);
    const body = obj(commit.json);
    const parents = Array.isArray(body.parents) ? body.parents.map((p) => obj(p).sha) : [];
    const files = Array.isArray(body.files) ? body.files.map(obj) : [];
    const sameFiles = files.length === paths.length && paths.every((path) => files.some((f) => f.filename === path && f.status === "added"));
    if (commit.status !== 200 || parents.length !== 1 || parents[0] !== base || !sameFiles) throw left();
    const treeSha = obj(obj(body.commit).tree).sha;
    const tree = typeof treeSha === "string" ? await api.get(`/repos/${repo}/git/trees/${treeSha}?recursive=1`) : undefined;
    const entries = Array.isArray(obj(tree?.json).tree) ? (obj(tree?.json).tree as unknown[]).map(obj) : [];
    if (obj(tree?.json).truncated === true) throw left();
    for (const path of paths) {
      const entry = entries.find((e) => e.path === path);
      if (!entry || entry.mode !== "100644" || entry.type !== "blob") throw left();
    }
    for (const [i, file] of edits.files.entries()) {
      const content = await api.get(`/repos/${repo}/contents/${paths[i]}?ref=${sha}`);
      const data = obj(content.json);
      const text = typeof data.content === "string" ? Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8") : undefined;
      if (content.status !== 200 || text !== file.content) throw left();
    }
  }

  private async openDraft(read: Api, write: Api, repo: string, branch: string, sha: string, job: string, digest: string, slug: string, paths: string[]): Promise<Record<string, unknown>> {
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
      marker(job, digest),
    ].join("\n");
    const input = { title: `feat(skills): add ${slug}`, head: branch, base: "main", body, draft: true };
    try {
      const made = await write.write("POST", `/repos/${repo}/pulls`, input);
      if (made.status === 201) return obj(made.json);
      if (made.status !== 422) throw new Refuse(`GitHub refused the pull request (${made.status})`);
    } catch (err) {
      if (!(err instanceof Ambiguous)) throw err;
    }
    // After an unknown answer or a duplicate answer: what is there decides.
    // A readback that cannot settle it leaves the draft unknown, not missing.
    const found = await this.drafts(read, repo, branch, job, digest).catch(() => {
      throw new Unknown("the pull request may or may not have been created and could not be read back; ask again to find out");
    });
    if (found.own && obj(found.own.head).sha === sha) return found.own;
    throw new Unknown("the pull request may or may not have been created; ask again to find out");
  }
}
