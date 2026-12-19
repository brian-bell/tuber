import type { Api } from "./github.js";
import { BRANCH_PREFIX, POLICY, type RuleSpec, type RulesetSpec } from "./policy.js";

export { BRANCH_PREFIX, REQUIRED_CHECK } from "./policy.js";

// Whether GitHub itself keeps the App from changing main, and from writing any
// ref outside tuber-auto/*. The live rulesets must each contain, in an active
// ruleset covering exactly the refs the policy names, every rule of the policy at
// least as strict, and GitHub must say the App, as the caller, could bypass none
// of them. Anything unreadable or short is a no: publication stays off.

type Verdict = { ok: true } | { ok: false; reason: string };

interface Live {
  name: string;
  target: string;
  enforcement: string;
  bypass: unknown;
  include: string[];
  exclude: string[];
  rules: Map<string, Record<string, unknown>>;
}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

async function readRulesets(api: Api, repo: string): Promise<Live[] | string> {
  const list = await api.get(`/repos/${repo}/rulesets?includes_parents=true&per_page=100`);
  if (list.status !== 200 || !Array.isArray(list.json)) return `the repository's rulesets cannot be read (${list.status})`;
  // A page that is full may hide more; that is not read as complete.
  if (list.json.length >= 100) return "the repository has too many rulesets to read in one page";
  const sets: Live[] = [];
  for (const entry of list.json) {
    const id = obj(entry).id;
    if (typeof id !== "number") return "a ruleset has no id";
    const detail = await api.get(`/repos/${repo}/rulesets/${id}`);
    if (detail.status !== 200) return `ruleset ${id} cannot be read (${detail.status})`;
    const body = obj(detail.json);
    const ref = obj(obj(body.conditions).ref_name);
    sets.push({
      name: String(body.name ?? id),
      target: String(body.target),
      enforcement: String(body.enforcement),
      bypass: body.current_user_can_bypass,
      include: strings(ref.include),
      exclude: strings(ref.exclude),
      rules: new Map((Array.isArray(body.rules) ? body.rules : []).map((r) => [String(obj(r).type), obj(obj(r).parameters)])),
    });
  }
  return sets;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

// Why a live rule falls short of the spec's, or nothing.
function short(rule: RuleSpec, live: Record<string, unknown> | undefined): string | undefined {
  if (live === undefined) return `no ${rule.type} rule`;
  for (const [key, want] of Object.entries(rule.minimum ?? {})) {
    const have = live[key];
    const fine = typeof want === "number" ? typeof have === "number" && have >= want : have === want;
    if (!fine) return `${rule.type}.${key} is not ${String(want)} or stricter`;
  }
  if (rule.contexts) {
    const have = (Array.isArray(live.required_status_checks) ? live.required_status_checks : []).map(obj);
    for (const context of rule.contexts) {
      const found = have.filter((c) => c.context === context);
      if (found.length === 0) return `the ${context} check is not required`;
      if (rule.integrationId !== undefined && !found.some((c) => c.integration_id === rule.integrationId)) return `the ${context} check is not required from app ${rule.integrationId}`;
    }
  }
  return undefined;
}

const NONE = "no ruleset covers it";

function covered(spec: RulesetSpec, live: Live[]): string | undefined {
  let why = NONE;
  for (const set of live) {
    if (set.target !== spec.target || set.enforcement !== "active" || !sameSet(set.include, spec.include) || !sameSet(set.exclude, spec.exclude)) continue;
    const gap = spec.rules.map((rule) => short(rule, set.rules.get(rule.type))).find((g) => g !== undefined);
    if (gap) {
      // Only a ruleset meant for these rules explains a gap in them.
      if (why === NONE && spec.rules.some((r) => set.rules.has(r.type))) why = `${set.name}: ${gap}`;
      continue;
    }
    // GitHub says "never" only for a caller that cannot bypass; an absent answer is not that.
    if (set.bypass !== "never") return `the App could bypass ruleset ${set.name}`;
    return undefined;
  }
  return why;
}

// GitHub's ref patterns: * stays inside one path segment, ** crosses them.
function matches(pattern: string, ref: string): boolean {
  if (pattern === "~ALL") return true;
  if (pattern === "~DEFAULT_BRANCH") return false;
  const source = pattern
    .split("**")
    .map((part) => part.split("*").map((p) => p.replace(/[.+^${}()|[\]\\?]/g, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${source}$`).test(ref);
}

export async function verifyProtection(api: Api, repo: string): Promise<Verdict> {
  const repository = await api.get(`/repos/${repo}`);
  if (repository.status !== 200 || obj(repository.json).default_branch !== "main") return { ok: false, reason: "the repository's default branch is not main, or it cannot be read" };
  const sets = await readRulesets(api, repo);
  if (typeof sets === "string") return { ok: false, reason: sets };
  for (const spec of POLICY) {
    const gap = covered(spec, sets);
    if (gap) return { ok: false, reason: `${spec.name}: ${gap}` };
  }
  // The one place the App must be able to write: no other active rule may close it.
  const own = `refs/heads/${BRANCH_PREFIX}probe`;
  const blocked = sets.find(
    (s) => s.target === "branch" && s.enforcement === "active" && s.rules.has("creation") && s.include.some((p) => matches(p, own)) && !s.exclude.some((p) => matches(p, own)),
  );
  if (blocked) return { ok: false, reason: `a rule stops the App creating ${BRANCH_PREFIX}* branches` };
  return { ok: true };
}
