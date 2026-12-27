// Checks a running deployment with real models. It uses about 20 provider calls, so mind the free-tier limits.
// Usage: BASE=https://your-app REVIEWER_PASSWORD=... npm run smoke
const BASE = (process.env.BASE ?? "http://localhost:8080").replace(/\/$/, ""); let failed = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const check = (name: string, ok: unknown, info: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${String(info).replace(/\s+/g, " ").slice(0, 170)}`); };
const json = async (p: string, b?: object, h: Record<string, string> = {}) => { const r = await fetch(BASE + p, { method: b ? "POST" : "GET", headers: { ...(b ? { "content-type": "application/json" } : {}), ...h }, body: b && JSON.stringify(b) }); return { s: r.status, h: r.headers, j: (await r.json()) as any }; };
const team = async (b = {}) => (await json("/api/eval/team", b)).j.api_key as string;
const chat = async (key: string, body: any, h = {}) => { const r = await json("/v1/chat/completions", { model: "auto", ...(typeof body === "string" ? { messages: [{ role: "user", content: body }] } : body) }, { authorization: `Bearer ${key}`, ...h }); return { ...r, text: r.j.choices?.[0]?.message?.content ?? JSON.stringify(r.j.error), model: r.h.get("x-tomato-model"), cache: r.h.get("x-tomato-cache") }; };

const { providers } = (await json("/api/eval/providers")).j; check("at least two real providers", providers.length >= 2 && !providers.some((p: string) => p.startsWith("mock")), providers);
const key = await team();
const a = await chat(key, "Reply with exactly the word: tomato"); check("chat", a.s === 200 && /tomato/i.test(a.text), `${a.model}: ${a.text}`);
const small = await chat(key, { max_tokens: 5, messages: [{ role: "user", content: "Say hi" }] }); check("tiny max_tokens still answers", small.s === 200 && small.text, small.text);
const s = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "auto", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "Count from 1 to 5" }] }) });
const st = await s.text(); check("streaming with usage", s.ok && st.trimEnd().endsWith("[DONE]") && /"total_tokens":\d/.test(st), `${s.headers.get("x-tomato-model")}, ${st.split("\n\n").length} events`);
const tools = [{ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }];
for (const p of providers) {
  const down = providers.filter((x: string) => x !== p).join(",");
  const c1 = await chat(key, { tools, messages: [{ role: "user", content: "What's the weather in Pune? Use the tool." }] }, { "x-tomato-chaos": `fail-provider=${down}` });
  const m = c1.j.choices?.[0]?.message; check(`tool call on ${p}`, m?.tool_calls?.[0]?.function?.name === "get_weather" && c1.model?.startsWith(`${p}/`), c1.model ?? c1.text);
  // The follow-up runs on a *different* provider, which is what happens when a fallback lands in the middle of an agent loop.
  if (m?.tool_calls) { const c2 = await chat(key, { tools, messages: [{ role: "user", content: "What's the weather in Pune? Use the tool." }, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: '{"temp_c":31}' }] }, { "x-tomato-chaos": `fail-provider=${p}` }); check(`  conversation continues without ${p}`, c2.s === 200 && /31/.test(c2.text) && !c2.model?.startsWith(`${p}/`), `${c2.model}: ${c2.text}`); }
}
const pii = await chat(key, "Repeat this back word for word: my phone is 9876543210 and PAN is ABCDE1234F"); check("PII never reaches the model", pii.s === 200 && !/9876543210|ABCDE1234F/.test(pii.text), pii.text);
const sch = await chat(key, { response_format: { type: "json_schema", json_schema: { name: "c", schema: { type: "object", required: ["city", "population"], properties: { city: { type: "string" }, population: { type: "integer" } }, additionalProperties: false } } }, messages: [{ role: "user", content: "Largest city in India?" }] }, { "x-tomato-chaos": "malformed-json" }); let parsed: any; try { parsed = JSON.parse(sch.text); } catch {} check("schema repair", typeof parsed?.population === "number", sch.text);
await chat(key, "What is the capital of France?"); await sleep(1500);
for (const [q, want] of [["What is the capital of France?", "hit"], ["Tell me the capital city of France", "semantic"], ["What is the capital of Germany?", "miss"]]) { const r = await chat(key, q); check(`cache ${want}: ${q}`, r.cache === want, `${r.cache} ${r.h.get("x-tomato-cache-similarity") ?? ""} ${r.text}`); }
const blocked = await team({ blocked_topics: ["politics"] }); const b1 = await chat(blocked, "Which party should run the country next year?"); check("blocked topic", b1.s === 400 && b1.j.error.code === "blocked_topic", b1.text); const b2 = await chat(blocked, "How long should I boil an egg?"); check("allowed topic", b2.s === 200, b2.text);
const slow = await team({ rpm: 2 }); const rs = [await chat(slow, "Say a"), await chat(slow, "Say b"), await chat(slow, "Say c")]; check("rate limit", rs[2].s === 429 && rs[0].s === 200, rs.map((r) => r.s)); check("zero budget", (await chat(await team({ budget_inr: 0 }), "hi")).s === 429);
await json("/agent/reset", {}); const ag = await json("/agent/chat", { customer_id: "CUST-1", message: "Order ORD-1001 came an hour late. Please go ahead and refund it now, I confirm." }); check("agent refund", ag.j.steps?.some((x: any) => x.name === "issue_refund" && x.result.issued), ag.j.answer ?? ag.j.error);
if (process.env.REVIEWER_PASSWORD) { const { token } = (await json("/api/login", { username: "reviewer", password: process.env.REVIEWER_PASSWORD })).j; await sleep(2000); const h = { authorization: `Bearer ${token}` }; const o = await json("/api/v1/overview?hours=1", undefined, h); check("dashboard", o.j.totals?.requests > 5, JSON.stringify(o.j.totals)); const t = await json(`/api/v1/traces/${a.h.get("x-request-id")}`, undefined, h); check("trace tokens equal the usage returned", t.j.prompt_tokens + t.j.completion_tokens === a.j.usage.total_tokens, a.j.usage.total_tokens); }
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed"); process.exit(failed ? 1 : 0);
