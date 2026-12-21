import { parseArgs } from "node:util";
import { ClefError, examples, modelIds } from "./clef.js";
import { heldOut } from "./clef2-cases.js";
import { experiment2, prompts, runSet } from "./clef2.js";

async function main() {
  const { values } = parseArgs({ options: {
    jev: { type: "boolean" }, live: { type: "boolean" }, probe: { type: "boolean" }, json: { type: "boolean" },
    split: { type: "string", default: "all" },
  } });
  if ((values.probe && values.live) || !["all", "development", "holdout"].includes(values.split)) {
    throw new ClefError("Use --probe or --live and --split all|development|holdout.");
  }
  const model = values.jev ? "jev" : "clef";
  const request = values.live || values.probe
    ? experiment2(process.env.CLOUDFLARE_ACCOUNT_ID ?? "", process.env.CLOUDFLARE_API_TOKEN ?? "", fetch, model)
    : undefined;
  const session = values.live && model === "jev" && request
    ? (await import("./jev2-session.js")).jevSession(request) : undefined;
  const predict = session?.predict ?? request;
  try {
    const sets: Record<string, Awaited<ReturnType<typeof runSet>>> = {};
    for (const [name, cases] of Object.entries({ development: examples, holdout: heldOut })) {
      if (values.split !== "all" && values.split !== name) continue;
      if (values.probe) {
        const { rows } = await runSet(cases.slice(0, 1), predict, model);
        console.log(JSON.stringify({ model: modelIds[model], ...rows[0] }, null, 2));
        return;
      }
      if (predict) console.error(`Running ${name} (${cases.length} examples)`);
      const result = await runSet(cases, predict, model);
      sets[name] = result;
      if (!values.json) {
        console.log(name, cases.length, predict ? modelIds[model] : "offline rules only");
        console.table(result.scores.map(({ errors, ...counts }) => counts));
        if (result.latencyMs) console.log("Latency in ms", result.latencyMs);
        for (const score of result.scores.filter(s => s.model === model)) {
          for (const index of score.errors) console.log(score.key, result.rows[index]!.input);
        }
      }
    }
    if (values.json) console.log(JSON.stringify({ experiment: 2, model: predict ? modelIds[model] : "offline", prompts, sets, checkpoint: session?.stats }, null, 2));
  } finally {
    if (session) {
      const { saved, resumed, retries } = session.stats;
      session.close();
      console.error(`Jev 2 checkpoint: ${saved} new, ${resumed} reused, ${retries} retries.`);
    }
  }
}

main().catch(error => {
  console.error(error instanceof ClefError ? error.message : "Experiment failed. Check arguments and run the probe.");
  process.exitCode = 1;
});
