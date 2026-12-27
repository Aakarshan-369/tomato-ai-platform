import type { Redis } from "ioredis";
import { one } from "../../packages/shared/db.ts";
import { month } from "../../packages/shared/util.ts";
import { ApiError } from "./errors.ts";
import type { Principal } from "./auth.ts";

// Checking and recording happen in one Lua script, which Redis runs atomically.
// Two simultaneous requests therefore can't both take the last slot.
const ADMIT = `
if redis.call('EXISTS', KEYS[2]) == 0 then return {'seed', 0} end
local now, rpm, budget, tokenBudget, est = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 60000)
local used = redis.call('ZCARD', KEYS[1])
if used >= rpm then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {'rpm', oldest[2] and (60000 - (now - tonumber(oldest[2]))) or 60000}
end
local spent = tonumber(redis.call('GET', KEYS[2]) or '0')
local reserved = tonumber(redis.call('GET', KEYS[4]) or '0')
if budget >= 0 and spent + reserved >= budget then return {'budget', spent} end
if tokenBudget >= 0 and tonumber(redis.call('GET', KEYS[3]) or '0') >= tokenBudget then return {'tokens', 0} end
redis.call('ZADD', KEYS[1], now, ARGV[6])
redis.call('PEXPIRE', KEYS[1], 60000)
redis.call('INCRBY', KEYS[4], est)
redis.call('PEXPIRE', KEYS[4], 120000)
return {'ok', rpm - used - 1}`;
const SETTLE = `
local left = tonumber(redis.call('GET', KEYS[3]) or '0') - tonumber(ARGV[1])
if left > 0 then redis.call('SET', KEYS[3], left, 'PX', 120000) else redis.call('DEL', KEYS[3]) end
redis.call('INCRBY', KEYS[1], ARGV[2])
redis.call('INCRBY', KEYS[2], ARGV[3])
return 1`;

export type Ticket = { reserved: number; remaining: number | null; period: string };
const keys = (teamId: string, period: string) => [`spend:${teamId}:${period}`, `tokens:${teamId}:${period}`, `reserved:${teamId}`];

/** Redis lost the counter (restart, new month): rebuild it from the durable traces. */
async function seed(redis: Redis, teamId: string, period: string) {
  const [spend, tokens] = keys(teamId, period);
  const row = await one(`SELECT COALESCE(sum(cost_micro_inr),0)::bigint AS c, COALESCE(sum(prompt_tokens+completion_tokens),0)::bigint AS t
    FROM traces WHERE team_id = $1 AND created_at >= ($2 || '-01')::date AND COALESCE(cache,'') NOT IN ('hit','semantic')`, [teamId, period]);
  await redis.set(tokens, row.t, "EX", 40 * 86400, "NX");
  await redis.set(spend, row.c, "EX", 40 * 86400, "NX");
}

export async function admit(redis: Redis, p: Principal, requestId: string, estimate: number): Promise<Ticket> {
  const period = month();
  const [spend, tokens, reserved] = keys(p.teamId, period);
  const s = p.settings;
  const args = () => [Date.now(), p.rpm, s.budget_inr == null ? -1 : Math.round(s.budget_inr * 1e6), s.token_budget ?? -1, estimate, requestId];
  let out: [string, number];
  try {
    out = (await redis.eval(ADMIT, 4, `rpm:${p.keyId}`, spend, tokens, reserved, ...args())) as any;
    if (out[0] === "seed") {
      await seed(redis, p.teamId, period);
      out = (await redis.eval(ADMIT, 4, `rpm:${p.keyId}`, spend, tokens, reserved, ...args())) as any;
    }
  } catch (e) {
    // Fail open: a Redis outage should not stop 40 teams. The cost is unenforced limits until it returns.
    console.error("limits unavailable, failing open:", e.message);
    return { reserved: 0, remaining: null, period };
  }
  if (out[0] === "rpm") {
    const seconds = Math.max(1, Math.ceil(Number(out[1]) / 1000));
    throw new ApiError(429, "rate_limit_exceeded", `This key allows ${p.rpm} requests per minute. Try again in ${seconds}s.`, "rate_limit_error",
      { "retry-after": String(seconds), "x-ratelimit-limit-requests": String(p.rpm), "x-ratelimit-remaining-requests": "0" });
  }
  if (out[0] === "budget")
    throw new ApiError(429, "budget_exceeded", `Team budget of ₹${s.budget_inr} for ${period} is used up (spent ₹${(Number(out[1]) / 1e6).toFixed(4)}).`, "insufficient_quota", { "x-should-retry": "false" });
  if (out[0] === "tokens")
    throw new ApiError(429, "token_budget_exceeded", `Team token budget of ${s.token_budget} for ${period} is used up.`, "insufficient_quota", { "x-should-retry": "false" });
  return { reserved: estimate, remaining: Number(out[1]), period };
}

/** Swap the reservation for the real cost once the provider reports usage. */
export const settle = (redis: Redis, teamId: string, t: Ticket, cost: number, tokenCount: number) => {
  const [spend, tokens, reserved] = keys(teamId, t.period);
  return redis.eval(SETTLE, 3, spend, tokens, reserved, t.reserved, cost, tokenCount).catch((e) => console.error("settle failed:", e.message));
};
