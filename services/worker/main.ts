import { hostname } from "node:os";
import { env, requireEnv } from "../../packages/shared/env.ts";
import { q, one } from "../../packages/shared/db.ts";
import { makeRedis, STREAM_JOBS, STREAM_TRACES } from "../../packages/shared/redis.ts";
import { sleep } from "../../packages/shared/util.ts";
import { runEval, runShadow } from "./jobs.ts";

requireEnv("internalToken");
const redis = makeRedis(true), me = `${hostname()}-${process.pid}`;
const COLUMNS = ["id", "created_at", "team_id", "key_id", "session_id", "kind", "route", "policy", "requested_model", "provider", "model", "stream", "http_status", "error_code", "prompt_tokens", "completion_tokens", "usage_estimated",
  "cost_micro_inr", "latency_ms", "ttfb_ms", "overhead_ms", "cache", "cache_similarity", "fallback", "attempts", "guardrails", "spans", "prompt_name", "prompt_version", "ab_variant", "input", "output"];

type Entry = [id: string, fields: string[]];
const group = (stream: string, name: string) => redis.xgroup("CREATE", stream, name, "0", "MKSTREAM").catch((e) => { if (!/BUSYGROUP/.test(e.message)) throw e; });

/** At-least-once delivery: acknowledge only after the write commits. Duplicates are absorbed by the primary key. */
async function writeTraces(entries: Entry[]) {
  const rows = entries.flatMap(([, f]) => { try { return [JSON.parse(f[1])]; } catch { return []; } });
  if (rows.length) await q(`INSERT INTO traces (${COLUMNS.join(",")}) SELECT ${COLUMNS.join(",")} FROM jsonb_populate_recordset(null::traces, $1::jsonb) ON CONFLICT (id) DO NOTHING`,
    // Postgres text cannot hold NUL, and one bad row must not block the batch.
    [JSON.stringify(rows.map((r) => ({ prompt_tokens: 0, completion_tokens: 0, cost_micro_inr: 0, kind: "user", ...r }))).replaceAll("\\u0000", "")]);
}
async function traceLoop() {
  const r = makeRedis(true);
  for (;;) {
    try {
      await group(STREAM_TRACES, "writers");
      // First take over anything a crashed worker read but never acknowledged.
      const [, stale] = (await r.xautoclaim(STREAM_TRACES, "writers", me, 30_000, "0", "COUNT", 200)) as any;
      const fresh = stale.length ? null : ((await r.xreadgroup("GROUP", "writers", me, "COUNT", 200, "BLOCK", 5000, "STREAMS", STREAM_TRACES, ">")) as any);
      const entries: Entry[] = stale.length ? stale.filter((e: any) => e[1]) : fresh?.[0]?.[1] ?? [];
      if (!entries.length) continue;
      try { await writeTraces(entries); }
      catch (e) {
        if (!/^(22|23)/.test(e.code ?? "")) throw e;              // Postgres is down: leave them pending and retry
        for (const one of entries) await writeTraces([one]).catch((x) => redis.xadd("stream:traces:dead", "MAXLEN", "~", 1000, "*", "d", one[1][1], "error", x.message));
      }
      await r.xack(STREAM_TRACES, "writers", ...entries.map((e) => e[0]));
    } catch (e) { console.error("trace writer:", e.message); await sleep(2000); }
  }
}
async function jobLoop() {
  const r = makeRedis(true);
  for (;;) {
    try {
      await group(STREAM_JOBS, "runners");
      const got = (await r.xreadgroup("GROUP", "runners", me, "COUNT", 1, "BLOCK", 5000, "STREAMS", STREAM_JOBS, ">")) as any;
      for (const [id, f] of got?.[0]?.[1] ?? []) {
        const job = JSON.parse(f[1]);
        try { if (job.type === "eval") void runEval(job.run_id); else if (job.type === "shadow") await runShadow(job); }
        catch (e) { console.error("job failed:", e.message); }
        await r.xack(STREAM_JOBS, "runners", id);
      }
    } catch (e) { console.error("job runner:", e.message); await sleep(2000); }
  }
}
// Postgres remembers every eval run, so a restart picks up where it stopped even if Redis lost the queue.
async function resume() {
  for (let i = 0; i < 30; i++) try {
    if (await one(`SELECT to_regclass('eval_runs') AS t`).then((r) => r.t)) { for (const r of await q(`SELECT id FROM eval_runs WHERE status IN ('queued','running')`)) void runEval(r.id); return; }
    await sleep(1000);
  } catch { await sleep(2000); }
}
console.log(`worker ${me} using gateway ${env.gatewayUrl}`);
void resume(); void traceLoop(); void jobLoop();
