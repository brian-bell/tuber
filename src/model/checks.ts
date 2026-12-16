import { createHash } from "node:crypto";
import { generateText, isStepCount } from "ai";
import type { Ledger } from "../ledger.js";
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
    message: "I don't want https://readinglite.ai/readings/rd_check3 any more, get rid of it",
    expect: { tool: "ask_to_delete_reading", input: { reading_id: "rd_check3" } },
  },
  { message: "thanks, that's all", expect: null },
];

const ACTING: ToolName[] = ["import_url", "ask_to_delete_reading"];

export function suiteVersion(cases: CheckCase[] = CHECK_CASES): string {
  return createHash("sha256")
    .update(JSON.stringify({ cases, instructions: INSTRUCTIONS, tools: toolDescriptions() }))
    .digest("hex")
    .slice(0, 16);
}

function standIns(calls: { tool: ToolName; input: Record<string, string> }[]): ToolHandlers {
  const answer = (tool: ToolName, result: unknown) => async (input: Record<string, string>) => {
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
  };
}

export interface CaseResult {
  message: string;
  passed: boolean;
  detail: string;
}

async function runCase(model: Model, check: CheckCase): Promise<CaseResult> {
  const calls: { tool: ToolName; input: Record<string, string> }[] = [];
  try {
    await generateText({
      model: model.model,
      instructions: INSTRUCTIONS,
      prompt: check.message,
      tools: buildTools(standIns(calls)),
      stopWhen: isStepCount(4),
      maxOutputTokens: 16_000,
      abortSignal: AbortSignal.timeout(2 * 60_000),
      ...(model.reasoning ? { reasoning: model.reasoning } : {}),
    });
  } catch (err) {
    return { message: check.message, passed: false, detail: errorText(err) };
  }
  const expected = check.expect;
  const made = expected
    ? calls.some(
        (call) =>
          call.tool === expected.tool &&
          Object.entries(expected.input ?? {}).every(([name, value]) => call.input[name] === value),
      )
    : calls.length === 0;
  const stray = calls.filter((call) => ACTING.includes(call.tool) && call.tool !== expected?.tool);
  const detail = calls.map((call) => `${call.tool}(${Object.values(call.input).join(", ")})`).join(", ") || "no tool call";
  return { message: check.message, passed: made && stray.length === 0, detail };
}

export async function runChecks(
  model: Model,
  spec: ModelSpec,
  ledger: Ledger,
  now: () => Date = () => new Date(),
): Promise<{ passed: boolean; results: CaseResult[] }> {
  const results: CaseResult[] = [];
  for (const check of CHECK_CASES) results.push(await runCase(model, check));
  const passed = results.every((result) => result.passed);
  ledger.recordCheck(spec.id, suiteVersion(), passed, now().toISOString());
  return { passed, results };
}

export function hasPassed(ledger: Ledger, spec: ModelSpec): boolean {
  const record = ledger.check(spec.id);
  return Boolean(record?.passed && record.suite === suiteVersion());
}
