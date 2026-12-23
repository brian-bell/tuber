import { createModels, createProvider, type Api, type AssistantMessageEventStream, type Model as PiModel, type Models, type SimpleStreamOptions, type StreamOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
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

// What a caller holds: pi's registry with Tuber's one provider in it, and the definition of the model
// it asks. A caller that needs a different output limit asks for a copy of the client with that limit.
export interface ModelClient {
  models: Models;
  definition: PiModel<Api>;
  capped(maxTokens: number): ModelClient;
  // The same client, telling `watch` when each request starts and when its reply has ended or failed.
  watched(watch: Watch): ModelClient;
}

export interface Watch {
  start(): void;
  end(): void;
}

export interface Model {
  model: ModelClient;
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
// retired model's successor. The model is read from the response headers before any word of the reply
// is read, and a refused reply is cancelled unread, so none of it reaches a caller or a file.
function guardedFetch(hooks: AutoHooks, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const checked = hooks.checked();
    if (checked.length === 0) throw new Error("not sent: no model in the Auto Router pool has passed its check");
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(autoHeaders(checked, hooks.session()))) headers.set(name, value);
    const response = await send(input, { ...init, headers });
    const routed = response.headers.get("cf-aig-routed-model");
    if (response.ok) hooks.answered(routed);
    if (routed && checked.some((spec) => spec.id.toLowerCase() === routed.toLowerCase())) return response;
    // An error body is words too: only a checked model's may reach the client. An error from the gateway
    // itself is reported as its status alone, so a caller can tell a passing fault from a permanent one.
    await response.body?.cancel();
    if (routed) throw new Error(`not used: ${routed} answered, which has not passed its check`);
    if (!response.ok) throw new Error(`${response.status} the gateway did not answer (its reply was not read)`);
    throw new Error("not used: Cloudflare did not say which model answered");
  };
}

// What carries a request, as the check set sees it: a pass recorded through another client proves nothing
// about a streamed reply through this one, so a change to any of these is a change to the check set.
export const CLIENT = {
  library: "@earendil-works/pi-ai 1.11.0",
  api: "openai-completions",
  streamed: true,
  compat: { maxTokensField: "max_tokens", supportsReasoningEffort: true, supportsStore: false, supportsDeveloperRole: false },
  thinking: "low",
  attempts: 1,
  sentHeaders: "accept, content-type, cf-aig-*, bearer of the gateway token",
  userAgent: "tuber",
} as const;

// What leaves is what Tuber names, built here and not filtered from what pi's client offers: the bearer of
// its own gateway token, its user agent, the body's type, the stream and the gateway headers for this setting.
// pi's client adds x-stainless headers and takes the organization, project and custom headers of its
// environment, a cf-aig directive among them; none of those is sent. An Auto Router request gets its own
// cf-aig headers from the guard, which sits closer to the network.
function clientless(send: typeof fetch, token: string, gateway: Record<string, string>): typeof fetch {
  return async (input, init) => {
    const given = new Headers(init?.headers);
    const headers = new Headers(gateway);
    for (const name of ["accept", "content-type"]) {
      const value = given.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("authorization", `Bearer ${token}`);
    headers.set("user-agent", CLIENT.userAgent);
    return send(input, { ...init, headers });
  };
}

// The body fields pi's client sends for this provider are fixed by the model definition's compat: the
// chat-completions client sends max_tokens and reasoning_effort, never store or the developer role.
function definitionOf(id: string, baseUrl: string, maxTokens: number): PiModel<Api> {
  return {
    id,
    name: id,
    api: CLIENT.api,
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens,
    compat: { ...CLIENT.compat },
  } as PiModel<Api>;
}

const PROVIDER_ID = "tuber";

function clientFor(config: Config, spec: ModelSpec, send: typeof fetch, maxTokens: number, watch?: Watch): ModelClient {
  const baseUrl = gatewayBaseUrl(config.cloudflare.accountId!);
  const definition = definitionOf(spec.auto ? AUTO_MODEL : spec.id, baseUrl, maxTokens);
  const base = openAICompletionsApi();
  // Every request is made once, through Tuber's fetch, which decides the headers that leave.
  const rules = (options: StreamOptions | undefined) => ({ ...options, maxRetries: CLIENT.attempts - 1, fetch: send });
  const models = createModels({ identity: { attribution: null, userAgent: { custom: CLIENT.userAgent } } });
  models.setProvider(
    createProvider({
      id: PROVIDER_ID,
      auth: { apiKey: { name: "gateway token", resolve: async () => ({ auth: { apiKey: config.cloudflare.token! } }) } },
      models: [definition],
      api: {
        stream: (model, context, options) => watching(watch, base.stream(model, context, rules(options) as StreamOptions)),
        streamSimple: (model, context, options) => watching(watch, base.streamSimple(model, context, rules(options) as SimpleStreamOptions)),
      },
    }),
  );
  return { models, definition, capped: (limit) => clientFor(config, spec, send, limit, watch), watched: (next) => clientFor(config, spec, send, maxTokens, next) };
}

function watching(watch: Watch | undefined, stream: AssistantMessageEventStream): AssistantMessageEventStream {
  if (!watch) return stream;
  watch.start();
  void stream.result().then(watch.end, watch.end);
  return stream;
}

// The output limit of a model definition when the caller sets none: the largest any call site uses.
const DEFAULT_OUTPUT_TOKENS = 4_096;

export function createModel(config: Config, spec: ModelSpec, fetchImpl?: typeof fetch, auto?: AutoHooks): Model {
  if (!hasKey(config)) throw new Error("no Cloudflare AI Gateway token is set");
  if (spec.auto && config.trial) throw new Error("Auto Router is not used in a paid trial");
  if (spec.auto && !auto) throw new Error("Auto Router needs its pool and session");
  const guarded = spec.auto && auto ? guardedFetch(auto, fetchImpl ?? fetch) : (fetchImpl ?? fetch);
  const send = clientless(guarded, config.cloudflare.token!, gatewayHeaders(config, spec));
  return { model: clientFor(config, spec, send, DEFAULT_OUTPUT_TOKENS), reasoning: "low" };
}
