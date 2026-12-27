import { overview, spendByTeam, shadowReport } from "./metrics.ts";
import { q } from "../../packages/shared/db.ts";

/** MCP over streamable HTTP, stateless JSON responses. Every tool is read-only. */
const day = (offset = 0) => new Date(Date.now() + 5.5 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);
const resolveDay = (d: unknown, fallback: string) => d === "today" ? day() : d === "yesterday" ? day(-1) : typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : fallback;
const dateArg = { type: "string", description: "YYYY-MM-DD, 'today' or 'yesterday' (IST)" };
const tools: Record<string, { description: string; inputSchema: object; run: (a: any) => Promise<unknown> }> = {
  spend_by_team: { description: "Spend in rupees, tokens and requests per team over a date range, highest first. Use it for 'which team spent the most yesterday?'.",
    inputSchema: { type: "object", properties: { from: dateArg, to: dateArg } },
    run: async (a) => { const from = resolveDay(a.from, day()), to = resolveDay(a.to, a.from ? from : day()); return { from, to, teams: await spendByTeam(from, to) }; } },
  platform_health: { description: "Latency p50/p95, error rate, fallback rate and cache hit rate for the last N hours.",
    inputSchema: { type: "object", properties: { hours: { type: "integer", minimum: 1, maximum: 720 } } },
    run: async (a) => { const o = await overview(Math.min(720, Math.max(1, Number(a.hours) || 24))); return { totals: o.totals, models: o.models }; } },
  recent_failures: { description: "The latest failed or fallen-back requests, with the attempts made at each provider.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } } },
    run: (a) => q(`SELECT r.id, r.created_at, t.name AS team, http_status, error_code, model, attempts FROM traces r JOIN teams t ON t.id = r.team_id WHERE http_status >= 500 OR fallback ORDER BY r.created_at DESC LIMIT $1`, [Math.min(50, Math.max(1, Number(a.limit) || 10))]) },
  shadow_report: { description: "Shadow traffic comparison between live and candidate models.", inputSchema: { type: "object", properties: {} }, run: () => shadowReport() },
};
export async function handleMcp(msg: any): Promise<object | null> {
  if (msg?.id === undefined) return null;                       // notifications get no reply
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": return ok({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tomato-ai-platform", version: "1.0.0" } });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true } })) });
    case "tools/call": {
      const t = tools[msg.params?.name];
      if (!t) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool" } };
      try { const data = await t.run(msg.params.arguments ?? {}); return ok({ content: [{ type: "text", text: JSON.stringify(data) }] }); }
      catch (e) { console.error("mcp tool failed:", e.message); return ok({ isError: true, content: [{ type: "text", text: "The query failed" }] }); }
    }
    default: return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
  }
}
