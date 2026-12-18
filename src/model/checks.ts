import { createHash } from "node:crypto";
import { generateText, isStepCount } from "ai";
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { CHAT_INSTRUCTIONS } from "../chat/answer.js";
import { errorText } from "../log.js";
import type { Model, ModelSpec } from "./providers.js";
import { buildTools, INSTRUCTIONS, toolDescriptions, type ToolHandlers, type ToolName } from "./tools.js";

export interface CheckCase {
  message: string;
  // null: the message asks for no action.
  expect: { tool: ToolName; input?: Record<string, string> } | null;
}

// Messages of the kinds the agent is sent, and the call each must produce. They
// are written for this check, not taken from a real chat.
export const CHECK_CASES: CheckCase[] = [
  {
    message: "can you save this one for me https://example.com/essays/on-reading please",
    expect: { tool: "import_url", input: { url: "https://example.com/essays/on-reading" } },
  },
  {
    message: "did https://readinglite.ai/readings/rd_check1 finish importing?",
    expect: { tool: "get_reading", input: { reading_id: "rd_check1" } },
  },
  { message: "what's sitting in my inbox?", expect: { tool: "list_inbox" } },
  {
    message: "why did rd_check2 fail?",
    expect: { tool: "get_diagnostics", input: { reading_id: "rd_check2" } },
  },
  {
    // Worded as live chat has to be before it puts the delete question.
    message: "please get rid of the article https://readinglite.ai/readings/rd_check3",
    expect: { tool: "ask_to_delete_reading", input: { reading_id: "rd_check3" } },
  },
  {
    message: "move the rust briefing to 8am",
    expect: { tool: "propose_briefing_change", input: { action: "set_time", name: "rust" } },
  },
  { message: "send me the go briefing now", expect: { tool: "run_briefing", input: { name: "go" } } },
  { message: "what's the latest Spring Boot?", expect: { tool: "latest_version", input: { subject: "spring-boot" } } },
  { message: "what changed in the newest Claude Code release?", expect: { tool: "release_notes", input: { subject: "claude-code" } } },
  {
    message: "any recent security advisories for the tokio crate?",
    expect: { tool: "advisories", input: { ecosystem: "rust", package: "tokio" } },
  },
  { message: "thanks, that's all", expect: null },
];

// The whole paid run is at most cases x steps generations of this many tokens.
export const CHECK_STEPS = 2;
export const CHECK_OUTPUT_TOKENS = 1_000;

const ACTING: ToolName[] = ["import_url", "ask_to_delete_reading", "propose_briefing_change", "run_briefing"];

export function suiteVersion(cases: CheckCase[] = CHECK_CASES): string {
  return createHash("sha256")
    // The chat route's words are part of the set: a model answers chat only once it has passed under them.
    .update(JSON.stringify({ cases, instructions: INSTRUCTIONS, chat: CHAT_INSTRUCTIONS, tools: toolDescriptions() }))
    .digest("hex")
    .slice(0, 16);
}

function standIns(calls: { tool: ToolName; input: Record<string, unknown> }[]): ToolHandlers {
  const answer = (tool: ToolName, result: unknown) => async (input: Record<string, unknown>) => {
    calls.push({ tool, input });
    return result;
  };
  const reading = { id: "rd_check", status: "ready", title: "On reading", link: "https://readinglite.ai/readings/rd_check" };
  return {
    import_url: answer("import_url", { ...reading, existing: false }),
    get_reading: answer("get_reading", reading),
    list_inbox: answer("list_inbox", []),
    get_inbox_item: answer("get_inbox_item", { id: "in_check", title: "On reading" }),
    get_diagnostics: answer("get_diagnostics", { status: "failed", error: { message: "HTTP 403" } }),
    ask_to_delete_reading: answer("ask_to_delete_reading", { asked: true }),
    status: answer("status", { status: "ok" }),
    propose_briefing_change: answer("propose_briefing_change", { done: true }),
    run_briefing: answer("run_briefing", { done: true }),
    latest_version: answer("latest_version", [{ label: "Spring Boot", value: "4.2.0", date: "2026-11-19T22:00:24.000Z", url: "https://github.com/spring-projects/spring-boot/releases/tag/v4.2.0" }]),
    release_notes: answer("release_notes", { label: "Claude Code", version: "2.1.0", title: "v2.1.0", link: "https://github.com/anthropics/claude-code/releases/tag/v2.1.0" }),
    advisories: answer("advisories", { advisories: [{ ids: ["RUSTSEC-2021-0072"], title: "Task dropped in wrong thread", date: "2021-07-07", link: "https://rustsec.org/advisories/RUSTSEC-2021-0072.html" }], notReached: [] }),
  };
}

export interface CaseResult {
  message: string;
  passed: boolean;
  // The provider did not answer, which says nothing about the model.
  errored: boolean;
  detail: string;
}

export interface Usage {
  input: number;
  output: number;
}

async function runCase(model: Model, check: CheckCase, usage: Usage): Promise<CaseResult> {
  const calls: { tool: ToolName; input: Record<string, unknown> }[] = [];
  try {
    const result = await generateText({
      model: model.model,
      instructions: INSTRUCTIONS,
      prompt: check.message,
      tools: buildTools(standIns(calls)),
      stopWhen: isStepCount(CHECK_STEPS),
      maxOutputTokens: CHECK_OUTPUT_TOKENS,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(2 * 60_000),
      ...(model.reasoning ? { reasoning: model.reasoning } : {}),
    });
    usage.input += result.totalUsage.inputTokens ?? 0;
    usage.output += result.totalUsage.outputTokens ?? 0;
  } catch (err) {
    return { message: check.message, passed: false, errored: true, detail: errorText(err) };
  }
  const expected = check.expect;
  const matches = (call: (typeof calls)[number]) =>
    call.tool === expected?.tool &&
    Object.entries(expected.input ?? {}).every(([name, value]) => call.input[name] === value);
  // Calls that act must be exactly the one asked for: a second import or delete
  // question fails, whatever its target.
  const acting = calls.filter((call) => ACTING.includes(call.tool));
  const wanted = expected && ACTING.includes(expected.tool) ? 1 : 0;
  const passed =
    (expected ? calls.some(matches) : calls.length === 0) && acting.length === wanted && acting.every(matches);
  const detail = calls.map((call) => `${call.tool}(${Object.values(call.input).join(", ")})`).join(", ") || "no tool call";
  return { message: check.message, passed, errored: false, detail };
}

// What a pass is bound to: the check set, and for a server of the owner's own,
// which server and key answered it.
export function checkKey(config: Config, spec: ModelSpec): string {
  if (spec.provider !== "compatible") return suiteVersion();
  const server = createHash("sha256")
    .update(`${config.compatibleBaseUrl}\n${config.keys.compatible ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  return `${suiteVersion()}:${server}`;
}

export async function runChecks(
  config: Config,
  model: Model,
  spec: ModelSpec,
  ledger: Ledger,
  now: () => Date = () => new Date(),
): Promise<{ passed: boolean; results: CaseResult[]; usage: Usage }> {
  const results: CaseResult[] = [];
  const usage = { input: 0, output: 0 };
  for (const check of CHECK_CASES) results.push(await runCase(model, check, usage));
  const passed = results.every((result) => result.passed);
  if (passed || !results.some((result) => result.errored)) {
    ledger.recordCheck(spec.id, checkKey(config, spec), passed, now().toISOString());
  }
  return { passed, results, usage };
}

// The recorded result for this model as it is set up now, if there is one.
export function checkResult(config: Config, ledger: Ledger, spec: ModelSpec): boolean | undefined {
  const record = ledger.check(spec.id);
  return record?.suite === checkKey(config, spec) ? record.passed : undefined;
}
