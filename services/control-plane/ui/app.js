const $ = (s, r = document) => r.querySelector(s), app = $("#app"), dlg = $("#dlg");
let token = localStorage.getItem("tomato_token");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const toast = (m) => { $("#toast").textContent = m; $("#toast").classList.add("on"); clearTimeout(toast.t); toast.t = setTimeout(() => $("#toast").classList.remove("on"), 3200); };
const inr = (v) => v == null ? "–" : `₹${Number(v) < 1 && Number(v) > 0 ? Number(v).toFixed(4) : Number(v).toFixed(2)}`, ms = (v) => v == null ? "–" : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`, pct = (v) => v == null ? "–" : `${(v * 100).toFixed(1)}%`, n = (v) => Number(v ?? 0).toLocaleString("en-IN");
async function api(path, method = "GET", body) {
  const r = await fetch(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { logout(); throw new Error("Session ended"); }
  if (!r.ok) throw new Error(j.error?.message ?? `HTTP ${r.status}`);
  return j;
}
const table = (cols, rows, attr = () => "") => rows.length ? `<table><tr>${cols.map((c) => `<th>${c[0]}</th>`).join("")}</tr>${rows.map((r) => `<tr ${attr(r)}>${cols.map((c) => `<td>${c[1](r)}</td>`).join("")}</tr>`).join("")}</table>` : `<p class="sub">Nothing here yet.</p>`;
const form = (el) => Object.fromEntries(new FormData(el));
const act = (sel, ev, fn, root = app) => root.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, async (e) => { e.preventDefault(); try { await fn(el, e); } catch (x) { toast(x.message); } }));
const options = (list, cur) => list.map((x) => { const [v, l] = Array.isArray(x) ? x : [x, x]; return `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(l)}</option>`; }).join("");
const state = (s) => `<span class="pill ${s >= 500 ? "bad" : s >= 400 ? "warn" : "ok"}">${s}</span>`;
const POL = [["cheapest", "Cheapest"], ["fastest", "Fastest"], ["best", "Best quality"]];

const pages = {
  async overview() {
    const hours = Number(sessionStorage.hours ?? 24), [o, m, p] = await Promise.all([api(`/overview?hours=${hours}`), api("/models"), api("/pipeline")]), t = o.totals;
    const max = Math.max(1, ...o.series.map((s) => s.requests)), W = 1080 / 25;
    app.innerHTML = `<div class="row" style="justify-content:space-between"><div><h1>Overview</h1><p class="sub">Traffic, cost and health across every team.</p></div><select id="h" aria-label="Period">${options([["1", "Last hour"], ["24", "Last 24 hours"], ["168", "Last 7 days"], ["720", "Last 30 days"]], String(hours))}</select></div>
    <div class="tiles">${[["Requests", n(t.requests)], ["p50 latency", ms(t.p50)], ["p95 latency", ms(t.p95)], ["Gateway overhead p95", ms(t.overhead_p95)], ["Error rate (5xx)", pct(t.error_rate)], ["Used a fallback", pct(t.fallback_rate)], ["Cache hit rate", pct(t.cache_hit_rate)], ["Spend", inr(t.spend_inr)]].map(([a, b]) => `<div class="tile"><span>${a}</span><strong>${b}</strong></div>`).join("")}</div>
    <div class="card"><h2>Requests over time</h2><svg viewBox="0 0 1080 150" width="100%" role="img" aria-label="Requests over time">${o.series.map((s, i) => { const h = 115 * s.requests / max, e = 115 * s.errors / max; return `<g><title>${new Date(s.t).toLocaleString()}: ${s.requests} requests, ${s.errors} errors, p95 ${ms(s.p95)}</title><rect x="${i * W}" y="${125 - h}" width="${W - 5}" height="${h}" rx="3" fill="var(--ok)" opacity=".75"/><rect x="${i * W}" y="${125 - e}" width="${W - 5}" height="${e}" fill="var(--red)"/>${i % 4 ? "" : `<text x="${i * W}" y="143">${new Date(s.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</text>`}</g>`; }).join("")}</svg></div>
    <div class="card"><h2>Spend by team</h2>${table([["Team", (r) => esc(r.name)], ["Spend", (r) => inr(r.spend_inr)], ["Tokens", (r) => n(r.tokens)], ["Requests", (r) => n(r.requests)], ["p95", (r) => ms(r.p95)], ["Errors", (r) => pct(r.error_rate)], ["Cache hits", (r) => pct(r.cache_hit_rate)]], o.teams)}</div>
    <div class="card"><h2>Budgets this month</h2>${table([["Team", (r) => esc(r.name)], ["Used", (r) => `${inr(r.spent_inr)} of ${inr(r.budget_inr)}`], ["", (r) => `<div class="bar"><i style="width:${Math.min(100, 100 * r.spent_inr / (r.budget_inr || 1e-9))}%"></i></div>`]], o.budgets)}</div>
    <div class="card"><h2>Models</h2>${table([["Model", (r) => esc(r.id)], ["Circuit", (r) => `<span class="pill ${r.breaker === "closed" ? "ok" : "bad"}">${r.breaker}</span>`], ["Recent latency", (r) => ms(r.observed_ms)], ["Input / output per 1M", (r) => `$${r.inUsd} / $${r.outUsd}`], ["Requests", (r) => n(o.models.find((x) => x.model === r.id)?.requests)], ["p95", (r) => ms(o.models.find((x) => x.model === r.id)?.p95)]], m.models)}</div>
    <p class="sub">Trace pipeline: ${n(p.pending)} traces waiting to be written.</p>`;
    $("#h").onchange = (e) => { sessionStorage.hours = e.target.value; show(); };
  },
  async teams() {
    const list = await api("/teams"), open = sessionStorage.team;
    app.innerHTML = `<h1>Teams</h1><p class="sub">Each team has its own keys, budget, policy, guardrails and cache.</p>
    <form class="card row" id="new"><label>New team<input name="name" required maxlength="80"></label><label>Policy<select name="policy">${options(POL)}</select></label><label>Budget ₹ a month<input name="budget_inr" type="number" min="0" step="any" value="100"></label><label>Requests a minute<input name="rpm" type="number" min="0" value="60"></label><button class="main">Create team</button></form>
    <div class="card">${table([["Team", (r) => esc(r.name)], ["Policy", (r) => esc(r.settings.policy)], ["Budget", (r) => r.settings.budget_inr == null ? "No limit" : inr(r.settings.budget_inr)], ["Blocked topics", (r) => esc((r.settings.blocked_topics ?? []).join(", ") || "–")], ["Keys", (r) => r.active_keys]], list, (r) => `class="go" data-id="${esc(r.id)}"`)}</div><div id="team"></div>`;
    act("#new", "submit", async (el) => { const f = form(el), r = await api("/teams", "POST", f); showKey(r.api_key); sessionStorage.team = r.id; show(); });
    act("tr.go", "click", async (el) => { sessionStorage.team = el.dataset.id; await team(el.dataset.id); $("#team").scrollIntoView({ behavior: "smooth" }); });
    if (open && list.some((t) => t.id === open)) await team(open);
  },
  async prompts() {
    const [list, teams] = await Promise.all([api("/prompts"), api("/teams")]);
    app.innerHTML = `<h1>Prompt registry</h1><p class="sub">Saving creates a new version. Promoting makes a version live within a second, with no deploy. Rolling back is promoting an older one.</p>
    ${list.map((p) => `<div class="card"><h2>${esc(p.name)} <span class="pill">${esc(p.team)}</span></h2>${p.versions.map((v) => `<div class="row" style="justify-content:space-between"><b>v${v.version} ${v.version === p.live_version ? `<span class="pill ok">live</span>` : ""}</b>${v.version === p.live_version ? "" : `<button data-promote="${esc(p.id)}" data-v="${v.version}">Promote v${v.version}</button>`}</div><pre>${esc(v.template)}</pre>`).join("")}
    <form data-version="${esc(p.id)}"><label>New version. Write variables as {{name}}.<textarea name="template" required></textarea></label><button>Save as new version</button></form></div>`).join("")}
    <form class="card" id="new"><h2>New prompt</h2><div class="grid"><label>Name<input name="name" required></label><label>Team<select name="team_id">${options(teams.map((t) => [t.id, t.name]))}</select></label></div><textarea name="template" required aria-label="Template" placeholder="Summarise this in {{language}}: {{text}}"></textarea><br><button class="main">Create prompt</button></form>`;
    act("[data-promote]", "click", async (el) => { await api(`/prompts/${el.dataset.promote}/promote`, "POST", { version: Number(el.dataset.v) }); toast(`v${el.dataset.v} is live`); show(); });
    act("[data-version]", "submit", async (el) => { const r = await api(`/prompts/${el.dataset.version}/versions`, "POST", form(el)); toast(`Saved v${r.version}`); show(); });
    act("#new", "submit", async (el) => { await api("/prompts", "POST", form(el)); toast("Prompt created"); show(); });
  },
  async evals() {
    const [runs, prompts, sets, m] = await Promise.all([api("/evals"), api("/prompts"), api("/datasets"), api("/models")]);
    app.innerHTML = `<h1>Evals</h1><p class="sub">Runs each prompt version on each model over a dataset, through the gateway, in the background.</p>
    <form class="card" id="run"><h2>New run</h2><div class="grid"><label>Prompt<select name="prompt_id">${options(prompts.map((p) => [p.id, p.name]))}</select></label><label>Dataset<select name="dataset_id">${options(sets.map((d) => [d.id, `${d.name} (${d.items.length} cases)`]))}</select></label><label>Versions<input name="versions" value="1,2"></label></div>
    <div class="row">${m.models.map((x, i) => `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="m" value="${esc(x.id)}" style="width:auto;margin:0" ${m.models.findIndex((y) => y.provider === x.provider) === i && i < 4 ? "checked" : ""}>${esc(x.id)}</label>`).join("")}<button class="main">Start run</button></div></form>
    ${runs.map((r) => `<div class="card"><div class="row" style="justify-content:space-between"><h2>${esc(r.prompt)} on ${esc(r.dataset)} <span class="pill ${r.status === "done" ? "ok" : r.status === "failed" ? "bad" : "warn"}">${esc(r.status)} ${r.done}/${r.total}</span></h2><button data-detail="${esc(r.id)}">See answers</button></div>
    ${table([["Version", (x) => `v${x.version}`], ["Model", (x) => esc(x.model)], ["Accuracy", (x) => pct(x.accuracy)], ["p50", (x) => ms(x.p50)], ["p95", (x) => ms(x.p95)], ["Cost", (x) => inr(x.cost_inr)], ["Errors", (x) => x.errors], ["", (x) => `<button data-promote="${esc(r.prompt_id)}" data-v="${x.version}">Promote v${x.version}</button>`]], r.report)}</div>`).join("")}
    <form class="card" id="set"><h2>New dataset</h2><div class="grid"><label>Name<input name="name" required></label><label>Team<select name="team_id">${options([...new Map(prompts.map((p) => [p.team_id, p.team]))])}</select></label></div><textarea name="items" aria-label="Cases as JSON">[{"variables":{"complaint":"The soup leaked"},"expected":"quality_issue","check":"contains"}]</textarea><p class="sub">Checks: contains, exact, or judge (a model compares the meaning).</p><button>Save dataset</button></form>`;
    act("#run", "submit", async (el) => { const f = new FormData(el); await api("/evals", "POST", { prompt_id: f.get("prompt_id"), dataset_id: f.get("dataset_id"), versions: f.get("versions").split(",").map(Number), models: f.getAll("m") }); toast("Run started"); show(); });
    act("#set", "submit", async (el) => { const f = form(el); await api("/datasets", "POST", { ...f, items: JSON.parse(f.items) }); toast("Dataset saved"); show(); });
    act("[data-promote]", "click", async (el) => { await api(`/prompts/${el.dataset.promote}/promote`, "POST", { version: Number(el.dataset.v) }); toast(`v${el.dataset.v} is live`); });
    act("[data-detail]", "click", async (el) => { const d = await api(`/evals/${el.dataset.detail}`); modal("Answers", table([["Case", (r) => r.item + 1], ["Version", (r) => `v${r.version}`], ["Model", (r) => esc(r.model)], ["Result", (r) => r.error ? `<span class="warn">error</span>` : r.passed ? `<span class="ok">pass</span>` : `<span class="bad">fail</span>`], ["Answer", (r) => `<div style="white-space:normal;max-width:420px">${esc((r.error ?? r.output ?? "").slice(0, 240))}</div>`]], d.results)); });
    if (runs.some((r) => ["queued", "running"].includes(r.status))) refresh(4000);
  },
  async traces() {
    const f = new URLSearchParams(sessionStorage.traces ?? ""), list = await api(`/traces?${f}`);
    app.innerHTML = `<h1>Traces</h1><p class="sub">One per request, written after the client has its answer. Personal data is already removed.</p><div class="row" style="margin-bottom:14px"><label style="display:flex;gap:6px"><input type="checkbox" id="p" style="width:auto;margin:0" ${f.get("problems") ? "checked" : ""}>Only errors and fallbacks</label><input id="s" placeholder="Session id" aria-label="Session id" value="${esc(f.get("session"))}"><button id="r">Refresh</button></div>
    <div class="card">${table([["Time", (r) => new Date(r.created_at).toLocaleTimeString()], ["Team", (r) => esc(r.team)], ["Type", (r) => esc(r.kind)], ["Status", (r) => state(r.http_status)], ["Model", (r) => esc(r.model ?? "–")], ["Cache", (r) => esc(r.cache)], ["Fallback", (r) => r.fallback ? `<span class="warn">yes</span>` : "–"], ["Tokens", (r) => n(r.prompt_tokens + r.completion_tokens)], ["Cost", (r) => inr(r.cost_micro_inr / 1e6)], ["Latency", (r) => ms(r.latency_ms)]], list, (r) => `class="go" data-id="${esc(r.id)}"`)}</div>`;
    const apply = () => { const q = new URLSearchParams(); if ($("#p").checked) q.set("problems", "true"); if ($("#s").value) q.set("session", $("#s").value); sessionStorage.traces = q; show(); };
    $("#p").onchange = apply; $("#r").onclick = apply; $("#s").onchange = apply;
    act("tr.go", "click", (el) => trace(el.dataset.id));
  },
  async experiments() {
    const [s, teams] = await Promise.all([api("/shadow"), api("/teams")]), routes = [];
    for (const t of teams.filter((t) => !t.name.startsWith("Eval ")).slice(0, 15)) for (const r of (await api(`/teams/${t.id}`)).routes) if (r.config.ab) routes.push({ t, r, rows: await api(`/ab/${t.id}/${encodeURIComponent(r.name)}`) });
    app.innerHTML = `<h1>Experiments</h1><p class="sub">Set these up on a team's route. Shadow traffic copies live requests to a candidate model without affecting users. A/B splits users between two models.</p>
    <div class="card"><h2>Shadow comparison</h2>${table([["Route", (r) => esc(r.route)], ["Live", (r) => esc(r.primary_model)], ["Candidate", (r) => esc(r.shadow_model)], ["Samples", (r) => r.samples], ["Word overlap", (r) => pct(r.avg_agreement)], ["p50 live / candidate", (r) => `${ms(r.primary_p50)} / ${ms(r.shadow_p50)}`], ["Cost live / candidate", (r) => `${inr(r.primary_cost_inr)} / ${inr(r.shadow_cost_inr)}`], ["Errors", (r) => r.errors]], s)}</div>
    ${routes.map(({ t, r, rows }) => `<div class="card"><h2>A/B: ${esc(t.name)}, route ${esc(r.name)} <span class="pill">${r.config.ab.percent_b}% on B</span></h2>${table([["Variant", (x) => esc(x.variant.toUpperCase())], ["Model", (x) => esc(x.model)], ["Requests", (x) => x.requests], ["p50", (x) => ms(x.p50)], ["p95", (x) => ms(x.p95)], ["Errors", (x) => pct(x.error_rate)], ["Average cost", (x) => inr(x.avg_cost_inr)], ["Feedback", (x) => x.feedback_count ? `${pct(x.avg_feedback)} of ${x.feedback_count}` : "–"]], rows)}</div>`).join("")}`;
  },
  async playground() {
    const m = await api("/models");
    app.innerHTML = `<h1>Playground</h1><p class="sub">Calls the public endpoint exactly as a team would. Paste a team API key.</p><form class="card" id="f"><div class="grid"><label>API key<input name="key" type="password" autocomplete="off" required value="${esc(sessionStorage.key)}"></label><label>Model<select name="model">${options([["auto", "auto (team policy)"], ["auto:cheapest", "auto:cheapest"], ["auto:fastest", "auto:fastest"], ["auto:best", "auto:best"], ...m.models.map((x) => x.id)])}</select></label><label>Make a provider fail<select name="chaos">${options([["", "None"], ...m.providers])}</select></label></div><textarea name="text" required aria-label="Message">Which city is the capital of Karnataka?</textarea><br><button class="main">Send</button></form><div class="card"><h2>Answer</h2><pre id="a"></pre><pre id="h"></pre></div>`;
    act("#f", "submit", async (el) => {
      const f = form(el); sessionStorage.key = f.key; $("#a").textContent = ""; $("#h").textContent = "";
      const r = await fetch("/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${f.key}`, "content-type": "application/json", ...(f.chaos ? { "x-tomato-chaos": `fail-provider=${f.chaos}` } : {}) }, body: JSON.stringify({ model: f.model, stream: true, messages: [{ role: "user", content: f.text }] }) });
      $("#h").textContent = [`HTTP ${r.status}`, ...[...r.headers].filter(([k]) => /^x-(tomato|request|rate)/.test(k)).map(([k, v]) => `${k}: ${v}`)].join("\n");
      if (!r.ok) { $("#a").textContent = (await r.json()).error.message; return; }
      const rd = r.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = "";
      for (;;) { const { value, done } = await rd.read(); if (done) break; buf += value; const lines = buf.split("\n"); buf = lines.pop(); for (const l of lines) if (l.startsWith("data: {")) { const j = JSON.parse(l.slice(6)); $("#a").textContent += j.choices?.[0]?.delta?.content ?? j.error?.message ?? ""; } }
    });
  },
};
const modal = (title, html) => { dlg.innerHTML = `<div class="row" style="justify-content:space-between"><h2>${esc(title)}</h2><button onclick="dlg.close()">Close</button></div>${html}`; dlg.showModal(); };
const showKey = (k) => modal("Copy this key now", `<p>It is shown once. We only store a hash of it.</p><pre>${esc(k)}</pre>`);
async function trace(id) {
  const t = await api(`/traces/${id}`);
  modal(`Trace ${id}`, `<p>${state(t.http_status)} ${esc(t.team)} · ${esc(t.model ?? "no model")} · ${ms(t.latency_ms)} total, ${ms(t.overhead_ms)} in the gateway · ${t.prompt_tokens} + ${t.completion_tokens} tokens · ${inr(t.cost_micro_inr / 1e6)} ${t.error_code ? `· <span class="bad">${esc(t.error_code)}</span>` : ""}</p>
  <h2>Provider attempts</h2>${table([["Model", (a) => esc(a.model)], ["Outcome", (a) => `<span class="${a.outcome === "ok" ? "ok" : "warn"}">${esc(a.outcome)}</span>`], ["Time", (a) => ms(a.ms)], ["Detail", (a) => `<div style="white-space:normal">${esc(a.error ?? "")}</div>`]], t.attempts ?? [])}
  <h2>Steps</h2>${table([["Step", (a) => esc(a.name)], ["Time", (a) => `${a.ms} ms`]], t.spans ?? [])}
  <h2>Decisions</h2><pre>${esc(JSON.stringify({ route: t.route, policy: t.policy, requested_model: t.requested_model, cache: t.cache, similarity: t.cache_similarity, guardrails: t.guardrails, prompt: t.prompt_name && `${t.prompt_name} v${t.prompt_version}`, ab_variant: t.ab_variant, session: t.session_id }, null, 1))}</pre>
  <h2>Input (redacted)</h2><pre>${esc(t.input)}</pre><h2>Output</h2><pre>${esc(t.output)}</pre>`);
}
async function team(id) {
  const [t, m] = await Promise.all([api(`/teams/${id}`), api("/models")]), s = t.settings, c = s.cache ?? {}, box = $("#team"), ids = m.models.map((x) => x.id), none = [["", "None"], ...ids];
  box.innerHTML = `<form class="card" id="set"><h2>${esc(t.name)}: ${inr(t.spent_inr)} and ${n(t.tokens_used)} tokens used this month</h2><div class="grid"><label>Default policy<select name="policy">${options(POL, s.policy)}</select></label><label>Budget ₹ a month (blank for no limit)<input name="budget_inr" type="number" step="any" min="0" value="${esc(s.budget_inr)}"></label><label>Token budget a month<input name="token_budget" type="number" min="0" value="${esc(s.token_budget)}"></label><label>Blocked topics, comma separated<input name="topics" value="${esc((s.blocked_topics ?? []).join(", "))}"></label><label>Cache<select name="enabled">${options([["true", "On"], ["false", "Off"]], String(c.enabled !== false))}</select></label><label>Similarity needed (0.5 to 1)<input name="threshold" type="number" step="0.01" min="0.5" max="1" value="${c.threshold ?? 0.9}"></label><label>Keep answers for (seconds)<input name="ttl" type="number" min="1" value="${c.ttl_seconds ?? 3600}"></label></div><button class="main">Save settings</button> <button type="button" id="clear">Clear cache</button></form>
  <div class="card"><h2>API keys</h2>${table([["Name", (k) => esc(k.name)], ["Key", (k) => `${esc(k.prefix)}…`], ["Requests a minute", (k) => k.rpm], ["", (k) => k.revoked_at ? "Revoked" : `<button data-revoke="${esc(k.id)}">Revoke</button>`]], t.keys)}<form class="row" id="key" style="margin-top:12px"><label>Name<input name="name" required value="key"></label><label>Requests a minute<input name="rpm" type="number" min="0" value="60"></label><button>Add key</button></form></div>
  <div class="card"><h2>Routes</h2><p class="sub">Call one with model "route:name". A route named "default" applies when no route is given.</p>${table([["Name", (r) => esc(r.name)], ["Policy", (r) => esc(r.config.policy)], ["A/B", (r) => r.config.ab ? esc(`${r.config.ab.a} / ${r.config.ab.b} (${r.config.ab.percent_b}%)`) : "–"], ["Shadow", (r) => r.config.shadow ? esc(`${r.config.shadow.model} (${r.config.shadow.percent}%)`) : "–"], ["", (r) => `<button data-del="${esc(r.name)}">Delete</button>`]], t.routes)}
  <form id="route" style="margin-top:12px"><div class="grid"><label>Name<input name="name" required value="default" pattern="[A-Za-z0-9_\\-]+"></label><label>Policy<select name="policy">${options(POL)}</select></label><label>A/B model A<select name="a">${options(none)}</select></label><label>A/B model B<select name="b">${options(none)}</select></label><label>Percent on B<input name="pb" type="number" min="0" max="100" value="50"></label><label>Shadow model<select name="sm">${options(none)}</select></label><label>Percent shadowed<input name="sp" type="number" min="0" max="100" value="100"></label></div><button>Save route</button></form></div>`;
  act("#set", "submit", async (el) => { const f = form(el); await api(`/teams/${id}`, "PATCH", { policy: f.policy, budget_inr: f.budget_inr, token_budget: f.token_budget, blocked_topics: f.topics.split(",").map((x) => x.trim()).filter(Boolean), cache: { enabled: f.enabled === "true", threshold: f.threshold, ttl_seconds: f.ttl } }); toast("Saved. Live now."); show(); }, box);
  act("#clear", "click", async () => toast(`Cleared ${(await api(`/teams/${id}/cache`, "DELETE")).cleared} cache entries`), box);
  act("#key", "submit", async (el) => { showKey((await api(`/teams/${id}/keys`, "POST", form(el))).api_key); await team(id); }, box);
  act("[data-revoke]", "click", async (el) => { if (confirm("Revoke this key? Anything using it stops working immediately.")) { await api(`/keys/${el.dataset.revoke}`, "DELETE"); await team(id); } }, box);
  act("[data-del]", "click", async (el) => { await api(`/teams/${id}/routes/${encodeURIComponent(el.dataset.del)}`, "DELETE"); await team(id); }, box);
  act("#route", "submit", async (el) => { const f = form(el); await api(`/teams/${id}/routes/${encodeURIComponent(f.name)}`, "PUT", { policy: f.policy, ...(f.a && f.b ? { ab: { a: f.a, b: f.b, percent_b: f.pb } } : {}), ...(f.sm ? { shadow: { model: f.sm, percent: f.sp } } : {}) }); toast("Route saved. Live now."); await team(id); }, box);
}
let timer; const refresh = (t) => { clearTimeout(timer); timer = setTimeout(() => { if (!dlg.open && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) show(); else refresh(t); }, t); };
function logout() { localStorage.removeItem("tomato_token"); token = null; login(); }
function login() {
  $("#nav").innerHTML = ""; $("#out").hidden = true;
  app.innerHTML = `<form class="card login"><h1>Log in</h1><p class="sub">Reviewer login details are in the README.</p><label>Username<input name="username" value="reviewer" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button class="main">Log in</button></form>`;
  act("form", "submit", async (el) => { const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(form(el)) }), j = await r.json(); if (!r.ok) throw new Error(j.error.message); token = j.token; localStorage.setItem("tomato_token", token); show(); });
}
async function show() {
  clearTimeout(timer); if (!token) return login();
  const cur = pages[location.hash.slice(1)] ? location.hash.slice(1) : "overview";
  $("#out").hidden = false; $("#nav").innerHTML = Object.keys(pages).map((p) => `<a href="#${p}" class="${p === cur ? "on" : ""}">${p[0].toUpperCase() + p.slice(1)}</a>`).join("");
  try { await pages[cur](); } catch (e) { toast(e.message); if (token && !app.innerHTML) app.innerHTML = `<p class="sub">${esc(e.message)}</p>`; }
}
$("#out").onclick = logout; addEventListener("hashchange", show); show();
