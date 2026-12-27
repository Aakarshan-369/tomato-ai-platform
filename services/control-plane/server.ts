import Fastify from "fastify";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { env, requireEnv } from "../../packages/shared/env.ts";
import { db, one, q } from "../../packages/shared/db.ts";
import { models, providers, findModel } from "../../packages/shared/models.ts";
import { CHANNEL_CONFIG, makeRedis, STREAM_JOBS, STREAM_TRACES } from "../../packages/shared/redis.ts";
import { newApiKey, newId, safeEqual, sha256, month } from "../../packages/shared/util.ts";
import { handleMcp } from "./mcp.ts";
import { abReport, evalReport, overview, shadowReport } from "./metrics.ts";
import { migrate, seed } from "./seed.ts";

requireEnv("sessionSecret", "adminPassword", "reviewerPassword", "internalToken");
const redis = makeRedis();
const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
class Bad extends Error { statusCode: number; constructor(status: number, m: string) { super(m); this.statusCode = status; } }
app.setErrorHandler((e: any, _q, reply) => {
  const status = e.statusCode ?? (e.code === "23505" ? 409 : e.code === "23503" ? 404 : 500);
  if (status === 500) console.error(e);
  reply.code(status).send({ error: { message: status === 409 && e.code ? "That name is already used" : status === 404 && e.code ? "Related record not found" : status === 500 ? "Internal error" : e.message } });
});

// --- Login: a signed, expiring token. No session table needed. ---
const sign = (s: string) => createHmac("sha256", env.sessionSecret).update(s).digest("base64url");
const makeToken = (user: string) => { const p = Buffer.from(JSON.stringify({ user, exp: Date.now() + 7 * 86400_000 })).toString("base64url"); return `${p}.${sign(p)}`; };
function userOf(auth: unknown): string {
  const [p, s] = String(auth ?? "").replace(/^Bearer\s+/i, "").split(".");
  if (p && s && safeEqual(s, sign(p))) { const t = JSON.parse(Buffer.from(p, "base64url").toString()); if (t.exp > Date.now()) return t.user; }
  throw new Bad(401, "Log in first");
}
const tries = new Map<string, number[]>();
/** Small fixed allowance per IP for the endpoints that need no login. */
function throttle(key: string, max: number) {
  const now = Date.now(), list = (tries.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= max) throw new Bad(429, "Too many attempts. Try again in a minute.");
  list.push(now); if (tries.size > 5000) tries.clear(); tries.set(key, list);
}
const ip = (req: any) => String(req.headers["x-forwarded-for"] ?? req.ip).split(",")[0].trim();
app.post("/api/login", async (req) => {
  throttle(`login:${ip(req)}`, 20);
  const { username, password } = (req.body ?? {}) as any;
  const expected = username === "admin" ? env.adminPassword : username === "reviewer" ? env.reviewerPassword : "";
  if (!safeEqual(String(password ?? ""), expected)) throw new Bad(401, "Wrong username or password");
  return { token: makeToken(username), username };
});

// --- Helpers ---
const changed = () => redis.publish(CHANNEL_CONFIG, "1").catch(() => {});
const audit = (actor: string, action: string, detail: object) => q(`INSERT INTO audit_log (actor, action, detail) VALUES ($1,$2,$3)`, [actor, action, detail]);
const text = (v: any, field: string, max = 200) => { if (typeof v !== "string" || !v.trim() || v.length > max) throw new Bad(400, `${field} must be 1 to ${max} characters`); return v.trim(); };
const num = (v: any, field: string, min: number, max: number) => { const n = Number(v); if (!Number.isFinite(n) || n < min || n > max) throw new Bad(400, `${field} must be between ${min} and ${max}`); return n; };
const optional = (v: any, field: string, max: number) => (v === null || v === undefined || v === "" ? null : num(v, field, 0, max));
const POLICIES = ["cheapest", "fastest", "best"];
const policy = (v: any) => { if (!POLICIES.includes(v)) throw new Bad(400, `policy must be one of ${POLICIES.join(", ")}`); return v; };
const model = (v: any) => { if (!findModel(String(v))) throw new Bad(400, `Unknown model "${v}"`); return findModel(String(v))!.id; };
function settings(b: any) {
  const s: any = {};
  if ("policy" in b) s.policy = policy(b.policy);
  if ("budget_inr" in b) s.budget_inr = optional(b.budget_inr, "budget_inr", 1e7);
  if ("token_budget" in b) s.token_budget = optional(b.token_budget, "token_budget", 1e12);
  if ("blocked_topics" in b) { const t = b.blocked_topics ?? []; if (!Array.isArray(t) || t.length > 30) throw new Bad(400, "blocked_topics must be a list of up to 30 topics"); s.blocked_topics = t.map((x: any) => text(x, "topic", 80)); }
  if (b.cache) s.cache = { enabled: b.cache.enabled !== false, threshold: num(b.cache.threshold ?? 0.9, "threshold", 0.5, 1), ttl_seconds: num(b.cache.ttl_seconds ?? 3600, "ttl_seconds", 1, 604800) };
  return s;
}
async function createKey(teamId: string, name: string, rpm: number) {
  const key = newApiKey(), id = newId("key");
  await q(`INSERT INTO api_keys (id, team_id, name, hash, prefix, rpm) VALUES ($1,$2,$3,$4,$5,$6)`, [id, teamId, name, sha256(key), key.slice(0, 10), rpm]);
  return { id, api_key: key };                            // shown once; only the hash is kept
}

// --- Test hooks from the brief ---
if (env.evalHooks) {
  app.post("/api/eval/team", async (req) => {
    throttle(`eval:${ip(req)}`, 120);
    const b = (req.body ?? {}) as any, id = newId("team");
    const s = { policy: "cheapest", budget_inr: b.budget_inr === undefined ? 50 : optional(b.budget_inr, "budget_inr", 1e7), ...(b.blocked_topics ? settings({ blocked_topics: b.blocked_topics }) : {}) };
    const rpm = Math.floor(num(b.rpm ?? 600, "rpm", 0, 1e6));
    await q(`INSERT INTO teams (id, name, settings) VALUES ($1,$2,$3)`, [id, `Eval ${id.slice(-6)}`, s]);
    return { api_key: (await createKey(id, "eval", rpm)).api_key, team_id: id };
  });
  app.get("/api/eval/providers", () => ({ providers: [...providers.keys()] }));
}

// --- Everything below needs a login ---
app.register(async (api) => {
  api.addHook("onRequest", async (req) => { (req as any).user = userOf(req.headers.authorization); });
  const who = (req: any) => req.user as string;

  api.get("/overview", (req) => overview(num((req.query as any).hours ?? 24, "hours", 1, 720)));
  api.get("/models", async () => {
    const status: any = await fetch(`${env.gatewayUrl}/internal/status`, { headers: { "x-internal-token": env.internalToken } }).then((r) => r.json()).catch(() => ({}));
    return { providers: [...providers.keys()], models: models.map((m) => ({ ...m, breaker: status.breakers?.[m.id] ?? "closed", observed_ms: status.latency_ms?.[m.id] })) };
  });
  api.get("/pipeline", async () => ({
    trace_stream: await redis.xlen(STREAM_TRACES), job_stream: await redis.xlen(STREAM_JOBS),
    pending: Number(((await redis.xpending(STREAM_TRACES, "writers").catch(() => [0])) as any)[0]),
  }));

  api.get("/teams", () => q(`SELECT t.*, (SELECT count(*)::int FROM api_keys k WHERE k.team_id = t.id AND revoked_at IS NULL) AS active_keys FROM teams t ORDER BY (t.name LIKE 'Eval %'), created_at DESC LIMIT 200`));
  api.post("/teams", async (req) => {
    const b = req.body as any, id = newId("team");
    await q(`INSERT INTO teams (id, name, settings) VALUES ($1,$2,$3)`, [id, text(b?.name, "name", 80), { policy: "cheapest", ...settings(b) }]);
    await audit(who(req), "team.create", { id, name: b.name });
    return { id, api_key: (await createKey(id, "default", Math.floor(num(b.rpm ?? 60, "rpm", 0, 1e6)))).api_key };
  });
  api.get("/teams/:id", async (req) => {
    const { id } = req.params as any, team = await one(`SELECT * FROM teams WHERE id = $1`, [id]);
    if (!team) throw new Bad(404, "Team not found");
    const [keys, routes, live] = await Promise.all([q(`SELECT id, name, prefix, rpm, revoked_at, created_at FROM api_keys WHERE team_id = $1 ORDER BY created_at`, [id]), q(`SELECT name, config FROM routes WHERE team_id = $1 ORDER BY name`, [id]),
      redis.mget(`spend:${id}:${month()}`, `tokens:${id}:${month()}`).catch(() => [null, null])]);
    return { ...team, keys, routes, spent_inr: Number(live[0] ?? 0) / 1e6, tokens_used: Number(live[1] ?? 0) };
  });
  api.patch("/teams/:id", async (req) => {
    const { id } = req.params as any, s = settings(req.body ?? {});
    const row = await one(`UPDATE teams SET settings = settings || $2 WHERE id = $1 RETURNING *`, [id, s]);
    if (!row) throw new Bad(404, "Team not found");
    await audit(who(req), "team.update", { id, ...s }); await changed();
    return row;
  });
  api.post("/teams/:id/keys", async (req) => {
    const { id } = req.params as any, b = (req.body ?? {}) as any;
    const k = await createKey(id, text(b.name ?? "key", "name", 60), Math.floor(num(b.rpm ?? 60, "rpm", 0, 1e6)));
    await audit(who(req), "key.create", { team: id, key: k.id }); return k;
  });
  api.patch("/keys/:id", async (req) => {
    const { id } = req.params as any;
    await q(`UPDATE api_keys SET rpm = $2 WHERE id = $1`, [id, Math.floor(num((req.body as any)?.rpm, "rpm", 0, 1e6))]);
    await audit(who(req), "key.update", { id }); await changed(); return { ok: true };
  });
  api.delete("/keys/:id", async (req) => {
    const { id } = req.params as any;
    await q(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [id]);
    await audit(who(req), "key.revoke", { id }); await changed(); return { ok: true };
  });
  api.delete("/teams/:id/cache", async (req) => {
    const { id } = req.params as any; let cursor = "0", n = 0;
    do { const [next, found] = await redis.scan(cursor, "MATCH", `cache:*:${id}:*`, "COUNT", 500); cursor = next; if (found.length) n += await redis.del(...found); } while (cursor !== "0");
    await audit(who(req), "cache.clear", { team: id, entries: n }); return { cleared: n };
  });
  api.put("/teams/:id/routes/:name", async (req) => {
    const { id, name } = req.params as any, b = (req.body ?? {}) as any, c: any = { policy: policy(b.policy ?? "cheapest") };
    if (b.models?.length) c.models = b.models.map(model);
    if (b.ab) c.ab = { a: model(b.ab.a), b: model(b.ab.b), percent_b: num(b.ab.percent_b, "percent_b", 0, 100) };
    if (b.shadow) c.shadow = { model: model(b.shadow.model), percent: num(b.shadow.percent, "percent", 0, 100) };
    await q(`INSERT INTO routes (team_id, name, config) VALUES ($1,$2,$3) ON CONFLICT (team_id, name) DO UPDATE SET config = $3`, [id, text(name, "name", 60), c]);
    await audit(who(req), "route.save", { team: id, name, ...c }); await changed(); return { name, config: c };
  });
  api.delete("/teams/:id/routes/:name", async (req) => { const { id, name } = req.params as any; await q(`DELETE FROM routes WHERE team_id = $1 AND name = $2`, [id, name]); await audit(who(req), "route.delete", { team: id, name }); await changed(); return { ok: true }; });

  // Prompts: saving always makes a new version; promoting only moves the live pointer, and rolling back is the same action.
  api.get("/prompts", () => q(`SELECT p.*, t.name AS team, (SELECT json_agg(v ORDER BY v.version DESC) FROM prompt_versions v WHERE v.prompt_id = p.id) AS versions FROM prompts p JOIN teams t ON t.id = p.team_id ORDER BY p.name`));
  const vars = (t: string) => [...new Set([...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]))];
  api.post("/prompts", async (req) => {
    const b = req.body as any, id = newId("prm"), t = text(b?.template, "template", 20000);
    await q(`INSERT INTO prompts (id, team_id, name, live_version) VALUES ($1,$2,$3,1)`, [id, b.team_id, text(b.name, "name", 80)]);
    await q(`INSERT INTO prompt_versions (prompt_id, version, template, variables, created_by) VALUES ($1,1,$2,$3,$4)`, [id, t, vars(t), who(req)]);
    await audit(who(req), "prompt.create", { id }); await changed(); return { id, version: 1 };
  });
  api.post("/prompts/:id/versions", async (req) => {
    const { id } = req.params as any, t = text((req.body as any)?.template, "template", 20000);
    const row = await one(`INSERT INTO prompt_versions (prompt_id, version, template, variables, created_by) SELECT $1, COALESCE(max(version),0)+1, $2, $3, $4 FROM prompt_versions WHERE prompt_id = $1 RETURNING version`, [id, t, vars(t), who(req)]);
    await audit(who(req), "prompt.version", { id, ...row }); return row;
  });
  api.post("/prompts/:id/promote", async (req) => {
    const { id } = req.params as any, version = num((req.body as any)?.version, "version", 1, 1e6);
    const row = await one(`UPDATE prompts SET live_version = $2 WHERE id = $1 AND EXISTS (SELECT 1 FROM prompt_versions WHERE prompt_id = $1 AND version = $2) RETURNING id, name, live_version`, [id, version]);
    if (!row) throw new Bad(404, "No such prompt version");
    await audit(who(req), "prompt.promote", { id, version }); await changed(); return row;
  });

  api.get("/datasets", () => q(`SELECT d.*, t.name AS team FROM datasets d JOIN teams t ON t.id = d.team_id ORDER BY d.created_at DESC`));
  api.post("/datasets", async (req) => {
    const b = req.body as any, id = newId("dst");
    if (!Array.isArray(b?.items) || !b.items.length || b.items.length > 200) throw new Bad(400, "items must be a list of 1 to 200 cases");
    for (const i of b.items) if (typeof i?.expected !== "string" || !["contains", "exact", "judge", undefined].includes(i.check)) throw new Bad(400, "Each item needs `expected` and a check of contains, exact or judge");
    await q(`INSERT INTO datasets (id, team_id, name, items) VALUES ($1,$2,$3,$4)`, [id, b.team_id, text(b.name, "name", 80), JSON.stringify(b.items)]);
    return { id };
  });
  api.get("/evals", async () => Promise.all((await q(`SELECT r.*, p.name AS prompt, d.name AS dataset, jsonb_array_length(d.items) * cardinality(r.versions) * cardinality(r.models) AS total, (SELECT count(*)::int FROM eval_results e WHERE e.run_id = r.id) AS done
    FROM eval_runs r JOIN prompts p ON p.id = r.prompt_id JOIN datasets d ON d.id = r.dataset_id ORDER BY r.created_at DESC LIMIT 20`)).map(async (r) => ({ ...r, report: await evalReport(r.id) }))));
  api.get("/evals/:id", async (req) => { const { id } = req.params as any; return { report: await evalReport(id), results: await q(`SELECT * FROM eval_results WHERE run_id = $1 ORDER BY item, version, model`, [id]) }; });
  api.post("/evals", async (req) => {
    const b = req.body as any, id = newId("run");
    const p = await one(`SELECT id, team_id FROM prompts WHERE id = $1`, [b?.prompt_id]);
    if (!p) throw new Bad(404, "Prompt not found");
    const versions = (b.versions ?? []).map((v: any) => num(v, "version", 1, 1e6)), ms = (b.models ?? []).map(model);
    if (!versions.length || !ms.length || versions.length > 4 || ms.length > 4) throw new Bad(400, "Pick 1 to 4 versions and 1 to 4 models");
    await q(`INSERT INTO eval_runs (id, team_id, prompt_id, dataset_id, versions, models) VALUES ($1,$2,$3,$4,$5,$6)`, [id, p.team_id, p.id, b.dataset_id, versions, ms]);
    await redis.xadd(STREAM_JOBS, "*", "d", JSON.stringify({ type: "eval", run_id: id })).catch(() => {});   // if this is lost, the worker finds the queued row when it starts
    await audit(who(req), "eval.start", { id }); return { id };
  });

  api.get("/traces", (req) => {
    const f = req.query as any;
    return q(`SELECT r.id, r.created_at, t.name AS team, r.kind, route, policy, requested_model, model, provider, http_status, error_code, prompt_tokens, completion_tokens, cost_micro_inr, latency_ms, ttfb_ms, overhead_ms, cache, fallback, session_id
      FROM traces r LEFT JOIN teams t ON t.id = r.team_id WHERE ($1::text IS NULL OR r.team_id = $1) AND ($2::text IS NULL OR session_id = $2) AND ($3::boolean IS NOT TRUE OR http_status >= 400 OR fallback) ORDER BY r.created_at DESC LIMIT 100`,
      [f.team || null, f.session || null, f.problems === "true"]);
  });
  api.get("/traces/:id", async (req) => { const t = await one(`SELECT r.*, t.name AS team FROM traces r LEFT JOIN teams t ON t.id = r.team_id WHERE r.id = $1`, [(req.params as any).id]); if (!t) throw new Bad(404, "Trace not found yet"); return t; });
  api.get("/shadow", () => shadowReport());
  api.get("/ab/:team/:route", (req) => { const p = req.params as any; return abReport(p.team, p.route); });
  api.post("/feedback", async (req) => { const b = req.body as any; await q(`INSERT INTO feedback (trace_id, team_id, score) SELECT id, team_id, $2 FROM traces WHERE id = $1 ON CONFLICT (trace_id) DO UPDATE SET score = $2`, [b?.trace_id, num(b?.score, "score", 0, 1)]); return { ok: true }; });
  api.get("/audit", () => q(`SELECT * FROM audit_log ORDER BY id DESC LIMIT 50`));
}, { prefix: "/api/v1" });

app.post("/mcp", async (req, reply) => { userOf(req.headers.authorization); const out = await handleMcp(req.body); return out ?? reply.code(202).send(); });
app.get("/mcp", (_req, reply) => reply.code(405).send());

const page = readFileSync(new URL("./ui/index.html", import.meta.url), "utf8"), js = readFileSync(new URL("./ui/app.js", import.meta.url), "utf8");
app.get("/admin", (_r, reply) => reply.type("text/html").header("cache-control", "no-cache").send(page));
app.get("/admin/app.js", (_r, reply) => reply.type("text/javascript").header("cache-control", "no-cache").send(js));

await migrate(); await seed();
await app.listen({ port: env.controlPort, host: "0.0.0.0" });
console.log(`control plane on :${env.controlPort}`);
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { await app.close(); await db.end(); process.exit(0); });
