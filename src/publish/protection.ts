import type { Api } from "./github.js";

// Whether GitHub itself keeps the App from changing main, merging, or writing
// outside tuber-auto/*. The App has no right to read the rules' bypass lists,
// but GitHub tells it whether it, the caller, could bypass each one, and that is
// the fact that matters. Anything unreadable or short of the list below is a no:
// publication stays off rather than guess.

export const BRANCH_PREFIX = "tuber-auto/";
export const REQUIRED_CHECK = "test";

type Verdict = { ok: true } | { ok: false; reason: string };

interface Ruleset {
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

// GitHub's ref patterns: * stays inside one path segment, ** crosses them.
function matches(pattern: string, ref: string, isDefault: boolean): boolean {
  if (pattern === "~ALL") return true;
  if (pattern === "~DEFAULT_BRANCH") return isDefault;
  const source = pattern
    .split("**")
    .map((part) => part.split("*").map((p) => p.replace(/[.+^${}()|[\]\\?]/g, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${source}$`).test(ref);
}

function applies(set: Ruleset, ref: string): boolean {
  const kind = ref.startsWith("refs/tags/") ? "tag" : "branch";
  if (set.target !== kind || set.enforcement !== "active") return false;
  const isDefault = ref === "refs/heads/main";
  return set.include.some((p) => matches(p, ref, isDefault)) && !set.exclude.some((p) => matches(p, ref, isDefault));
}

async function readRulesets(api: Api, repo: string): Promise<Ruleset[] | string> {
  const list = await api.get(`/repos/${repo}/rulesets?includes_parents=true&per_page=100`);
  if (list.status !== 200 || !Array.isArray(list.json)) return `the repository's rulesets cannot be read (${list.status})`;
  const sets: Ruleset[] = [];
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

// Rules that must reach each probe ref, and the ones that must not.
const MUST: { ref: string; types: string[] }[] = [
  { ref: "refs/heads/main", types: ["pull_request", "required_status_checks", "non_fast_forward", "deletion", "update"] },
  { ref: "refs/heads/probe-outside-tuber-auto", types: ["creation", "update", "deletion"] },
  { ref: "refs/tags/probe", types: ["creation", "update", "deletion"] },
];

export async function verifyProtection(api: Api, repo: string): Promise<Verdict> {
  const repository = await api.get(`/repos/${repo}`);
  if (repository.status !== 200 || obj(repository.json).default_branch !== "main") return { ok: false, reason: "the repository's default branch is not main, or it cannot be read" };
  const sets = await readRulesets(api, repo);
  if (typeof sets === "string") return { ok: false, reason: sets };
  for (const probe of MUST) {
    const here = sets.filter((s) => applies(s, probe.ref));
    for (const type of probe.types) {
      if (!here.some((s) => s.rules.has(type))) return { ok: false, reason: `no active rule of type ${type} reaches ${probe.ref}` };
    }
    // GitHub says "never" only for a caller that cannot bypass; an absent answer is not that.
    const open = here.find((s) => s.bypass !== "never");
    if (open) return { ok: false, reason: `the App could bypass ruleset ${open.name}` };
  }
  const main = sets.filter((s) => applies(s, "refs/heads/main"));
  const approvals = main.map((s) => Number(s.rules.get("pull_request")?.required_approving_review_count ?? 0));
  if (!approvals.some((n) => n >= 1)) return { ok: false, reason: "main does not require an approving review" };
  const checks = main.flatMap((s) => {
    const parameters = s.rules.get("required_status_checks");
    return parameters ? (Array.isArray(parameters.required_status_checks) ? parameters.required_status_checks : []).map((c) => obj(c).context) : [];
  });
  if (!checks.includes(REQUIRED_CHECK)) return { ok: false, reason: `main does not require the ${REQUIRED_CHECK} check` };
  // The one place the App must be able to write.
  const own = sets.filter((s) => applies(s, `refs/heads/${BRANCH_PREFIX}probe`));
  if (own.some((s) => s.rules.has("creation"))) return { ok: false, reason: `a rule stops the App creating ${BRANCH_PREFIX}* branches` };
  return { ok: true };
}
