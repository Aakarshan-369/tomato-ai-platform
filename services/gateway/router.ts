import { models, findModel, type Model } from "../../packages/shared/models.ts";
import { sleep, sha256 } from "../../packages/shared/util.ts";
import { ApiError } from "./errors.ts";
import { breakerFor } from "./breaker.ts";
import { callProvider, ProviderError, type CallResult, type ChatRequest } from "./providers.ts";
import type { Policy, Principal, RouteConfig } from "./auth.ts";

export type Attempt = { model: string; provider: string; outcome: string; status?: number; ms: number; error?: string };
export type Plan = { route: string; policy: Policy; candidates: Model[]; abVariant?: "a" | "b"; config: RouteConfig };

// Live view of each model: a moving average of latency, and a pause after a 429.
const latency = new Map<string, number>();
const pausedUntil = new Map<string, number>();
export const observedLatency = (m: Model) => latency.get(m.id) ?? m.latencyMs;
const observe = (m: Model, ms: number) => latency.set(m.id, 0.8 * observedLatency(m) + 0.2 * ms);

const rank: Record<Policy, (m: Model) => number> = {
  cheapest: (m) => m.inUsd * 3 + m.outUsd,   // typical traffic has about 3 input tokens per output token
  fastest: (m) => observedLatency(m),
  best: (m) => -m.quality,
};

/** Best model first, then the best model of each *other* provider: a provider outage usually takes all its models down. */
export function order(list: Model[], policy: Policy, pinned?: Model): Model[] {
  const sorted = [...list].sort((a, b) => rank[policy](a) - rank[policy](b));
  const first = pinned ?? sorted[0];
  if (!first) return [];
  const rest = sorted.filter((m) => m !== first);
  const seen = new Set([first.provider]);
  const diverse = rest.filter((m) => !seen.has(m.provider) && seen.add(m.provider));
  return [first, ...diverse, ...rest.filter((m) => !diverse.includes(m))];
}

export function makePlan(p: Principal, requested: string, routeHeader: string | undefined, stickyId: string, noFallback: boolean): Plan {
  const named = routeHeader ?? /^route:(.+)$/.exec(requested)?.[1];
  if (named && !p.routes[named]) throw new ApiError(404, "route_not_found", `This team has no route named "${named}"`);
  const route = named ?? "default";
  const config = p.routes[route] ?? {};
  const forced = /^auto:(cheapest|fastest|best)$/.exec(requested)?.[1] as Policy | undefined;
  const policy = forced ?? config.policy ?? p.settings.policy ?? "cheapest";
  const allowed = config.models?.length ? models.filter((m) => config.models!.includes(m.id)) : models;
  let pinned = findModel(requested);       // unknown names such as "auto" or "gpt-4o" fall through to the policy
  let abVariant: "a" | "b" | undefined;
  if (!pinned && config.ab) {
    // Hashing the user id keeps each user on the same side of the experiment.
    abVariant = parseInt(sha256(`${route}|${stickyId}`).slice(0, 8), 16) % 100 < config.ab.percent_b ? "b" : "a";
    pinned = findModel(config.ab[abVariant]);
  }
  const candidates = order(allowed.length ? allowed : models, policy, pinned);
  if (!candidates.length) throw new ApiError(503, "no_providers", "No LLM provider is configured", "server_error");
  return { route, policy, candidates: noFallback ? candidates.slice(0, 1) : candidates, abVariant, config };
}

export type Chaos = { failProviders: Set<string>; malformedJson: boolean };
export function parseChaos(header: unknown): Chaos {
  const out: Chaos = { failProviders: new Set(), malformedJson: false };
  for (const part of String(header ?? "").split(/[;&]/)) {
    const [k, v = ""] = part.trim().split("=");
    if (k === "fail-provider") v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).forEach((n) => out.failProviders.add(n));
    if (k === "malformed-json") out.malformedJson = true;
  }
  return out;
}

const RETRIES = 1;
const DEADLINE_MS = 60_000;

/** Walks the candidates until one answers. Everything it did is recorded in `attempts` for the trace. */
export async function execute(plan: Plan, req: ChatRequest, stream: boolean, opts: { chaos: Chaos; teamId: string; signal: AbortSignal; attempts: Attempt[] }): Promise<{ model: Model; result: CallResult }> {
  const { chaos, attempts } = opts;
  const start = performance.now();
  let lastBadRequest: ProviderError | undefined, sawOther = false, retryAfterMs = 0;

  for (const m of plan.candidates) {
    const forced = chaos.failProviders.has(m.provider);
    // Chaos failures use a separate breaker per team. A test must not open the circuit for everyone else's real traffic.
    const breaker = breakerFor(forced ? `chaos:${opts.teamId}:${m.id}` : m.id);
    const note = (outcome: string, ms: number, e?: ProviderError) => attempts.push({ model: m.id, provider: m.provider, outcome, ms: Math.round(ms), status: e?.status || undefined, error: e?.message });

    const pause = (pausedUntil.get(m.id) ?? 0) - Date.now();
    if (!forced && pause > 0) { note("skipped_rate_limited", 0); sawOther = true; retryAfterMs = Math.max(retryAfterMs, pause); continue; }
    if (!breaker.allow()) { note("skipped_circuit_open", 0); sawOther = true; continue; }

    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const t = performance.now();
      try {
        if (forced) throw new ProviderError("server_error", "Forced failure from X-Tomato-Chaos", 503);
        const result = await callProvider(m, req, stream, opts.signal);
        breaker.success();
        observe(m, result.ttfbMs);
        note("ok", performance.now() - t);
        return { model: m, result };
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        note(e.kind, performance.now() - t, e);
        if (e.kind === "cancelled") { breaker.release(); throw e; }
        if (e.kind === "bad_request") { breaker.release(); lastBadRequest = e; break; }     // retrying the same request won't help; another provider may accept it
        sawOther = true;
        if (e.kind === "rate_limited") { breaker.release(); pausedUntil.set(m.id, Date.now() + e.retryAfterMs); retryAfterMs = Math.max(retryAfterMs, e.retryAfterMs); break; }  // not unhealthy, just full
        breaker.failure(e.kind === "timeout" ? 3 : 1);
        if (e.kind === "auth" || e.kind === "timeout" || attempt === RETRIES || breaker.state === "open") break;
        await sleep(100 * 2 ** attempt + Math.random() * 100);                               // backoff with jitter, so retries don't arrive in step. A timeout is not retried: the user has already waited long enough.
      }
    }
    if (performance.now() - start > DEADLINE_MS) break;
  }
  if (lastBadRequest && !sawOther) throw new ApiError(400, "provider_rejected_request", lastBadRequest.message);
  throw new ApiError(503, "all_providers_failed", "Every eligible provider failed or is rate limited. See the trace for each attempt.", "server_error",
    { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });
}
