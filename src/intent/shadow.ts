import { createHash } from "node:crypto";
import { z } from "zod";
import { log, redact, registerSecret } from "../log.js";
import { privateMessageReason } from "../research/query.js";
import { modelIds, RateLimitError } from "./client.js";
import { experiment2, prompts, type Answers } from "./questions.js";
import { features, policySchema, predict, shadowPolicy, signals, type Decisions } from "./policy.js";

export const routes = z.enum(["tools", "last30", "lookup", "chat"]);
export type Route = z.infer<typeof routes>;
export function route(d: Decisions): Route {
  return d.last30 ? "last30" : d.operational ? "tools" : d.research ? "lookup" : "chat";
}
export const version = createHash("sha256").update(JSON.stringify([modelIds.jev, prompts, String(features)])).digest("hex").slice(0, 16);
export const prefix = "tuber_shadow ";
export const observation = z.object({
  version: z.literal(version), update: z.number().int(), actual: routes, predicted: routes,
  policy: z.string().regex(/^[a-f0-9]{16}$/), signals, ms: z.number().int().nonnegative(),
  acts: z.boolean(), rulesAct: z.boolean(),
});

// A single, short, independent request after delivery. No backlog, retries,
// permission to execute, history, stored names, identifiers or raw text in logs.
export class JevShadow {
  private readonly policyId: string;
  private active?: AbortController;
  private next = 0;
  private closed = false;
  constructor(private readonly classify: (message: string, replying: boolean, signal: AbortSignal) =>
    Promise<Answers>, private readonly write = log, private readonly policy = shadowPolicy) {
    this.policyId = createHash("sha256").update(JSON.stringify([policy, String(predict)])).digest("hex").slice(0, 16);
  }

  reset() {
    this.active?.abort();
    this.active = undefined;
  }
  close() {
    this.closed = true;
    this.reset();
  }
  observe(update: number, message: string, replying: boolean, actual: Route, rulesAct: boolean) {
    if (this.closed) return;
    if (!message || message.length > 500 || /[\r\n]|^\/|^(?:yes|no)[.!]*$|\b(?:rd|in|msg|ch)_\w+|@/i.test(message) ||
        privateMessageReason(message) || redact(message) !== message) return;
    if (this.active || Date.now() < this.next) return;
    const controller = this.active = new AbortController();
    // Schedule outside the owner's command and never wait for a result in the bot.
    setImmediate(() => {
      if (controller.signal.aborted) return;
      this.next = Date.now() + 350;
      const start = performance.now();
      const timer = setTimeout(() => controller.abort(), 5000);
      timer.unref();
      const run = async () => {
        try {
          const answers = await this.classify(message, replying, controller.signal);
          if (controller.signal.aborted) return;
          const sample = features(answers, { message });
          const decision = predict(sample, this.policy);
          this.write(prefix + JSON.stringify(observation.parse({
            version, policy: this.policyId, update, actual, predicted: route(decision), signals: sample,
            ms: Math.round(performance.now() - start), acts: decision.acts, rulesAct,
          })));
        } catch (error) {
          if (this.active !== controller) return;
          if (error instanceof RateLimitError) this.next = Date.now() + 60_000;
          this.write(prefix + JSON.stringify({ version, update, error: controller.signal.aborted ? "timeout" :
            error instanceof RateLimitError ? "rate_limit" : "failed" }));
        } finally {
          clearTimeout(timer);
          if (this.active === controller) this.active = undefined;
        }
      };
      void run().catch(() => {});
    });
  }
}

export function shadowFromEnv(env: NodeJS.ProcessEnv, send = fetch): JevShadow | undefined {
  if (env.TUBER_JEV_SHADOW !== "on" || env.TUBER_TRIAL) return;
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const token = env.CLOUDFLARE_API_TOKEN?.trim() ?? "";
  registerSecret(token);
  if (!/^[a-f0-9]{32}$/i.test(account) || !/^[!-~]+$/.test(token)) {
    log("Jev shadow disabled. Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.");
    return;
  }
  let policy = shadowPolicy;
  if (env.TUBER_JEV_SHADOW_POLICY !== undefined) {
    try { policy = policySchema.parse(JSON.parse(env.TUBER_JEV_SHADOW_POLICY)); }
    catch { log("Jev shadow disabled. Invalid TUBER_JEV_SHADOW_POLICY."); return; }
  }
  return new JevShadow((message, replying, signal) => {
    const request = experiment2(account, token, (url, init) => send(url, { ...init, signal }), "jev");
    return request({ message, replying });
  }, log, policy);
}
