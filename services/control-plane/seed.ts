import { readFileSync } from "node:fs";
import { db, one, q } from "../../packages/shared/db.ts";
import { env } from "../../packages/shared/env.ts";
import { sha256 } from "../../packages/shared/util.ts";

export const AGENT_TEAM = "team_support_agent";

export async function migrate() {
  const c = await db.connect();
  try {
    await c.query("SELECT pg_advisory_lock(4041)");       // two instances starting together must not race
    await c.query(readFileSync(new URL("../../packages/shared/schema.sql", import.meta.url), "utf8"));
  } finally { await c.query("SELECT pg_advisory_unlock(4041)").catch(() => {}); c.release(); }
}

const DATASET = [
  ["My biryani never arrived and the app says delivered", "missing_order"], ["The paneer tikka was not in the bag", "missing_item"],
  ["Food came one hour late and cold", "late_delivery"], ["The dal had gone bad, it smelled sour", "quality_issue"],
  ["You sent me chicken but I ordered a veg burger", "wrong_item"], ["Delivery took 95 minutes, promised 30", "late_delivery"],
];

export async function seed() {
  const team = (id: string, name: string, settings: object) => q(`INSERT INTO teams (id, name, settings) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`, [id, name, settings]);
  await team(AGENT_TEAM, "Support agent", { policy: "best", budget_inr: 500, cache: { enabled: false } });
  await team("team_search", "Search", { policy: "fastest", budget_inr: 200, cache: { enabled: true, threshold: 0.9, ttl_seconds: 3600 } });
  await team("team_marketing", "Marketing", { policy: "cheapest", budget_inr: 100, blocked_topics: ["politics", "religion"] });

  // The agent is an ordinary client: it gets a normal API key and no private path into the gateway.
  if (env.agentApiKey) {
    await q(`DELETE FROM api_keys WHERE team_id = $1 AND name = 'agent' AND hash <> $2`, [AGENT_TEAM, sha256(env.agentApiKey)]);
    await q(`INSERT INTO api_keys (id, team_id, name, hash, prefix, rpm) VALUES ('key_agent_' || substr($2,1,8), $1, 'agent', $2, $3, 120) ON CONFLICT DO NOTHING`, [AGENT_TEAM, sha256(env.agentApiKey), env.agentApiKey.slice(0, 8)]);
  }
  if (!(await one(`SELECT 1 FROM prompts WHERE id = 'prm_complaints'`))) {
    await q(`INSERT INTO prompts (id, team_id, name, live_version) VALUES ('prm_complaints', $1, 'complaint-classifier', 1)`, [AGENT_TEAM]);
    await q(`INSERT INTO prompt_versions (prompt_id, version, template, variables, created_by) VALUES
      ('prm_complaints', 1, 'What kind of food delivery complaint is this? {{complaint}}', '{complaint}', 'seed'),
      ('prm_complaints', 2, $1, '{complaint}', 'seed')`,
      ["Classify this food delivery complaint into exactly one label: missing_order, missing_item, late_delivery, quality_issue, wrong_item.\nReply with the label only.\n\nComplaint: {{complaint}}"]);
    await q(`INSERT INTO datasets (id, team_id, name, items) VALUES ('dst_complaints', $1, 'complaints-golden', $2)`,
      [AGENT_TEAM, JSON.stringify(DATASET.map(([complaint, expected]) => ({ variables: { complaint }, expected, check: "contains" })))]);
  }
  const order = (id: string, cust: string, name: string, phone: string, rest: string, items: [string, number][], status: string, promised: number, actual: number | null, hoursAgo: number) =>
    q(`INSERT INTO orders VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() - make_interval(hours => $11)) ON CONFLICT DO NOTHING`,
      [id, cust, name, phone, rest, JSON.stringify(items.map(([n, p]) => ({ name: n, price_paise: p * 100 }))), items.reduce((s, [, p]) => s + p * 100, 0), status, promised, actual, hoursAgo]);
  // Phone numbers here are invented. They exist to show that the gateway removes them before any provider sees them.
  await order("ORD-1001", "CUST-1", "Asha Verma", "9876500001", "Biryani House", [["Chicken Biryani", 320], ["Raita", 40]], "delivered", 35, 92, 5);
  await order("ORD-1002", "CUST-1", "Asha Verma", "9876500001", "Punjab Grill", [["Paneer Tikka", 280], ["Butter Naan", 60], ["Dal Makhani", 240]], "delivered", 40, 38, 28);
  await order("ORD-1003", "CUST-2", "Rohan Iyer", "9876500002", "Party Platters", [["Family Feast", 2400]], "delivered", 60, 130, 3);
  await order("ORD-1004", "CUST-2", "Rohan Iyer", "9876500002", "Dosa Corner", [["Masala Dosa", 150]], "delivered", 30, 27, 900);
  await order("ORD-1005", "CUST-3", "Meera Nair", "9876500003", "Pizza Lane", [["Margherita", 350]], "out_for_delivery", 30, null, 1);
}
