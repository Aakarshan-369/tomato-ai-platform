import { db, one, q } from "../../packages/shared/db.ts";
import { newId } from "../../packages/shared/util.ts";

// The model decides *which* tool to call. Code decides whether money moves and how much.
const REASONS = ["late_delivery", "missing_item", "wrong_item", "quality_issue", "missing_order"] as const;
const MAX_AUTO_PAISE = 100_000;      // ₹1,000: anything larger goes to a person
const WINDOW_HOURS = 72, LATE_GRACE_MIN = 30;
const rupees = (p: number) => `₹${(p / 100).toFixed(2)}`;
export type Ctx = { customerId: string; sessionId: string };

/** Pure policy, so it can be tested without a database or a model. */
export function decide(o: any, reason: string, items: string[], now = Date.now()): { decision: "approve" | "deny" | "escalate"; amount_paise: number; why: string } {
  const no = (why: string) => ({ decision: "deny" as const, amount_paise: 0, why });
  if (!REASONS.includes(reason as any)) return no(`reason must be one of ${REASONS.join(", ")}`);
  if (o.status !== "delivered") return no("The order has not been delivered yet, so it can't be refunded.");
  if (now - new Date(o.placed_at).getTime() > WINDOW_HOURS * 3600_000) return no(`Refunds are available for ${WINDOW_HOURS} hours after ordering.`);
  let amount = 0;
  if (reason === "missing_order") return { decision: "escalate", amount_paise: o.total_paise, why: "Marked delivered but reported missing: a person must check with the rider." };
  if (reason === "late_delivery") {
    const late = o.actual_minutes - o.promised_minutes;
    if (late < LATE_GRACE_MIN) return no(`The order arrived ${Math.max(0, late)} minutes late. Late refunds start at ${LATE_GRACE_MIN} minutes.`);
    amount = late >= 45 ? o.total_paise : Math.round(o.total_paise / 2);
  } else {
    const hit = o.items.filter((i: any) => items.some((n) => n.trim() && i.name.toLowerCase().includes(n.trim().toLowerCase())));
    if (!hit.length) return no("Name at least one item from the order.");
    const sum = hit.reduce((s: number, i: any) => s + i.price_paise, 0);
    amount = reason === "quality_issue" ? Math.round(sum / 2) : sum;
  }
  if (amount > MAX_AUTO_PAISE) return { decision: "escalate", amount_paise: amount, why: `${rupees(amount)} is above the ${rupees(MAX_AUTO_PAISE)} automatic limit.` };
  return { decision: "approve", amount_paise: amount, why: "Within policy." };
}
// The customer id comes from the session, never from the model, so nobody can talk the agent into another person's order.
const load = (id: unknown, c: Ctx) => one(`SELECT * FROM orders WHERE id = $1 AND customer_id = $2`, [String(id).toUpperCase(), c.customerId]);
const evaluate = async (a: any, c: Ctx) => { const o = await load(a.order_id, c); return o ? { o, ...decide(o, a.reason, Array.isArray(a.items) ? a.items.map(String) : []) } : null; };
const refundArgs = { type: "object", required: ["order_id", "reason"], properties: { order_id: { type: "string" }, reason: { type: "string", enum: REASONS }, items: { type: "array", items: { type: "string" }, description: "Affected item names. Required for missing_item, wrong_item and quality_issue." } } };

export const TOOLS: Record<string, { description: string; parameters: object; run: (a: any, c: Ctx) => Promise<object> }> = {
  list_orders: { description: "List this customer's recent orders.", parameters: { type: "object", properties: {} },
    run: async (_a, c) => ({ orders: await q(`SELECT id, restaurant, status, total_paise/100 AS total_inr, placed_at FROM orders WHERE customer_id = $1 ORDER BY placed_at DESC LIMIT 10`, [c.customerId]) }) },
  get_order: { description: "Get one order: items, prices, delivery times and any refund already made.", parameters: { type: "object", required: ["order_id"], properties: { order_id: { type: "string" } } },
    run: async (a, c) => { const o = await load(a.order_id, c); return o ? { ...o, total_inr: o.total_paise / 100, minutes_late: o.actual_minutes == null ? null : Math.max(0, o.actual_minutes - o.promised_minutes), refund: (await one(`SELECT amount_paise, reason, created_at FROM refunds WHERE order_id = $1`, [o.id])) ?? null } : { error: "No such order for this customer" }; } },
  check_refund: { description: "Check what the refund policy allows. Always call this before issue_refund.", parameters: refundArgs,
    run: async (a, c) => { const r = await evaluate(a, c); return r ? { decision: r.decision, amount: rupees(r.amount_paise), why: r.why } : { error: "No such order for this customer" }; } },
  issue_refund: { description: "Issue the refund after the customer has confirmed. The amount is set by policy.", parameters: refundArgs,
    run: async (a, c) => {
      const r = await evaluate(a, c);                  // decided again here: the earlier check is only advice
      if (!r) return { error: "No such order for this customer" };
      if (r.decision !== "approve") return { issued: false, decision: r.decision, why: r.why };
      const row = await one(`INSERT INTO refunds (order_id, amount_paise, reason, session_id) VALUES ($1,$2,$3,$4) ON CONFLICT (order_id) DO NOTHING RETURNING amount_paise`, [r.o.id, r.amount_paise, a.reason, c.sessionId]);
      if (row) return { issued: true, amount: rupees(row.amount_paise) };
      const old = await one(`SELECT amount_paise FROM refunds WHERE order_id = $1`, [r.o.id]);
      return { issued: false, already_refunded: true, amount: rupees(old!.amount_paise) };
    } },
  escalate: { description: "Hand the case to a human when policy says escalate or the customer asks for a person.", parameters: { type: "object", required: ["summary"], properties: { order_id: { type: "string" }, summary: { type: "string" } } },
    run: async (a, c) => { const id = newId("esc"); await db.query(`INSERT INTO escalations (id, order_id, summary, session_id) VALUES ($1,$2,$3,$4)`, [id, a.order_id ?? null, String(a.summary).slice(0, 1000), c.sessionId]); return { ticket: id, eta: "within 2 hours" }; } },
};
