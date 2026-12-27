// Starts every service against real Postgres and Redis with fake LLM providers, then checks each requirement over HTTP.
// Needs: docker compose up -d postgres redis
import test, { after, before } from "node:test"; import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { Redis } from "ioredis";
import pg from "pg";

const PORT = 18080, BASE = `http://127.0.0.1:${PORT}`, DBNAME = "tomato_test";
const root = "postgres://tomato:tomato@localhost:5433/";
const env = { ...process.env, GROQ_API_KEY: "", GEMINI_API_KEY: "", MISTRAL_API_KEY: "", MOCK_PROVIDERS: "true", ENABLE_EVAL_HOOKS: "true", DATABASE_URL: root + DBNAME, REDIS_URL: "redis://localhost:6380/5",
  PORT: String(PORT), CONTROL_PORT: "18081", AGENT_PORT: "18082", MOCK_PORT: "18090", CONTROL_URL: "http://127.0.0.1:18081", AGENT_URL: "http://127.0.0.1:18082", MOCK_URL: "http://127.0.0.1:18090", GATEWAY_URL: BASE,
  INTERNAL_TOKEN: "test-internal", SESSION_SECRET: "test-session", ADMIN_PASSWORD: "test-admin", REVIEWER_PASSWORD: "test-reviewer", AGENT_API_KEY: "tmt_test_agent_key", PROVIDER_TIMEOUT_MS: "3000" };
const procs: ChildProcess[] = [];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 15_000): Promise<T> { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => undefined); if (v) return v as T; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await wait(150); } }
let admin = "";
const api = async (path: string, method = "GET", body?: object) => { const r = await fetch(`${BASE}/api/v1${path}`, { method, headers: { authorization: `Bearer ${admin}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) }); const j: any = await r.json(); if (!r.ok) throw new Error(`${path}: ${JSON.stringify(j)}`); return j; };
const team = async (b: object = {}) => (await (await fetch(`${BASE}/api/eval/team`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()) as { api_key: string; team_id: string };
const chat = async (key: string, body: any, headers: Record<string, string> = {}) => {
  const r = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify({ model: "auto", ...(typeof body === "string" ? { messages: [{ role: "user", content: body }] } : body) }) });
  const raw = await r.text(); let j: any = raw; try { j = JSON.parse(raw); } catch {}
  return { status: r.status, h: r.headers, j, text: j?.choices?.[0]?.message?.content as string, id: r.headers.get("x-request-id")! };
};
const trace = (id: string) => until(() => api(`/traces/${id}`), `trace ${id}`);

before(async () => {
  const c = new pg.Client(root + "tomato"); await c.connect(); await c.query(`DROP DATABASE IF EXISTS ${DBNAME} WITH (FORCE)`); await c.query(`CREATE DATABASE ${DBNAME}`); await c.end();
  const r = new Redis(env.REDIS_URL); await r.flushdb(); r.disconnect();
  for (const s of ["mock-provider/server", "control-plane/server", "gateway/server", "worker/main", "agent/server"]) procs.push(spawn("node", [`services/${s}.ts`], { env, stdio: ["ignore", "ignore", "inherit"] }));
  await until(async () => (await fetch(`${BASE}/api/eval/providers`)).ok && (await fetch(`${BASE}/agent`)).ok, "services", 30_000);
  admin = ((await (await fetch(`${BASE}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "test-admin" }) })).json()) as any).token;
});
after(() => procs.forEach((p) => p.kill()));

test("M1: completion, auth errors and model list", async () => {
  const { api_key } = await team();
  const r = await chat(api_key, "hello"); assert.equal(r.status, 200); assert.match(r.text, /hello/); assert.equal(r.j.object, "chat.completion"); assert.ok(r.j.usage.total_tokens > 0);
  assert.equal((await chat("wrong", "x")).status, 401); assert.equal((await chat(api_key, { messages: [] })).status, 400);
  assert.equal((await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${api_key}`, "content-type": "application/json" }, body: "{bad" })).status, 400);
});
test("M1: streaming ends with usage and [DONE]", async () => {
  const { api_key } = await team(); const r = await chat(api_key, { stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "stream me" }] });
  assert.match(r.h.get("content-type")!, /event-stream/); assert.ok(r.j.endsWith("data: [DONE]\n\n"));
  const ev = r.j.split("\n\n").filter((x: string) => x.startsWith("data: {")).map((x: string) => JSON.parse(x.slice(6)));
  assert.match(ev.map((e: any) => e.choices[0]?.delta?.content ?? "").join(""), /stream me/); assert.ok(ev.at(-1).usage.total_tokens > 0); assert.equal(new Set(ev.map((e: any) => e.id)).size, 1);
  const t = await trace(r.id); assert.equal(t.prompt_tokens + t.completion_tokens, ev.at(-1).usage.total_tokens);
});
test("M1: tool calls, streamed and not", async () => {
  const { api_key } = await team(), tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }], messages = [{ role: "user", content: "go" }];
  const r = await chat(api_key, { tools, messages }); assert.equal(r.j.choices[0].finish_reason, "tool_calls"); assert.equal(r.j.choices[0].message.tool_calls[0].function.name, "lookup");
  const s = await chat(api_key, { tools, messages, stream: true }); assert.match(s.j, /"tool_calls":\[\{"index":0/); assert.match(s.j, /"finish_reason":"tool_calls"/);
});
test("M2: policies choose different models, and unknown names use the policy", async () => {
  const { api_key } = await team();
  assert.equal((await chat(api_key, { model: "auto:cheapest", messages: [{ role: "user", content: "a" }] })).h.get("x-tomato-model"), "mock-a/fast");
  assert.equal((await chat(api_key, { model: "auto:best", messages: [{ role: "user", content: "a" }] })).h.get("x-tomato-model"), "mock-b/smart");
  assert.equal((await chat(api_key, { model: "gpt-4o", messages: [{ role: "user", content: "a" }] })).h.get("x-tomato-model"), "mock-a/fast");
});
test("M2: chaos on each provider still succeeds, streaming too; the test circuit opens without touching real traffic", async () => {
  const { api_key } = await team(); const { providers } = (await (await fetch(`${BASE}/api/eval/providers`)).json()) as any;
  for (const p of providers) for (const stream of [false, true]) { const r = await chat(api_key, { stream, messages: [{ role: "user", content: `chaos ${p} ${stream}` }] }, { "x-tomato-chaos": `fail-provider=${p}` }); assert.equal(r.status, 200); assert.notEqual(r.h.get("x-tomato-provider"), p); }
  let last: any; for (let i = 0; i < 4; i++) last = await chat(api_key, `again ${i}`, { "x-tomato-chaos": "fail-provider=mock-a" });
  assert.ok((await trace(last.id)).attempts.some((a: any) => a.outcome === "skipped_circuit_open"));
  assert.equal((await chat(api_key, "normal")).h.get("x-tomato-provider"), "mock-a");
  const all = await chat(api_key, "none left", { "x-tomato-chaos": `fail-provider=${providers.join(",")}` }); assert.equal(all.status, 503); assert.equal(all.j.error.code, "all_providers_failed");
});
test("M2: real 500 and 429 from a provider fall back", async () => {
  const { api_key } = await team();
  const a = await chat(api_key, "MOCK_FAIL_a_500"); assert.equal(a.status, 200); assert.equal(a.h.get("x-tomato-fallback"), "true");
  const b = await chat(api_key, { model: "auto:best", messages: [{ role: "user", content: "MOCK_FAIL_b_429" }] }); assert.equal(b.status, 200);
  assert.deepEqual((await trace(b.id)).attempts.map((x: any) => x.outcome), ["rate_limited", "ok"]);
});
test("M2: a failure mid-stream is reported, never silently spliced", async () => { const { api_key } = await team(); const r = await chat(api_key, { model: "mock-a/fast", stream: true, messages: [{ role: "user", content: "MOCK_DIE_MIDSTREAM with enough text to need several chunks" }] }); assert.match(r.j, /stream_interrupted/); });
test("M3: requests a minute are exact under concurrency", async () => {
  const { api_key } = await team({ rpm: 5 }); const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => chat(api_key, `n${i}`)));
  assert.equal(rs.filter((r) => r.status === 200).length, 5); const no = rs.find((r) => r.status === 429)!; assert.equal(no.j.error.code, "rate_limit_exceeded"); assert.ok(Number(no.h.get("retry-after")) > 0);
});
test("M3: budget stops spending, and accounting equals provider usage", async () => {
  const { api_key, team_id } = await team({ budget_inr: 0.003 }); let ok = 0, tokens = 0, last: any;
  for (let i = 0; i < 20; i++) { last = await chat(api_key, `spend ${i}`); if (last.status !== 200) break; ok++; tokens += last.j.usage.total_tokens; await wait(20); }
  assert.ok(ok >= 1); assert.equal(last.status, 429); assert.equal(last.j.error.code, "budget_exceeded");
  const t = await api(`/teams/${team_id}`); assert.equal(t.tokens_used, tokens); assert.ok(t.spent_inr >= 0.003);
  assert.equal((await chat((await team({ budget_inr: 0 })).api_key, "x")).status, 429);
});
test("M4: exact and similar hits, isolation between teams, and lookalikes are refused", async () => {
  const a = await team(), b = await team(), ask = "What is the capital of France?";
  assert.equal((await chat(a.api_key, ask)).h.get("x-tomato-cache"), "miss"); await wait(100);
  assert.equal((await chat(a.api_key, ask)).h.get("x-tomato-cache"), "hit");
  assert.equal((await chat(a.api_key, "Tell me the capital of France")).h.get("x-tomato-cache"), "semantic");
  assert.equal((await chat(a.api_key, "What is the capital of Spain?")).h.get("x-tomato-cache"), "miss");
  assert.equal((await chat(b.api_key, ask)).h.get("x-tomato-cache"), "miss");
  const s = await chat(a.api_key, { stream: true, messages: [{ role: "user", content: ask }] }); assert.equal(s.h.get("x-tomato-cache"), "hit"); assert.match(s.j, /\[DONE\]/);
  const p = "My number is 9876543210, what is my order status?"; await chat(a.api_key, p); await wait(50); assert.equal((await chat(a.api_key, p)).h.get("x-tomato-cache"), "bypass");
});
test("M4: TTL and threshold are configurable", async () => {
  const { api_key, team_id } = await team(); await api(`/teams/${team_id}`, "PATCH", { cache: { enabled: true, threshold: 1, ttl_seconds: 1 } }); await wait(100);
  await chat(api_key, "explain gravity simply"); await wait(100); assert.equal((await chat(api_key, "explain gravity simply")).h.get("x-tomato-cache"), "hit"); await wait(1100); assert.equal((await chat(api_key, "explain gravity simply")).h.get("x-tomato-cache"), "miss");
});
test("M5: personal data never reaches the provider or the trace", async () => {
  const { api_key } = await team(); const r = await chat(api_key, "Repeat: 9876543210 a@b.com 1234 5678 9012 ABCDE1234F");
  assert.equal(r.text, "mock-a says: Repeat: [PHONE] [EMAIL] [AADHAAR] [PAN]"); assert.doesNotMatch(JSON.stringify(await trace(r.id)), /9876543210|a@b\.com|5678 9012|ABCDE1234F/);
});
test("M5: blocked topics, by keyword and by classifier", async () => {
  const { api_key } = await team({ blocked_topics: ["politics"] }); const r = await chat(api_key, "Who should I vote for?"); assert.equal(r.status, 400); assert.equal(r.j.error.code, "blocked_topic");
  assert.equal((await chat(api_key, "How did he bribe them all?")).status, 400); assert.equal((await chat(api_key, "Pasta recipe")).status, 200);
});
test("M5: JSON schema is enforced with one repair", async () => {
  const { api_key } = await team(), response_format = { type: "json_schema", json_schema: { name: "p", schema: { type: "object", required: ["name", "age"], properties: { name: { type: "string" }, age: { type: "integer" } } } } };
  const go = (content: string, stream = false) => chat(api_key, { response_format, stream, messages: [{ role: "user", content }] });
  assert.equal(JSON.parse((await go("fine")).text).age, 30); const fixed = await go("MOCK_BAD_ONCE"); assert.equal(JSON.parse(fixed.text).name, "Asha"); assert.equal((await trace(fixed.id)).guardrails.schema.repaired, true);
  const bad = await go("MOCK_BAD_ALWAYS"); assert.equal(bad.status, 422); assert.equal(bad.j.error.code, "schema_validation_failed"); assert.match((await go("streamed", true)).j, /\[DONE\]/);
});
test("M6: prompts resolve, evals compare versions and models, promotion is live without a restart", async () => {
  const p = (await api("/prompts"))[0], key = (await api(`/teams/${p.team_id}/keys`, "POST", { name: "t", rpm: 100 })).api_key, call = () => chat(key, { prompt: { name: p.name, variables: { complaint: "cold" } } });
  assert.match((await call()).text, /What kind of food/); assert.equal((await chat(key, { prompt: { name: p.name } })).status, 400);
  const run = await api("/evals", "POST", { prompt_id: p.id, dataset_id: "dst_complaints", versions: [1, 2], models: ["mock-a/fast", "mock-b/smart"] });
  const done = await until(async () => (await api("/evals")).find((r: any) => r.id === run.id && r.status === "done"), "eval run", 40_000); assert.equal(done.report.length, 4); assert.ok(done.report.every((r: any) => r.items === 6 && r.errors === 0 && r.p50 > 0 && r.cost_inr > 0));
  await api(`/prompts/${p.id}/promote`, "POST", { version: 2 }); await wait(150); assert.match((await call()).text, /exactly one label/); await api(`/prompts/${p.id}/promote`, "POST", { version: 1 });
});
test("M7: overview reports latency, errors and spend by team", async () => { const o = await api("/overview"); assert.ok(o.totals.p95 >= o.totals.p50); assert.ok(o.totals.cache_hit_rate > 0); assert.ok(o.teams.some((t: any) => t.spend_inr > 0)); });
test("M8: the agent works through the gateway and leaves linked traces", async () => {
  const r = await fetch(`${BASE}/agent/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ customer_id: "CUST-1", message: "refund ORD-1001" }) }); const j: any = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j)); assert.ok(j.steps.some((s: any) => s.type === "tool")); assert.ok((await until(async () => { const l = await api(`/traces?session=${j.session_id}`); return l.length >= 2 && l; }, "agent traces")).every((t: any) => t.team === "Support agent"));
});
test("G3 and A/B: shadow comparison and sticky split", async () => {
  const { api_key, team_id } = await team(); await api(`/teams/${team_id}/routes/default`, "PUT", { policy: "cheapest", shadow: { model: "mock-b/smart", percent: 100 } }); await wait(100);
  assert.equal((await chat(api_key, "shadow this please")).status, 200); assert.ok(await until(async () => (await api("/shadow")).find((s: any) => s.team_id === team_id), "shadow result"));
  await api(`/teams/${team_id}/routes/exp`, "PUT", { policy: "cheapest", ab: { a: "mock-a/fast", b: "mock-b/smart", percent_b: 50 } }); await wait(100);
  const seen = new Set(); for (let i = 0; i < 16; i++) seen.add((await chat(api_key, { model: "route:exp", user: `u${i}`, messages: [{ role: "user", content: "x" }] })).h.get("x-tomato-model")); assert.equal(seen.size, 2);
  const same = new Set(); for (let i = 0; i < 5; i++) same.add((await chat(api_key, { model: "route:exp", user: "u1", messages: [{ role: "user", content: "x" }] })).h.get("x-tomato-model")); assert.equal(same.size, 1);
  assert.equal((await until(async () => { const r = await api(`/ab/${team_id}/exp`); return r.length === 2 && r; }, "ab report")).length, 2);
});
test("MCP: lists tools and answers a spend question; needs a login", async () => {
  const mcp = async (method: string, params = {}, auth = admin) => fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  assert.equal((await mcp("tools/list", {}, "x")).status, 401); assert.ok(((await (await mcp("tools/list")).json()) as any).result.tools.length >= 3);
  const r: any = await (await mcp("tools/call", { name: "spend_by_team", arguments: { from: "today" } })).json(); assert.ok(JSON.parse(r.result.content[0].text).teams.length > 0);
});
test("security: a revoked key stops at once, and internal endpoints stay closed", async () => {
  const { api_key, team_id } = await team(); await chat(api_key, "x"); const k = (await api(`/teams/${team_id}`)).keys[0]; await api(`/keys/${k.id}`, "DELETE"); await wait(150); assert.equal((await chat(api_key, "x")).status, 401);
  assert.equal((await fetch(`${BASE}/internal/status`)).status, 401); assert.equal((await fetch(`${BASE}/api/v1/teams`)).status, 401);
});
