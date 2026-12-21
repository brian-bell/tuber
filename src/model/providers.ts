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
const GATEWAY_PROVIDER: Record<string, string> = { google: "google-ai-studio" };

export interface ModelSpec {
  provider: Provider;
  model: string;
  id: string;
}

// A catalog id is company/model. An older setting, company:model with the model's version
// dashed (anthropic:claude-opus-5-5), reads as its catalog id.
export function parseSpec(spec: string): ModelSpec | null {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  const colon = trimmed.indexOf(":");
  const legacy = slash < 0 && colon >= 0;
  const cut = legacy ? colon : slash;
  const provider = (cut < 0 ? trimmed : trimmed.slice(0, cut)).toLowerCase();
  if (!COMPANY.test(provider)) return null;
  let model = cut < 0 ? DEFAULT_MODELS[provider] : trimmed.slice(cut + 1);
  if (legacy && model) model = model.replace(/(?<=\d)-(?=\d)/g, ".");
  if (!model || !MODEL.test(model)) return null;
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
export function gatewayHeaders(config: Config, spec: ModelSpec): Record<string, string> {
  return {
    "cf-aig-gateway-id": config.cloudflare.gatewayId,
    "cf-aig-allowed-providers": GATEWAY_PROVIDER[spec.provider] ?? spec.provider,
    "cf-aig-max-attempts": "1",
    "cf-aig-collect-log-payload": "false",
  };
}

export const gatewayBaseUrl = (accountId: string): string => `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;

export function createModel(config: Config, spec: ModelSpec, fetchImpl?: typeof fetch): Model {
  if (!hasKey(config)) throw new Error("no Cloudflare AI Gateway token is set");
  const provider = createOpenAICompatible({
    name: "cloudflare",
    baseURL: gatewayBaseUrl(config.cloudflare.accountId!),
    apiKey: config.cloudflare.token!,
    headers: gatewayHeaders(config, spec),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { model: provider(spec.id), reasoning: "low" };
}
