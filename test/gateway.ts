// What Cloudflare's gateway sends back for a streamed chat-completions request, as a recorded stream:
// server-sent events, a final chunk with the finish reason and the token counts, then [DONE]. The
// stand-ins of the gateway tests answer with it, because pi's client always streams.
const chunk = (model: string, delta: object, finish: string | null, extra: object = {}) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1,
  model,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

export function streamedReply(text: string, options: { routed?: string | null; model?: string; status?: number; finish?: string; usage?: { prompt_tokens: number; completion_tokens: number; cached?: number } } = {}): Response {
  const model = options.model ?? options.routed ?? "unknown";
  const events = [
    chunk(model, { role: "assistant", content: "" }, null),
    chunk(model, { content: text }, null),
    chunk(model, {}, options.finish ?? "stop", {
      usage: {
        prompt_tokens: options.usage?.prompt_tokens ?? 1,
        completion_tokens: options.usage?.completion_tokens ?? 1,
        total_tokens: (options.usage?.prompt_tokens ?? 1) + (options.usage?.completion_tokens ?? 1),
        ...(options.usage?.cached ? { prompt_tokens_details: { cached_tokens: options.usage.cached } } : {}),
      },
    }),
    "[DONE]",
  ];
  const body = events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
  return new Response(body, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(options.routed ? { "cf-aig-routed-model": options.routed } : {}) },
  });
}

export function refusal(): Response {
  return Response.json({ error: { message: "no", type: "invalid_request_error" } }, { status: 400 });
}
