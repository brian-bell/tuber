import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { Config } from "../config.js";

// A provider is the company that makes the model: the part of a Cloudflare catalog id before
// the slash. Every request goes through one Cloudflare AI Gateway, never to the company itself.
export type Provider = string;

const COMPANY = /^[a-z0-9][a-z0-9-]*$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._@/-]*$/;

// Each company's own default, for a setting that names only the company.
const DEFAULT_MODELS: Record<string, string> = {
  anthropic: "claude-opus-5.5",
  openai: "gpt-5.6-terra",
  google: "gemini-3.8-flash",
  xai: "grok-4.7",
};
// The companies offered by name alone, in the order status lists them.
export const PROVIDERS = Object.keys(DEFAULT_MODELS);

// How the gateway names a company in cf-aig-allowed-providers when it differs from the
// company in the catalog id.
const GATEWAY_PROVIDER: Record<string, string> = { google: "google-ai-studio", "deepseek-ai": "workers-ai" };
const gatewayProvider = (company: string): string => (Object.hasOwn(GATEWAY_PROVIDER, company) ? GATEWAY_PROVIDER[company]! : company);

// The models Cloudflare's Auto Router picks from, as its docs list them (read 2026-12-20), by company.
// Auto Router may change its own pool; Tuber sends only the members that passed its check, so a new
// model joins here and then through `tuber-run check`, never by Cloudflare's say.
export const AUTO_POOL: Record<string, string[]> = {
  anthropic: ["claude-haiku-5.5", "claude-sonnet-5.5", "claude-opus-5.5"],
  "deepseek-ai": ["deepseek-v4.1-flash-1017"],
  google: ["gemini-4-neon"],
  openai: ["gpt-6-luna", "gpt-6.2-sol"],
  xai: ["grok-4.7"],
};

// What the gateway is asked for when a setting is Auto Router.
export const AUTO_MODEL = "cloudflare/auto";
// The setting that lets Auto Router pick among every company's checked models.
export const ANY_COMPANY = "any";

export interface ModelSpec {
  provider: Provider;
  model: string;
  id: string;
  // Auto Router: `company/auto` picks among that company's checked pool, `auto` among every company's.
  auto?: true;
}

// The pool a setting names, each member a spec of its own to be checked alone.
export function poolOf(spec: ModelSpec): ModelSpec[] {
  const companies = spec.provider === ANY_COMPANY ? Object.keys(AUTO_POOL) : [spec.provider];
  return companies.flatMap((company) => (Object.hasOwn(AUTO_POOL, company) ? AUTO_POOL[company]! : []).map((model) => ({ provider: company, model, id: `${company}/${model}` })));
}

// A catalog id is company/model. An older setting, company:model with the model's version
// dashed (anthropic:claude-opus-5-5), reads as its catalog id.
export function parseSpec(spec: string): ModelSpec | null {
  const trimmed = spec.trim();
  if (trimmed.toLowerCase() === "auto") return { provider: ANY_COMPANY, model: "auto", id: "auto", auto: true };
  const slash = trimmed.indexOf("/");
  const colon = trimmed.indexOf(":");
  const legacy = slash < 0 && colon >= 0;
  const cut = legacy ? colon : slash;
  const provider = (cut < 0 ? trimmed : trimmed.slice(0, cut)).toLowerCase();
  if (!COMPANY.test(provider)) return null;
  let model = cut < 0 ? (Object.hasOwn(DEFAULT_MODELS, provider) ? DEFAULT_MODELS[provider] : undefined) : trimmed.slice(cut + 1);
  if (legacy && model) model = model.replace(/(?<=\d)-(?=\d)/g, ".");
  if (!model || !MODEL.test(model)) return null;
  if (model === "auto") return Object.hasOwn(AUTO_POOL, provider) ? { provider, model, id: `${provider}/auto`, auto: true } : null;
  return { provider, model, id: `${provider}/${model}` };
}

export function hasKey(config: Config): boolean {
  const { accountId, token } = config.cloudflare;
  return Boolean(accountId && token);
}

export interface Model {
  model: Exclude<LanguageModel, string>;
  reasoning: "low";
}

// Sent on every model request: where it goes, and what the gateway may and may not do with it.
// One attempt, so a failure is the model's own and no host of another company answers in its place;
// no log of the words, so the gateway keeps the model, tokens, cost and time and not the message.
// Auto Router's own headers, which name its pool and session, are added per request by createModel.
export function gatewayHeaders(config: Config, spec: ModelSpec): Record<string, string> {
  return {
    "cf-aig-gateway-id": config.cloudflare.gatewayId,
    ...(spec.auto ? {} : { "cf-aig-allowed-providers": gatewayProvider(spec.provider) }),
    "cf-aig-max-attempts": "1",
    "cf-aig-collect-log-payload": "false",
  };
}

export const gatewayBaseUrl = (accountId: string): string => `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;

// What an Auto Router setting needs from its owner's state: the pool members that passed their
// check, the random id of the conversation held now, and where to say which model answered.
export interface AutoHooks {
  checked(): ModelSpec[];
  session(): string;
  answered(model: string | null): void;
}

// The headers an Auto Router request adds: only checked models may be picked, only their companies
// may carry it, and one session id keeps a conversation's turns on one model for the cache.
export function autoHeaders(checked: ModelSpec[], session: string): Record<string, string> {
  return {
    "cf-aig-allowed-models": checked.map((spec) => spec.id).join(","),
    "cf-aig-allowed-providers": [...new Set(checked.map((spec) => gatewayProvider(spec.provider)))].join(","),
    "cf-aig-session-id": session,
  };
}

// Cloudflare may serve a request with a model that did not pass Tuber's check: a fallback, or a
// retired model's successor. Its reply is not used, and the error says which model answered.
function guardedFetch(hooks: AutoHooks, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const checked = hooks.checked();
    if (checked.length === 0) throw new Error("not sent: no model in the Auto Router pool has passed its check");
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(autoHeaders(checked, hooks.session()))) headers.set(name, value);
    const response = await send(input, { ...init, headers });
    if (!response.ok) return response;
    const routed = response.headers.get("cf-aig-routed-model");
    hooks.answered(routed);
    if (!routed || !checked.some((spec) => spec.id.toLowerCase() === routed.toLowerCase())) {
      await response.body?.cancel();
      throw new Error(`not used: ${routed ? `${routed} answered, which has not passed its check` : "Cloudflare did not say which model answered"}`);
    }
    return response;
  };
}

export function createModel(config: Config, spec: ModelSpec, fetchImpl?: typeof fetch, auto?: AutoHooks): Model {
  if (!hasKey(config)) throw new Error("no Cloudflare AI Gateway token is set");
  if (spec.auto && config.trial) throw new Error("Auto Router is not used in a paid trial");
  if (spec.auto && !auto) throw new Error("Auto Router needs its pool and session");
  const send = spec.auto && auto ? guardedFetch(auto, fetchImpl ?? fetch) : fetchImpl;
  const provider = createOpenAICompatible({
    name: "cloudflare",
    baseURL: gatewayBaseUrl(config.cloudflare.accountId!),
    apiKey: config.cloudflare.token!,
    headers: gatewayHeaders(config, spec),
    ...(send ? { fetch: send } : {}),
  });
  return { model: provider(spec.auto ? AUTO_MODEL : spec.id), reasoning: "low" };
}
