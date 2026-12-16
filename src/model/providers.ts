import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import type { LanguageModel } from "ai";
import { isSecureUrl, type Config } from "../config.js";

export const PROVIDERS = ["anthropic", "openai", "google", "xai", "compatible"] as const;
export type Provider = (typeof PROVIDERS)[number];

const DEFAULT_MODELS: Partial<Record<Provider, string>> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-5.6-terra",
  google: "gemini-3.8-flash",
  xai: "grok-4.7",
};

export interface ModelSpec {
  provider: Provider;
  model: string;
  id: string;
}

export function parseSpec(spec: string): ModelSpec | null {
  const colon = spec.indexOf(":");
  const name = (colon < 0 ? spec : spec.slice(0, colon)).toLowerCase() as Provider;
  if (!PROVIDERS.includes(name)) return null;
  const model = colon < 0 ? DEFAULT_MODELS[name] : spec.slice(colon + 1);
  return model ? { provider: name, model, id: `${name}:${model}` } : null;
}

export function hasKey(config: Config, provider: Provider): boolean {
  // A compatible server on the owner's own network may want no key.
  if (provider === "compatible") return Boolean(config.compatibleBaseUrl);
  return Boolean(config.keys[provider]);
}

export interface Model {
  model: Exclude<LanguageModel, string>;
  // Not every compatible server accepts a reasoning setting.
  reasoning: "low" | undefined;
}

// Each provider is named directly: a bare model string would route through the
// AI SDK's hosted gateway.
export function createModel(config: Config, spec: ModelSpec, fetchImpl?: typeof fetch): Model {
  if (!hasKey(config, spec.provider)) throw new Error(`no key is set for ${spec.provider}`);
  const common = fetchImpl ? { fetch: fetchImpl } : {};
  const apiKey = config.keys[spec.provider]!;
  switch (spec.provider) {
    case "anthropic":
      return { model: createAnthropic({ apiKey, ...common })(spec.model), reasoning: "low" };
    case "openai":
      return { model: createOpenAI({ apiKey, ...common })(spec.model), reasoning: "low" };
    case "google":
      return { model: createGoogle({ apiKey, ...common })(spec.model), reasoning: "low" };
    case "xai":
      return { model: createXai({ apiKey, ...common })(spec.model), reasoning: "low" };
    case "compatible": {
      // Checked here, not at load, so a bad address stops the model and not link imports.
      if (apiKey && !isSecureUrl(config.compatibleBaseUrl!)) {
        throw new Error("TUBER_COMPATIBLE_BASE_URL must be https to carry a key");
      }
      const provider = createOpenAICompatible({
        name: "compatible",
        baseURL: config.compatibleBaseUrl!,
        ...(apiKey ? { apiKey } : {}),
        ...common,
      });
      return { model: provider(spec.model), reasoning: undefined };
    }
  }
}
