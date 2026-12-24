import { createHash, createPrivateKey, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Fetch } from "../src/publish/github.js";

// A stand-in for the parts of GitHub's API the publisher uses, with the rules
// the shipped rulesets state applied to the App: it may not move or delete main,
// merge, or write refs outside tuber-auto/. It proves what the publisher asks for
// and how it reads answers, not that GitHub enforces those rules; the disposable
// repository check does that.

export const REPO = "brian-bell/tuber";
export const INSTALLATION = "777";
export const APP_ID = "12345";
// A key made here, unless the installed-publisher check hands in the one its unit holds as the App's key,
// so that the fake accepts the tokens the real service signs.
const given = process.env.TUBER_FAKE_GITHUB_KEY_FILE;
export const { publicKey: PUBLIC, privateKey: PRIVATE } = given
  ? { privateKey: readFileSync(given, "utf8"), publicKey: createPublicKey(createPrivateKey(readFileSync(given, "utf8"))).export({ type: "spki", format: "pem" }).toString() }
  : generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });

const sha = (text: string) => createHash("sha1").update(text).digest("hex");

export interface Seen {
  method: string;
  path: string;
  body?: unknown;
  status: number;
}

export type Drop = (method: string, path: string, nth: number) => "before" | "after" | undefined;

export function ruleset() {
  return {
    main: {
      id: 1,
      name: "main",
      target: "branch",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }],
    },
    review: {
      id: 4,
      name: "review",
      target: "branch",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_last_push_approval: false } }],
    },
    tests: {
      id: 5,
      name: "tests",
      target: "branch",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }], strict_required_status_checks_policy: true } }],
    },
    branches: {
      id: 2,
      name: "branches",
      target: "branch",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/tuber-auto/**"] } },
      rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }],
    },
    tags: {
      id: 3,
      name: "tags",
      target: "tag",
      enforcement: "active",
      current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
      rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }],
    },
  };
}

export class FakeGitHub {
  readonly seen: Seen[] = [];
  readonly refs = new Map<string, string>();
  readonly commits = new Map<string, { parents: string[]; tree: string; files: string[] }>();
  readonly files = new Map<string, Map<string, string>>();
  readonly blobs = new Map<string, string>();
  // A mode other than a regular file, for a path, as a tree would report it.
  readonly modes = new Map<string, string>();
  private stamps = 0;
  readonly trees = new Map<string, { base: string; entries: { path: string; sha: string }[] }>();
  readonly pulls: Record<string, any>[] = [];
  rulesets: Record<string, any>[] = Object.values(ruleset());
  rulesetStatus = 200;
  // Overrides what the token answer says it was given; by default what was asked for.
  permissions: Record<string, string> | undefined;
  repositories: string[] = [REPO];
  selection = "selected";
  drop: Drop = () => undefined;
  readonly base: string;
  private counts = new Map<string, number>();

  constructor() {
    const tree = sha("root");
    this.base = sha("base");
    this.commits.set(this.base, { parents: [], tree, files: [] });
    this.files.set(this.base, new Map([["src/skills/generated/links/manifest.json", "{}\n"]]));
    this.refs.set("refs/heads/main", this.base);
  }

  get writes(): Seen[] {
    return this.seen.filter((s) => s.method !== "GET");
  }

  readonly fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = `${url.pathname}${url.search}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const key = `${method} ${url.pathname.replace(/[0-9a-f]{40}/g, ":sha")}`;
    const nth = (this.counts.set(key, (this.counts.get(key) ?? 0) + 1), this.counts.get(key)!);
    const when = this.drop(method, url.pathname, nth);
    if (when === "before") {
      this.seen.push({ method, path, ...(body === undefined ? {} : { body }), status: 0 });
      throw new TypeError("fetch failed");
    }
    const [status, json] = this.route(method, url, body, new Headers(init?.headers as HeadersInit).get("authorization") ?? "");
    this.seen.push({ method, path, ...(body === undefined ? {} : { body }), status: when === "after" ? 0 : status });
    if (when === "after") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(json), { status });
  };

  private deny(): [number, unknown] {
    return [403, { message: "Repository rule violations found" }];
  }

  private route(method: string, url: URL, body: any, auth: string): [number, unknown] {
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (method === "POST" && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) {
      const jwt = auth.replace(/^Bearer /, "").split(".");
      const ok = jwt.length === 3 && createVerify("RSA-SHA256").update(`${jwt[0]}.${jwt[1]}`).verify(PUBLIC, Buffer.from(jwt[2]!, "base64url"));
      if (!ok || m[1] !== INSTALLATION) return [401, {}];
      return [201, { token: `ghs_${body.permissions.contents}0000000000000000000000000000`, permissions: this.permissions ?? { ...body.permissions, metadata: "read" }, repository_selection: this.selection, repositories: this.repositories.map((full_name) => ({ full_name })) }];
    }
    if (!auth.startsWith("Bearer ghs_")) return [401, {}];
    // A read token reads: it is the one the guards are checked with, before any write is asked for.
    if (method !== "GET" && auth.startsWith("Bearer ghs_read")) return [403, { message: "Resource not accessible by integration" }];
    if (method === "GET" && p === `/repos/${REPO}`) return [200, { default_branch: "main" }];
    if (method === "GET" && p === `/repos/${REPO}/rulesets`) return this.rulesetStatus === 200 ? [200, this.rulesets.map((r) => ({ id: r.id }))] : [this.rulesetStatus, {}];
    if (method === "GET" && (m = /\/rulesets\/(\d+)$/.exec(p))) {
      const found = this.rulesets.find((r) => r.id === Number(m![1]));
      return found ? [200, found] : [404, {}];
    }
    if (method === "GET" && (m = /\/git\/ref\/(.+)$/.exec(p))) {
      const sha = this.refs.get(`refs/${m[1]}`);
      return sha ? [200, { object: { sha } }] : [404, {}];
    }
    if (method === "GET" && (m = /\/git\/commits\/([0-9a-f]{40})$/.exec(p))) {
      const c = this.commits.get(m[1]!);
      return c ? [200, { tree: { sha: c.tree }, committer: { date: "2026-01-01T00:00:00Z" } }] : [404, {}];
    }
    if (method === "GET" && (m = /\/commits\/([0-9a-f]{40})$/.exec(p))) {
      const c = this.commits.get(m[1]!);
      return c ? [200, { parents: c.parents.map((sha) => ({ sha })), files: c.files.map((filename) => ({ filename, status: "added" })), commit: { tree: { sha: c.tree } } }] : [404, {}];
    }
    if (method === "GET" && (m = /\/git\/trees\/([0-9a-f]{40})$/.exec(p))) {
      const t = this.trees.get(m[1]!);
      return t ? [200, { truncated: false, tree: t.entries.map((e) => ({ path: e.path, mode: this.modes.get(e.path) ?? "100644", type: "blob", sha: e.sha })) }] : [404, {}];
    }
    if (method === "GET" && (m = /\/contents\/(.+)$/.exec(p))) {
      const at = url.searchParams.get("ref") ?? "";
      const text = this.files.get(at)?.get(decodeURIComponent(m[1]!));
      if (text !== undefined) return [200, { content: Buffer.from(text).toString("base64") }];
      // A folder: present when any file lies under it.
      const folder = [...(this.files.get(at)?.keys() ?? [])].some((f) => f.startsWith(`${decodeURIComponent(m![1]!)}/`));
      return folder ? [200, []] : [404, {}];
    }
    if (method === "GET" && p === `/repos/${REPO}/pulls`) {
      const head = url.searchParams.get("head");
      const state = url.searchParams.get("state");
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("per_page") ?? 30);
      const matching = this.pulls.filter((pr) => (state === "all" || pr.state === state) && (!head || head === `${String(pr.head.repo?.full_name).split("/")[0]}:${pr.head.ref}`));
      return [200, matching.slice((page - 1) * size, page * size)];
    }
    if (method === "POST" && p === `/repos/${REPO}/git/blobs`) {
      const id = sha(`blob ${body.content}`);
      this.blobs.set(id, body.content);
      return [201, { sha: id }];
    }
    if (method === "POST" && p === `/repos/${REPO}/git/trees`) {
      const id = sha(`tree ${JSON.stringify(body.tree)}${body.base_tree}`);
      this.trees.set(id, { base: body.base_tree, entries: body.tree.map((t: any) => ({ path: t.path, sha: t.sha })) });
      return [201, { sha: id }];
    }
    if (method === "POST" && p === `/repos/${REPO}/git/commits`) {
      // Like GitHub, a commit made without a committer date is stamped with the time it is made.
      this.stamps += 1;
      const id = sha(`commit ${JSON.stringify(body)}${body.committer?.date ? "" : this.stamps}`);
      const tree = this.trees.get(body.tree)!;
      this.commits.set(id, { parents: body.parents, tree: body.tree, files: tree.entries.map((e) => e.path) });
      const files = new Map(this.files.get(body.parents[0]) ?? []);
      for (const e of tree.entries) files.set(e.path, this.blobs.get(e.sha)!);
      this.files.set(id, files);
      return [201, { sha: id }];
    }
    if (method === "POST" && p === `/repos/${REPO}/git/refs`) {
      if (!/^refs\/heads\/tuber-auto\//.test(body.ref)) return this.deny();
      if (this.refs.has(body.ref)) return [422, { message: "Reference already exists" }];
      this.refs.set(body.ref, body.sha);
      return [201, {}];
    }
    if (method === "POST" && p === `/repos/${REPO}/pulls`) {
      if (body.base !== "main" || !this.refs.has(`refs/heads/${body.head}`)) return [422, {}];
      if (this.pulls.some((pr) => pr.head.ref === body.head && pr.state === "open")) return [422, { message: "A pull request already exists" }];
      const number = this.pulls.length + 1;
      this.pulls.push({ number, state: "open", draft: body.draft === true, title: body.title, body: body.body, html_url: `https://github.com/${REPO}/pull/${number}`, head: { ref: body.head, sha: this.refs.get(`refs/heads/${body.head}`), repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } } });
      return [201, this.pulls[number - 1]];
    }
    // Anything else, including moving or deleting main and merging, is what the rules deny.
    return this.deny();
  };
}
