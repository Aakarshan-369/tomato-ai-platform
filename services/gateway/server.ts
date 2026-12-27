import Fastify from "fastify";
import http from "node:http";
import { env, requireEnv } from "../../packages/shared/env.ts";
import { models } from "../../packages/shared/models.ts";
import { makeRedis } from "../../packages/shared/redis.ts";
import { authenticate, listenForConfigChanges } from "./auth.ts";
import { breakerStates } from "./breaker.ts";
import { chat } from "./chat.ts";
import { ApiError } from "./errors.ts";
import { observedLatency } from "./router.ts";
import { startTraceShipper, traceStats } from "./trace.ts";

requireEnv("internalToken");
const redis = makeRedis();
listenForConfigChanges();
const drainTraces = startTraceShipper(redis);

// On a single-port host the gateway is the front door. Paths off the hot path are piped to the other services.
const COLD: [RegExp, string][] = [[/^\/(admin|api|mcp)(\/|\?|$)/, env.controlUrl], [/^\/agent(\/|\?|$)/, env.agentUrl]];
const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });
function forward(req: http.IncomingMessage, res: http.ServerResponse, base: string) {
  const headers = { ...req.headers };
  delete headers["x-internal-token"];
  const up = http.request(`${base}${req.url}`, { method: req.method, headers, agent, timeout: 120_000 }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
  up.on("timeout", () => up.destroy(new Error("timeout")));
  up.on("error", () => { if (!res.headersSent) res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "Service is starting or unavailable", code: "service_unavailable" } })); });
  req.pipe(up);
}

const app = Fastify({
  logger: false, bodyLimit: 4 * 1024 * 1024,     // no request logging: bodies can hold personal data, and traces cover it redacted
  serverFactory: (handler) => http.createServer((req, res) => {
    const cold = COLD.find(([re]) => re.test(req.url ?? ""));
    return cold ? forward(req, res, cold[1]) : handler(req, res);
  }),
});
app.setErrorHandler((e: any, _req, reply) => {
  const err = e instanceof ApiError ? e : new ApiError(e.statusCode ?? 500, e.statusCode === 400 ? "invalid_json" : "internal_error", e.statusCode ? e.message : "Internal gateway error");
  reply.code(err.status).headers(err.headers).send(err.body());
});
app.setNotFoundHandler((req, reply) => reply.code(404).send(new ApiError(404, "not_found", `No route for ${req.method} ${req.url}`).body()));

app.get("/", (_req, reply) => reply.redirect("/admin"));
app.get("/healthz", () => ({ ok: true }));     // deliberately does not touch Postgres or Redis
app.get("/readyz", async (_req, reply) => { const ok = (await redis.ping().catch(() => "")) === "PONG"; return reply.code(ok ? 200 : 503).send({ redis: ok, traces: traceStats() }); });
app.get("/internal/status", async (req) => {
  await authenticateInternal(req.headers);
  return { breakers: breakerStates(), latency_ms: Object.fromEntries(models.map((m) => [m.id, Math.round(observedLatency(m))])), traces: traceStats() };
});
async function authenticateInternal(h: any) { if (!env.internalToken || h["x-internal-token"] !== env.internalToken) throw new ApiError(401, "unauthorized", "Internal only"); }
app.get("/v1/models", async (req) => { await authenticate(req.headers); return { object: "list", data: models.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: m.provider })) }; });
app.post("/v1/chat/completions", (req, reply) => chat(req, reply, redis));

await app.listen({ port: env.gatewayPort, host: "0.0.0.0" });
console.log(`gateway on :${env.gatewayPort} with models: ${models.map((m) => m.id).join(", ") || "none (set a provider key)"}`);
// Render's free tier sleeps after 15 idle minutes and takes about a minute to wake. RENDER_EXTERNAL_URL is only set there.
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`).catch(() => {}), 10 * 60_000).unref();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { await app.close(); await drainTraces(); process.exit(0); });
