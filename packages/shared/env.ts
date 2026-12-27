// All configuration comes from environment variables. Nothing secret lives in the repo.
const e = process.env;
export const env = {
  databaseUrl: e.DATABASE_URL ?? "postgres://tomato:tomato@localhost:5433/tomato",
  redisUrl: e.REDIS_URL ?? "redis://localhost:6380",
  gatewayPort: Number(e.PORT ?? 8080),
  controlPort: Number(e.CONTROL_PORT ?? 8081),
  agentPort: Number(e.AGENT_PORT ?? 8082),
  controlUrl: e.CONTROL_URL ?? "http://127.0.0.1:8081",
  agentUrl: e.AGENT_URL ?? "http://127.0.0.1:8082",
  gatewayUrl: e.GATEWAY_URL ?? "http://127.0.0.1:8080",
  mockUrl: e.MOCK_URL ?? "http://127.0.0.1:8090",
  /** Shared by our own services only (eval runner, shadow runner). */
  internalToken: e.INTERNAL_TOKEN ?? "",
  sessionSecret: e.SESSION_SECRET ?? "",
  adminPassword: e.ADMIN_PASSWORD ?? "",
  reviewerPassword: e.REVIEWER_PASSWORD ?? "",
  agentApiKey: e.AGENT_API_KEY ?? "",
  evalHooks: e.ENABLE_EVAL_HOOKS === "true",
  mockProviders: e.MOCK_PROVIDERS === "true",
  usdInr: Number(e.USD_INR ?? 90),
  providerTimeoutMs: Number(e.PROVIDER_TIMEOUT_MS ?? 12000),
};
export function requireEnv(...names: (keyof typeof env)[]) {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) { console.error(`Missing required configuration: ${missing.join(", ")}`); process.exit(1); }
}
