import { Redis } from "ioredis";
import { env } from "./env.ts";

/** Fails fast when Redis is down, so a request never hangs on it. */
export const makeRedis = (blocking = false) => {
  const r = new Redis(env.redisUrl, {
    maxRetriesPerRequest: blocking ? null : 1, enableOfflineQueue: blocking,
    ...(blocking ? {} : { commandTimeout: 500 }), retryStrategy: (n) => Math.min(n * 200, 3000),
  });
  r.on("error", (e) => console.error("redis:", e.message));
  return r;
};
export const STREAM_TRACES = "stream:traces";
export const STREAM_JOBS = "stream:jobs";
export const CHANNEL_CONFIG = "config-changed";
