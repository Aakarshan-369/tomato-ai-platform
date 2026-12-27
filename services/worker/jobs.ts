import { env } from "../../packages/shared/env.ts";
import { costMicroInr, findModel } from "../../packages/shared/models.ts";
import { one, q } from "../../packages/shared/db.ts";
import { sleep } from "../../packages/shared/util.ts";

type Reply = { text: string; ms: number; cost: number; model: string };
const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
/** Word overlap from 0 to 1: a cheap first signal of whether two answers agree. */
export const agreement = (a: string, b: string) => { const x = words(a), y = words(b), both = [...x].filter((w) => y.has(w)).length; return x.size + y.size ? (2 * both) / (x.size + y.size) : 1; };

/** Evals and shadows go through the gateway like any other traffic, so they are priced, limited by budget and traced. */
async function ask(teamId: string, body: object, kind: string): Promise<Reply> {
  for (let attempt = 0; ; attempt++) {
    const t = performance.now();
    const res = await fetch(`${env.gatewayUrl}/v1/chat/completions`, {
      method: "POST", signal: AbortSignal.timeout(90_000), body: JSON.stringify(body),
      // No fallback and no cache: otherwise we would be measuring a different model, or a stored answer.
      headers: { "content-type": "application/json", "x-internal-token": env.internalToken, "x-team-id": teamId, "x-tomato-kind": kind, "x-tomato-no-fallback": "true", "x-tomato-cache": "bypass" },
    });
    const json: any = await res.json();
    if (res.ok) {
      const ms = Math.round(performance.now() - t), m = findModel(json.model)!;
      return { text: json.choices[0].message.content ?? "", ms, cost: costMicroInr(m, json.usage.prompt_tokens, json.usage.completion_tokens), model: json.model };
    }
    if (res.status !== 503 || attempt >= 5) throw new Error(json.error?.message ?? `HTTP ${res.status}`);
    await sleep(Math.min(60_000, Math.max(2, Number(res.headers.get("retry-after")) || 2 ** attempt) * 1000 + 500));      // free tiers allow about 10 requests a minute
  }
}
async function grade(teamId: string, item: any, output: string): Promise<boolean> {
  const got = output.trim().toLowerCase(), want = String(item.expected).trim().toLowerCase();
  if (item.check === "exact") return got === want;
  if (item.check !== "judge") return got.includes(want);
  const r = await ask(teamId, { model: "auto:best", temperature: 0, max_tokens: 20, messages: [{ role: "user", content: `Does the answer mean the same as the reference? Reply YES or NO.\nReference: ${item.expected}\nAnswer: ${output}` }] }, "eval");
  return /^\W*yes/i.test(r.text);
}
const active = new Set<string>();
export async function runEval(runId: string) {
  if (active.has(runId)) return;
  active.add(runId);
  try {
    const run = await one(`SELECT r.*, p.name AS prompt, d.items FROM eval_runs r JOIN prompts p ON p.id = r.prompt_id JOIN datasets d ON d.id = r.dataset_id WHERE r.id = $1 AND r.status IN ('queued','running')`, [runId]);
    if (!run) return;
    await q(`UPDATE eval_runs SET status = 'running' WHERE id = $1`, [runId]);
    const done = new Set((await q(`SELECT version, model, item FROM eval_results WHERE run_id = $1`, [runId])).map((r) => `${r.version}|${r.model}|${r.item}`));
    // One lane per model: models run side by side while each provider sees one request at a time.
    await Promise.all(run.models.map(async (model: string) => {
      for (const [item, c] of run.items.entries()) for (const version of run.versions) {
        if (done.has(`${version}|${model}|${item}`)) continue;
        let r: Partial<Reply> = {}, passed: boolean | null = null, error: string | null = null;
        try {
          r = await ask(run.team_id, { model, temperature: 0, max_tokens: 300, prompt: { name: run.prompt, version, variables: c.variables }, ...(c.input ? { messages: [{ role: "user", content: c.input }] } : {}) }, "eval");
          passed = await grade(run.team_id, c, r.text!);
        } catch (e) { error = e.message; }                        // an error is recorded as an error, never as a wrong answer
        await q(`INSERT INTO eval_results VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [runId, version, model, item, passed, r.text ?? null, error, r.ms ?? null, r.cost ?? null]);
      }
    }));
    await q(`UPDATE eval_runs SET status = 'done', finished_at = now() WHERE id = $1`, [runId]);
  } catch (e) { console.error("eval failed:", e.message); await q(`UPDATE eval_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [runId, e.message]).catch(() => {}); }
  finally { active.delete(runId); }
}
export async function runShadow(j: any) {
  let r: Partial<Reply> = {}, error: string | null = null;
  try { r = await ask(j.team_id, { ...j.body, route: undefined, model: j.shadow_model }, "shadow"); } catch (e) { error = e.message; }
  await q(`INSERT INTO shadow_results (trace_id, team_id, route, primary_model, shadow_model, primary_latency_ms, shadow_latency_ms, primary_cost, shadow_cost, agreement, primary_output, shadow_output, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
    [j.trace_id, j.team_id, j.route, j.primary_model, j.shadow_model, j.primary_latency_ms, r.ms ?? null, j.primary_cost, r.cost ?? null, r.text != null ? agreement(j.primary_output, r.text) : null, j.primary_output?.slice(0, 2000), r.text?.slice(0, 2000) ?? null, error]);
}
