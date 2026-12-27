import { createHash } from "node:crypto";
import { env } from "../../packages/shared/env.ts";
import { providers, type Model } from "../../packages/shared/models.ts";

export type Kind = "rate_limited" | "server_error" | "timeout" | "network" | "bad_request" | "auth" | "cancelled";
export class ProviderError extends Error {
  kind: Kind; status: number; retryAfterMs: number;
  constructor(kind: Kind, message: string, status = 0, retryAfterMs = 0) { super(message); this.kind = kind; this.status = status; this.retryAfterMs = retryAfterMs; }
}
export type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };
export type ChatRequest = Record<string, any> & { messages: any[] };

const PASS = ["temperature", "top_p", "stop", "n", "seed", "presence_penalty", "frequency_penalty", "tools", "tool_choice", "parallel_tool_calls", "response_format"];
const GEMINI_DROPS = new Set(["seed", "presence_penalty", "frequency_penalty", "parallel_tool_calls"]);
const REASONING_HEADROOM = 512;

/** Same wire format everywhere, but each provider has quirks. They all live here. */
export function buildBody(m: Model, req: ChatRequest, stream: boolean) {
  const body: Record<string, any> = { model: m.upstream, stream };
  for (const k of PASS) if (req[k] !== undefined && !(m.provider === "gemini" && GEMINI_DROPS.has(k))) body[k] = req[k];
  if (m.provider === "mistral" && body.seed !== undefined) { body.random_seed = body.seed; delete body.seed; }
  // Without headroom, a reasoning model can spend a small max_tokens entirely on hidden thinking and return nothing.
  const max = req.max_completion_tokens ?? req.max_tokens;
  if (max != null) body.max_tokens = m.reasoning ? max + REASONING_HEADROOM : max;
  if (m.reasoning) body.reasoning_effort = req.reasoning_effort ?? "low";
  if (stream && m.provider !== "mistral") body.stream_options = { include_usage: true };
  body.messages = req.messages.map((msg) => cleanMessage(m, msg));
  return body;
}
function cleanMessage(m: Model, msg: any) {
  const out: any = { role: msg.role === "developer" ? "system" : msg.role, content: msg.content ?? (msg.tool_calls ? null : "") };
  // Mistral only accepts 9-character tool-call ids; a conversation may have started on another provider.
  const id = (x: string) => (m.provider === "mistral" && !/^[a-zA-Z0-9]{9}$/.test(x) ? createHash("sha256").update(x).digest("hex").slice(0, 9) : x);
  if (msg.name && m.provider !== "gemini") out.name = msg.name;
  if (msg.tool_call_id) out.tool_call_id = id(msg.tool_call_id);
  if (msg.tool_calls) out.tool_calls = msg.tool_calls.map((t: any, i: number) => ({
    id: id(t.id), type: "function", function: { name: t.function?.name, arguments: t.function?.arguments ?? "{}" },
    // Gemini wants its own thought signature back. Turns made by another provider have none, so use Google's documented placeholder.
    ...(m.provider === "gemini" ? { extra_content: t.extra_content ?? (i === 0 ? { google: { thought_signature: "skip_thought_signature_validator" } } : undefined) } : {}),
  }));
  return out;
}

function classify(status: number, text: string, retryAfter: string | null): ProviderError {
  let msg = text;
  try { const j = JSON.parse(text); msg = (Array.isArray(j) ? j[0] : j)?.error?.message ?? j?.message ?? text; } catch {}
  msg = String(msg).slice(0, 300);
  if (status === 429) return new ProviderError("rate_limited", msg, status, Math.min((Number(retryAfter) || 10) * 1000, 60_000));
  if (status >= 500 || status === 408) return new ProviderError("server_error", msg, status);
  if ([401, 402, 403, 404].includes(status)) return new ProviderError("auth", msg, status);
  return new ProviderError("bad_request", msg, status);
}

/** Yields each parsed `data:` event of an SSE body. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const part of body as any) {
    buf += decoder.decode(part, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + (buf[i] === "\r" ? 2 : 1));
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      if (data) yield JSON.parse(data);
    }
  }
}

export type CallResult = { json?: any; head?: any[]; rest?: AsyncGenerator<any>; ttfbMs: number };

/**
 * One attempt against one model. For streams we wait for the first useful chunk before returning:
 * until then nothing has been sent to the client, so the router can still fall back safely.
 */
export async function callProvider(m: Model, req: ChatRequest, stream: boolean, client: AbortSignal): Promise<CallResult> {
  const p = providers.get(m.provider)!;
  const t0 = performance.now();
  const timer = new AbortController();
  const arm = () => setTimeout(() => timer.abort(), env.providerTimeoutMs);
  let timeout = arm();
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST", signal: AbortSignal.any([client, timer.signal]),
      headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` }, body: JSON.stringify(buildBody(m, req, stream)),
    });
    if (!res.ok) throw classify(res.status, await res.text(), res.headers.get("retry-after"));
    if (!stream) {
      const json: any = await res.json();
      if (!json?.choices?.length) throw new ProviderError("server_error", "Provider returned no choices", 502);
      return { json, ttfbMs: performance.now() - t0 };
    }
    const events = sseEvents(res.body!);
    const head: any[] = [];
    for (;;) {
      const { value, done } = await events.next();
      if (done) { if (!head.length) throw new ProviderError("server_error", "Provider closed an empty stream", 502); break; }
      if (value.error) throw new ProviderError("server_error", String(value.error.message ?? "stream error").slice(0, 300), 502);
      head.push(value);
      const c = value.choices?.[0];
      if (c?.delta?.content || c?.delta?.tool_calls?.length || c?.finish_reason) break;
    }
    const ttfbMs = performance.now() - t0;
    clearTimeout(timeout);
    // From here the timeout guards against a stall between chunks instead of the total length.
    const rest = (async function* () {
      timeout = arm();
      try { for await (const e of events) { clearTimeout(timeout); yield e; timeout = arm(); } } finally { clearTimeout(timeout); }
    })();
    return { head, rest, ttfbMs };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (client.aborted) throw new ProviderError("cancelled", "Client disconnected");
    if (timer.signal.aborted) throw new ProviderError("timeout", `No response within ${env.providerTimeoutMs}ms`);
    throw new ProviderError("network", e.cause?.code ?? e.message);
  } finally { clearTimeout(timeout); }
}
