// Load test: N concurrent streams through the gateway. Overhead = total time minus time spent waiting for providers, taken from each request's own trace.
// Usage: BASE=http://localhost:8080 ADMIN_PASSWORD=... node scripts/load.ts [concurrency] [requests]
const BASE = process.env.BASE ?? "http://127.0.0.1:8080", C = Number(process.argv[2] ?? 50), N = Number(process.argv[3] ?? 1000);
const post = async (p: string, b: object, h = {}) => (await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) })).json() as any;
const { token } = await post("/api/login", { username: "admin", password: process.env.ADMIN_PASSWORD });
const t = await post("/api/eval/team", { rpm: 1_000_000, budget_inr: 100_000 });
const auth = { authorization: `Bearer ${t.api_key}`, "content-type": "application/json" };
await fetch(`${BASE}/api/v1/teams/${t.team_id}`, { method: "PATCH", headers: { ...auth, authorization: `Bearer ${token}` }, body: JSON.stringify({ cache: { enabled: process.env.CACHE === "on" } }) });
const ttfb: number[] = [], total: number[] = []; let ok = 0, bad = 0, next = 0;
const worker = async () => { while (next < N) {
  const i = next++, s = performance.now();
  const r = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: auth, body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: `Load request ${i}: summarise the refund policy for a late order in two lines.` }] }) });
  let first = 0, text = ""; const d = new TextDecoder();
  for await (const p of r.body as any) { first ||= performance.now() - s; text += d.decode(p, { stream: true }); }
  if (r.ok && text.endsWith("data: [DONE]\n\n")) ok++; else bad++;
  ttfb.push(first); total.push(performance.now() - s);
} };
for (let i = 0; i < 20; i++) await fetch(`${BASE}/v1/models`, { headers: auth });
const s = performance.now(); await Promise.all(Array.from({ length: C }, worker)); const secs = (performance.now() - s) / 1000;
await new Promise((r) => setTimeout(r, 2500));
const o: any = await (await fetch(`${BASE}/api/v1/overview?hours=1`, { headers: { authorization: `Bearer ${token}` } })).json(), row = o.teams.find((x: any) => x.id === t.team_id);
const pc = (a: number[], q: number) => Math.round([...a].sort((x, y) => x - y)[Math.floor(q * (a.length - 1))]);
console.log(JSON.stringify({ concurrency: C, requests: N, ok, failed: bad, per_second: Math.round(N / secs), client_ttfb_ms: { p50: pc(ttfb, 0.5), p95: pc(ttfb, 0.95) }, client_total_ms: { p50: pc(total, 0.5), p95: pc(total, 0.95) }, gateway_overhead_p95_ms: o.totals.overhead_p95, traces_written: row?.requests }, null, 2));
