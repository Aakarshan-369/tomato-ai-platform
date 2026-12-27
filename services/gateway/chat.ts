import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { costMicroInr, estimateTokens, type Model } from "../../packages/shared/models.ts";
import { STREAM_JOBS } from "../../packages/shared/redis.ts";
import { newId } from "../../packages/shared/util.ts";
import { authenticate, loadPrompt, renderPrompt, type Principal } from "./auth.ts";
import { lookup, store, type Lookup } from "./cache.ts";
import { ApiError } from "./errors.ts";
import { admit, settle, type Ticket } from "./limits.ts";
import { redactMaybeJson, redactMessages, textOf, type PiiCounts } from "./pii.ts";
import { ProviderError, type ChatRequest, type Usage } from "./providers.ts";
import { execute, makePlan, parseChaos, type Attempt, type Plan } from "./router.ts";
import { jsonContract } from "./schema.ts";
import { checkTopics } from "./topics.ts";
import { emitTrace } from "./trace.ts";

const header = (req: FastifyRequest, name: string) => { const v = req.headers[name]; return typeof v === "string" && v ? v : undefined; };

/** One request, start to finish. The order of the steps is the design; ARCHITECTURE.md walks through it. */
export async function chat(req: FastifyRequest, reply: FastifyReply, redis: Redis) {
  const t0 = performance.now();
  const id = newId("req");
  const spans: { name: string; ms: number }[] = [];
  const attempts: Attempt[] = [];
  const guard: Record<string, any> = {};
  const abort = new AbortController();
  reply.raw.on("close", () => { if (!reply.raw.writableFinished) abort.abort(); });

  // Totals across every provider call this request makes: topic classifier, answer, and schema repair.
  let cost = 0, inTok = 0, outTok = 0, extraTokens = 0, estimated = false, providerMs = 0, ttfb = 0;
  let who: Principal | undefined, ticket: Ticket | undefined, plan: Plan | undefined, model: Model | undefined, look: Lookup = { status: "bypass" };
  let status = 200, code: string | undefined, output = "", input = "", promptInfo: { name: string; version: number } | undefined, body: any = {};

  const span = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => { const t = performance.now(); try { return await fn(); } finally { spans.push({ name, ms: +(performance.now() - t).toFixed(2) }); } };
  const bill = (m: Model, u: Partial<Usage> | undefined, sent: ChatRequest, text: string) => {
    if (!u?.total_tokens && !u?.completion_tokens) { estimated = true; u = { prompt_tokens: estimateTokens(JSON.stringify(sent.messages)), completion_tokens: estimateTokens(text) }; }
    // total - prompt also counts thinking tokens that some providers leave out of completion_tokens but do charge for.
    const p = u.prompt_tokens ?? 0, c = Math.max(u.completion_tokens ?? 0, (u.total_tokens ?? 0) - p);
    inTok += p; outTok += c; cost += costMicroInr(m, p, c);
  };
  const usage = (): Usage => ({ prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok });

  try {
    who = await span("auth", () => authenticate(req.headers));
    const team = who;
    body = req.body ?? {};
    const chaos = parseChaos(req.headers["x-tomato-chaos"]);

    // 1. Prompt registry: `prompt: {name, version?, variables}` is resolved to a system message here, so promoting needs no deploy.
    let messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    if (body.prompt?.name) {
      const p = await span("prompt", () => loadPrompt(team.teamId, String(body.prompt.name), body.prompt.version));
      promptInfo = { name: p.name, version: p.version };
      const text = renderPrompt(p, body.prompt.variables);
      messages = messages.length ? [{ role: "system", content: text }, ...messages] : [{ role: "user", content: text }];
    }
    if (!messages.length) throw new ApiError(400, "invalid_messages", "`messages` must be a non-empty array");
    for (const m of messages) if (!m || !["system", "developer", "user", "assistant", "tool"].includes(m.role)) throw new ApiError(400, "invalid_messages", "Each message needs a valid `role`");
    const contract = body.tools?.length ? null : jsonContract(body.response_format);
    const stickyId = String(header(req, "x-tomato-session") ?? body.user ?? id);
    plan = makePlan(who, String(body.model ?? "auto"), header(req, "x-tomato-route"), stickyId, header(req, "x-tomato-no-fallback") === "true");

    // 2. Rate limit and budget, checked together atomically. The expected cost is reserved until the real one is known.
    const max = body.max_completion_tokens ?? body.max_tokens ?? 800;
    ticket = await span("limits", () => admit(redis, team, id, costMicroInr(plan!.candidates[0], estimateTokens(JSON.stringify(messages)), Number(max) || 800)));

    // 3. Guardrails on the way in. From here on only redacted text exists.
    const pii: PiiCounts = {};
    const clean: ChatRequest = { ...body, route: plan.route, messages: await span("pii", () => redactMessages(messages, pii)) };
    const piiFound = Object.keys(pii).length > 0;
    if (piiFound) guard.pii = pii;
    input = textOf(clean.messages.findLast((m) => m.role === "user")) || textOf(clean.messages.at(-1));
    const topics = who.settings.blocked_topics ?? [];
    if (topics.length) {
      const userText = clean.messages.filter((m) => m.role === "user").map(textOf).join("\n");
      const t = performance.now();
      const v = await span("topics", () => checkTopics(redis, team.teamId, userText, topics, chaos.failProviders, abort.signal));
      if (v.method === "classifier") providerMs += performance.now() - t;
      cost += v.cost; extraTokens += v.tokens;
      guard.topic = { method: v.method, blocked: v.blocked, topic: v.topic, error: v.error };
      if (v.blocked) throw new ApiError(400, "blocked_topic", `This team's policy blocks the topic "${v.topic}".`, "content_policy_violation");
    }

    // 4. Semantic cache.
    const noCache = header(req, "x-tomato-cache") === "bypass" || !!plan.abVariant || chaos.failProviders.size > 0 || chaos.malformedJson;   // a failure test must exercise the providers
    look = await span("cache", () => lookup(redis, team, clean, piiFound, noCache));
    const headers = (m?: string): Record<string, string> => ({
      "x-request-id": id, "x-tomato-cache": look.status, "x-tomato-route": plan!.route, "x-tomato-policy": plan!.policy,
      ...(m ? { "x-tomato-model": m, "x-tomato-provider": look.entry ? "cache" : m.split("/")[0] } : {}), "x-tomato-attempts": String(attempts.length),
      "x-tomato-fallback": String(attempts.length > 1 && attempts.some((a) => a.model !== m)),
      ...(look.similarity ? { "x-tomato-cache-similarity": look.similarity.toFixed(4) } : {}),
      ...(ticket?.remaining != null ? { "x-ratelimit-limit-requests": String(team.rpm), "x-ratelimit-remaining-requests": String(ticket.remaining) } : {}),
    });
    const created = Math.floor(Date.now() / 1000);
    const wantsUsage = !!body.stream_options?.include_usage;
    const chunk = (m: string, choices: any[], u?: Usage) => `data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: "chat.completion.chunk", created, model: m, choices, ...(u ? { usage: u } : wantsUsage ? { usage: null } : {}) })}\n\n`;
    const openStream = (m: string) => {
      reply.hijack();
      reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no", ...headers(m) });
      ttfb = performance.now() - t0;
    };
    /** Sends a finished answer in the format the client asked for. Used by cache hits and schema-checked answers. */
    const sendWhole = (m: string, message: any, finish: string, u: Usage) => {
      if (!body.stream) {
        ttfb = performance.now() - t0;
        return reply.headers(headers(m)).send({ id: `chatcmpl-${id}`, object: "chat.completion", created, model: m, choices: [{ index: 0, message, finish_reason: finish, logprobs: null }], usage: u });
      }
      openStream(m);
      const parts: string[] = message.content?.match(/[\s\S]{1,40}/g) ?? [];
      reply.raw.write(chunk(m, [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]));
      for (const c of parts) reply.raw.write(chunk(m, [{ index: 0, delta: { content: c }, finish_reason: null }]));
      reply.raw.write(chunk(m, [{ index: 0, delta: {}, finish_reason: finish }]));
      if (wantsUsage) reply.raw.write(chunk(m, [], u));
      reply.raw.end("data: [DONE]\n\n");
    };

    if (look.entry) {
      output = look.entry.content;
      const hit = contract?.check(output);
      if (!hit?.error) { sendWhole(look.entry.model, { role: "assistant", content: output }, "stop", look.entry.usage); return; }
      look = { ...look, status: "miss", entry: undefined, reason: "cached answer failed the schema" };
    }

    // 5. Provider call, with routing, retries, fallback and circuit breaking inside execute().
    const send = clean;
    if (contract) {
      send.messages = [{ role: "system", content: `Answer with one JSON value only, no prose and no code fences. It must satisfy this JSON Schema:\n${JSON.stringify(contract.schema)}` }, ...clean.messages];
      send.response_format = contract.schema.type === "object" ? { type: "json_object" } : undefined;
    }
    const run = async (r: ChatRequest, stream: boolean) => { const t = performance.now(); try { return await execute(plan!, r, stream, { chaos, teamId: team.teamId, signal: abort.signal, attempts }); } finally { providerMs += performance.now() - t; } };

    if (body.stream && !contract) {
      const got = await span("provider", () => run(send, true));
      model = got.model;
      openStream(model.id);
      let raw: any, sawTools = false;
      const forward = (ev: any) => {
        if (ev.usage ?? ev.x_groq?.usage) raw = ev.usage ?? ev.x_groq.usage;    // the last one wins: some providers report running totals
        const choices = (ev.choices ?? []).map((c: any) => {
          const delta: any = {};
          if (c.delta?.role) delta.role = c.delta.role;
          if (typeof c.delta?.content === "string") { delta.content = c.delta.content; if (!c.index) output += c.delta.content; }
          if (c.delta?.tool_calls) { sawTools = true; delta.tool_calls = c.delta.tool_calls.map((x: any, i: number) => ({ ...x, index: x.index ?? i })); output += c.delta.tool_calls.map((x: any) => `${x.function?.name ?? ""}${x.function?.arguments ?? ""}`).join(""); }
          return { index: c.index ?? 0, delta, finish_reason: c.finish_reason === "stop" && sawTools ? "tool_calls" : c.finish_reason ?? null };
        }).filter((c: any) => Object.keys(c.delta).length || c.finish_reason);
        if (choices.length) reply.raw.write(chunk(model!.id, choices));
      };
      try {
        for (const ev of got.result.head!) forward(ev);
        const t = performance.now();
        for await (const ev of got.result.rest!) forward(ev);
        providerMs += performance.now() - t;
        bill(model, raw, send, output);
        if (wantsUsage) reply.raw.write(chunk(model.id, [], usage()));
        reply.raw.end("data: [DONE]\n\n");
      } catch (e) {
        // Text already reached the client, so switching provider would splice two answers together. Say so and stop.
        bill(model, raw, send, output);
        status = abort.signal.aborted ? 499 : 502; code = abort.signal.aborted ? "client_disconnected" : "stream_interrupted";
        if (!abort.signal.aborted) reply.raw.end(`data: ${JSON.stringify({ error: { message: "The provider failed mid-stream. Please retry.", type: "server_error", code } })}\n\n`);
      }
      if (status === 200 && !sawTools) void store(redis, team, look, { q: look.question ?? "", content: output, model: model.id, usage: usage() });
    } else {
      const got = await span("provider", () => run(send, false));
      model = got.model;
      let choice = got.result.json.choices[0], text: string = choice.message?.content ?? "";
      bill(model, got.result.json.usage, send, text);
      if (contract) {
        if (chaos.malformedJson) text = `{"broken": `;
        let v = contract.check(text);
        if (v.error) {
          // 6. One automatic repair: show the model its own answer and the exact validation errors.
          guard.schema = { repaired: false, first_error: v.error.slice(0, 300) };
          const fix: ChatRequest = { ...send, messages: [...send.messages, { role: "assistant", content: text || "(empty)" }, { role: "user", content: `That answer is invalid: ${v.error}. Return the corrected JSON only.` }] };
          const again = await span("schema_repair", () => run(fix, false));
          model = again.model; choice = again.result.json.choices[0]; text = choice.message?.content ?? "";
          bill(model, again.result.json.usage, fix, text);
          v = contract.check(text);
          if (v.error) { output = text; throw new ApiError(422, "schema_validation_failed", `The model's answer still broke the schema after one repair: ${v.error}`, "server_error"); }
          guard.schema.repaired = true;
        } else guard.schema = { valid: true };
        text = v.value!;
      }
      output = text || JSON.stringify(choice.message?.tool_calls ?? "");
      const tools = choice.message?.tool_calls?.length ? choice.message.tool_calls : undefined;
      if (contract || !(got.result.json.choices.length > 1)) sendWhole(model.id, { role: "assistant", content: tools ? text || null : text, ...(tools ? { tool_calls: tools } : {}) }, tools ? "tool_calls" : choice.finish_reason ?? "stop", usage());
      else { ttfb = performance.now() - t0; reply.headers(headers(model.id)).send({ ...got.result.json, id: `chatcmpl-${id}`, model: model.id, usage: usage() }); }
      if (!tools && choice.finish_reason !== "length") void store(redis, team, look, { q: look.question ?? "", content: text, model: model.id, usage: usage() });
    }

    // 7. Shadow traffic: a sampled copy goes to a queue. The candidate model can never slow down or break this request.
    const sh = plan.config.shadow;
    if (sh && status === 200 && !who.internal && Math.random() * 100 < sh.percent)
      redis.xadd(STREAM_JOBS, "MAXLEN", "~", 10_000, "*", "d", JSON.stringify({ type: "shadow", trace_id: id, team_id: who.teamId, route: plan.route, shadow_model: sh.model, primary_model: model.id,
        primary_latency_ms: Math.round(performance.now() - t0), primary_cost: cost, primary_output: redactMaybeJson(output, {}), body: { ...send, stream: undefined, stream_options: undefined, prompt: undefined } })).catch(() => {});
  } catch (e) {
    const cancelled = e instanceof ProviderError && e.kind === "cancelled";
    const err = e instanceof ApiError ? e : cancelled ? new ApiError(499, "client_disconnected", "Client disconnected") : new ApiError(500, "internal_error", "Internal gateway error", "server_error");
    if (!(e instanceof ApiError) && !cancelled) console.error(`[${id}]`, e);
    status = err.status; code = err.code;
    if (reply.raw.headersSent) reply.raw.end();
    else if (!cancelled) {
      const blocked = attempts.length ? { "x-tomato-attempts": String(attempts.length) } : {};
      reply.code(status).headers({ "x-request-id": id, ...blocked, ...err.headers }).send(err.body());
    }
  } finally {
    // The client already has its answer. Settling the budget and tracing happen off its clock.
    if (who && ticket) void settle(redis, who.teamId, ticket, cost, inTok + outTok + extraTokens);
    const total = performance.now() - t0;
    if (who) emitTrace({
      id, created_at: new Date().toISOString(), team_id: who.teamId, key_id: who.keyId, session_id: header(req, "x-tomato-session"), kind: header(req, "x-tomato-kind") ?? "user",
      route: plan?.route, policy: plan?.policy, requested_model: String(body.model ?? "auto").slice(0, 100), provider: look.entry ? "cache" : model?.provider, model: model?.id ?? look.entry?.model, stream: !!body.stream,
      http_status: status, error_code: code, prompt_tokens: inTok, completion_tokens: outTok, usage_estimated: estimated, cost_micro_inr: cost,
      latency_ms: Math.round(total), ttfb_ms: Math.round(ttfb || total), overhead_ms: +Math.max(0, total - providerMs).toFixed(2), cache: look.status, cache_similarity: look.similarity,
      fallback: !!model && attempts.some((a) => a.model !== model!.id), attempts, guardrails: { ...guard, cache_reason: look.reason ?? look.rejected }, spans,
      prompt_name: promptInfo?.name, prompt_version: promptInfo?.version, ab_variant: plan?.abVariant,
      input: input.slice(0, 2000), output: redactMaybeJson(output, {}).slice(0, 2000),
    });
  }
}
