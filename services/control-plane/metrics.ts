import { one, q } from "../../packages/shared/db.ts";
import { month } from "../../packages/shared/util.ts";

const RUPEES = "1000000.0";
export const overview = async (hours = 24) => {
  const w = [hours], since = `created_at > now() - make_interval(hours => $1)`;
  const [totals, teams, models, series, budgets] = await Promise.all([
    one(`SELECT count(*)::int AS requests, percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) AS overhead_p95,
      avg((http_status >= 500)::int)::float AS error_rate, avg((http_status = 429)::int)::float AS throttled_rate, avg(fallback::int)::float AS fallback_rate,
      (count(*) FILTER (WHERE cache IN ('hit','semantic')))::float / NULLIF(count(*) FILTER (WHERE cache IN ('hit','semantic','miss')),0) AS cache_hit_rate,
      sum(cost_micro_inr)/${RUPEES} AS spend_inr, sum(prompt_tokens+completion_tokens)::bigint AS tokens FROM traces WHERE ${since}`, w),
    q(`SELECT t.id, t.name, count(r.*)::int AS requests, COALESCE(sum(r.cost_micro_inr),0)/${RUPEES} AS spend_inr, COALESCE(sum(r.prompt_tokens+r.completion_tokens),0)::bigint AS tokens,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95, avg((r.http_status >= 500)::int)::float AS error_rate,
      (count(*) FILTER (WHERE cache IN ('hit','semantic')))::float / NULLIF(count(*) FILTER (WHERE cache IN ('hit','semantic','miss')),0) AS cache_hit_rate
      FROM teams t JOIN traces r ON r.team_id = t.id AND r.${since} GROUP BY t.id ORDER BY spend_inr DESC, requests DESC LIMIT 50`, w),
    q(`SELECT model, count(*)::int AS requests, percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95, sum(cost_micro_inr)/${RUPEES} AS spend_inr
      FROM traces WHERE ${since} AND model IS NOT NULL AND provider <> 'cache' GROUP BY model ORDER BY requests DESC`, w),
    q(`SELECT date_bin(make_interval(mins => $1 * 60 / 24), created_at, timestamptz '2026-01-01') AS t, count(*)::int AS requests, (count(*) FILTER (WHERE http_status >= 500))::int AS errors,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95 FROM traces WHERE ${since} GROUP BY 1 ORDER BY 1`, w),
    q(`SELECT t.id, t.name, (t.settings->>'budget_inr')::float AS budget_inr, COALESCE(sum(r.cost_micro_inr),0)/${RUPEES} AS spent_inr FROM teams t LEFT JOIN traces r ON r.team_id = t.id AND r.created_at >= ($1 || '-01')::date
      WHERE t.settings->>'budget_inr' IS NOT NULL GROUP BY t.id ORDER BY 4 DESC LIMIT 20`, [month()]),
  ]);
  return { totals, teams, models, series, budgets };
};
export const spendByTeam = (from: string, to: string) => q(`SELECT t.name AS team, count(*)::int AS requests, sum(r.cost_micro_inr)/${RUPEES} AS spend_inr, sum(r.prompt_tokens+r.completion_tokens)::bigint AS tokens
  FROM traces r JOIN teams t ON t.id = r.team_id WHERE r.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND r.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') GROUP BY t.name ORDER BY spend_inr DESC LIMIT 50`, [from, to]);
export const abReport = (team: string, route: string) => q(`SELECT ab_variant AS variant, model, count(*)::int AS requests, percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95,
  avg((http_status >= 400)::int)::float AS error_rate, avg(cost_micro_inr)/${RUPEES} AS avg_cost_inr, avg(f.score)::float AS avg_feedback, count(f.score)::int AS feedback_count
  FROM traces t LEFT JOIN feedback f ON f.trace_id = t.id WHERE t.team_id = $1 AND route = $2 AND ab_variant IS NOT NULL GROUP BY 1,2 ORDER BY 1`, [team, route]);
export const shadowReport = (team?: string) => q(`SELECT s.team_id, s.route, primary_model, shadow_model, count(*)::int AS samples, avg(agreement)::float AS avg_agreement,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY primary_latency_ms) AS primary_p50, percentile_cont(0.5) WITHIN GROUP (ORDER BY shadow_latency_ms) AS shadow_p50,
  avg(primary_cost)/${RUPEES} AS primary_cost_inr, avg(shadow_cost)/${RUPEES} AS shadow_cost_inr, count(error)::int AS errors
  FROM shadow_results s WHERE $1::text IS NULL OR team_id = $1 GROUP BY 1,2,3,4 ORDER BY samples DESC`, [team ?? null]);
export const evalReport = (runId: string) => q(`SELECT version, model, count(*)::int AS items, avg(passed::int)::float AS accuracy, count(error)::int AS errors,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95, sum(cost_micro_inr)/${RUPEES} AS cost_inr
  FROM eval_results WHERE run_id = $1 GROUP BY version, model ORDER BY version, model`, [runId]);
