import type { Redis } from "ioredis";
import { STREAM_TRACES } from "../../packages/shared/redis.ts";

/** Traces leave the request path here: they go into memory and a timer ships them to Redis. No request ever awaits this. */
const queue: string[] = [];
const MAX = 5000;
let dropped = 0;
export const emitTrace = (t: Record<string, unknown>) => { if (queue.length >= MAX) { queue.shift(); dropped++; } queue.push(JSON.stringify(t)); };
export const traceStats = () => ({ buffered: queue.length, dropped });

async function flush(redis: Redis) {
  while (queue.length) {
    const batch = queue.slice(0, 200);
    const pipe = redis.pipeline();
    for (const t of batch) pipe.xadd(STREAM_TRACES, "MAXLEN", "~", 50_000, "*", "d", t);
    const res = await pipe.exec();
    if (!res || res.some(([e]) => e)) throw new Error("trace stream write failed");
    queue.splice(0, batch.length);
  }
}
export function startTraceShipper(redis: Redis) {
  let busy = false;
  setInterval(async () => { if (busy || !queue.length) return; busy = true; try { await flush(redis); } catch { /* kept in memory, retried next tick */ } finally { busy = false; } }, 100);
  return () => flush(redis).catch(() => {});
}
