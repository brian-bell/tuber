import { ClefError, evaluate, examples, keys, modelIds, score, workersAI } from "./clef.js";

const args = process.argv.slice(2);
const model = args.includes("--jev") ? "jev" : "clef";
const probe = args.includes("--probe");
const live = probe || args.includes("--live");
if (args.some(arg => !["--live", "--probe", "--json", "--jev"].includes(arg))) {
  console.error("Usage: npm run experiment:clef or experiment:jev -- [--live | --probe] [--json]");
  process.exit(1);
}
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (live && (!account || !token)) {
  console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for --live or --probe.");
  process.exit(1);
}

try {
  const predict = live ? workersAI(account!, token!, fetch, model) : undefined;
  if (probe) {
    const [row] = await evaluate(examples.slice(0, 1), predict);
    console.log(JSON.stringify({ ok: true, model: modelIds[model], ms: row!.ms, probabilities: row!.probabilities }));
  } else {
    const rows = await evaluate(examples, predict);
    const scores = keys.flatMap(key => {
      const thresholds = key === "acts" ? [0.5, 0.9, 0.98] : [0.5];
      return [
        { key, model: "rules", ...score(rows, key) },
        ...live ? thresholds.map(t => ({ key, model: `${modelIds[model]} >= ${t}`, ...score(rows, key, t) })) : [],
      ];
    });
    const times = rows.map(row => row.ms ?? 0).sort((a, b) => a - b);
    const latencyMs = live ? { median: times[Math.ceil(times.length / 2) - 1], p95: times[Math.ceil(times.length * 0.95) - 1] } : undefined;
    if (args.includes("--json")) console.log(JSON.stringify({ experiment: 1, model: live ? modelIds[model] : "offline", scores, latencyMs, rows }, null, 2));
    else {
      console.log(rows.length, "examples", live ? modelIds[model] : "offline baseline only");
      console.table(scores.map(({ errors, ...counts }) => counts));
      if (latencyMs) console.log("Request latency (ms)", latencyMs);
      for (const s of scores) for (const message of s.errors) console.log(s.model, s.key, message);
    }
  }
} catch (error) {
  // Never echo provider bodies, headers or network exceptions.
  const status = error instanceof ClefError ? error.message : "Unexpected internal error.";
  console.error("Experiment stopped without a complete score.", status);
  process.exitCode = 1;
}
