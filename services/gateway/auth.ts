import { one, q } from "../../packages/shared/db.ts";
import { CHANNEL_CONFIG, makeRedis } from "../../packages/shared/redis.ts";
import { sha256, safeEqual } from "../../packages/shared/util.ts";
import { env } from "../../packages/shared/env.ts";
import { ApiError } from "./errors.ts";

export type Policy = "cheapest" | "fastest" | "best";
export type RouteConfig = { policy?: Policy; models?: string[]; ab?: { a: string; b: string; percent_b: number }; shadow?: { model: string; percent: number } };
export type TeamSettings = {
  policy?: Policy; budget_inr?: number | null; token_budget?: number | null; blocked_topics?: string[];
  cache?: { enabled?: boolean; threshold?: number; ttl_seconds?: number };
};
export type Principal = { teamId: string; teamName: string; settings: TeamSettings; routes: Record<string, RouteConfig>; keyId: string; rpm: number; internal: boolean };

// Config is cached in memory so an authenticated request touches Postgres zero times.
// The control plane publishes on Redis after each write, which clears these immediately; the TTL is the safety net.
const TTL = 60_000;
const principals = new Map<string, { at: number; value: Principal }>();
const prompts = new Map<string, { at: number; value: PromptVersion }>();
export type PromptVersion = { name: string; version: number; template: string; variables: string[] };

export function listenForConfigChanges() {
  const sub = makeRedis(true);
  sub.subscribe(CHANNEL_CONFIG).catch(() => {});
  sub.on("message", () => { principals.clear(); prompts.clear(); });
}

const loadTeam = async (teamId: string) => {
  const team = await one(`SELECT id, name, settings FROM teams WHERE id = $1`, [teamId]);
  if (!team) return undefined;
  const routes = await q(`SELECT name, config FROM routes WHERE team_id = $1`, [teamId]);
  return { teamId: team.id, teamName: team.name, settings: team.settings, routes: Object.fromEntries(routes.map((r) => [r.name, r.config])) };
};

export async function authenticate(headers: Record<string, any>): Promise<Principal> {
  // Our own eval runner acts on behalf of a team without knowing its key (we only store hashes).
  const internal = headers["x-internal-token"];
  if (typeof internal === "string" && safeEqual(internal, env.internalToken)) {
    const team = await loadTeam(String(headers["x-team-id"]));
    if (!team) throw new ApiError(404, "team_not_found", "Unknown team");
    return { ...team, keyId: "internal", rpm: 1_000_000, internal: true };
  }
  const key = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "")?.[1];
  if (!key) throw new ApiError(401, "missing_api_key", "Send your team API key as: Authorization: Bearer <key>", "authentication_error");
  const hash = sha256(key);
  const hit = principals.get(hash);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const row = await one(`SELECT id, team_id, rpm FROM api_keys WHERE hash = $1 AND revoked_at IS NULL`, [hash]);
  const team = row && (await loadTeam(row.team_id));
  if (!row || !team) throw new ApiError(401, "invalid_api_key", "This API key is not valid or has been revoked", "authentication_error");
  const value: Principal = { ...team, keyId: row.id, rpm: row.rpm, internal: false };
  if (principals.size > 5000) principals.clear();
  principals.set(hash, { at: Date.now(), value });
  return value;
}

export async function loadPrompt(teamId: string, name: string, version?: number): Promise<PromptVersion> {
  const k = `${teamId}|${name}|${version ?? "live"}`;
  const hit = prompts.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await one<PromptVersion>(
    `SELECT p.name, v.version, v.template, v.variables FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id
     WHERE p.team_id = $1 AND p.name = $2 AND v.version = COALESCE($3::int, p.live_version)`, [teamId, name, version ?? null]);
  if (!value) throw new ApiError(404, "prompt_not_found", `No ${version ? `version ${version}` : "live version"} of prompt "${name}"`);
  prompts.set(k, { at: Date.now(), value });
  return value;
}
export function renderPrompt(p: { template: string; variables: string[] }, vars: Record<string, unknown> = {}) {
  const missing = p.variables.filter((v) => vars[v] === undefined);
  if (missing.length) throw new ApiError(400, "missing_prompt_variables", `Missing prompt variables: ${missing.join(", ")}`);
  return p.template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, n) => String(vars[n] ?? ""));
}
