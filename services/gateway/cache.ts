import type { Redis } from "ioredis";
import { sha256, newId } from "../../packages/shared/util.ts";
import { contentWords, cosine, embed, stem } from "./embeddings.ts";
import { textOf } from "./pii.ts";
import type { ChatRequest } from "./providers.ts";
import type { Principal } from "./auth.ts";

export type CacheEntry = { q: string; content: string; model: string; usage: any };
export type Lookup = { status: "hit" | "semantic" | "miss" | "bypass"; reason?: string; similarity?: number; entry?: CacheEntry; scope?: string; question?: string; rejected?: string };

const MAX_ENTRIES = 200;                 // per scope, so scanning every vector takes well under a millisecond
export const DEFAULT_THRESHOLD = 0.9;
const normaliseText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[\s?!.]+$/, "").trim();

/** Requests whose answer depends on the moment, on tools or on a person must never be served from the cache. */
export function cacheable(req: ChatRequest, piiFound: boolean): string | null {
  if (req.tools?.length) return "tools";
  if (piiFound) return "personal_data";          // two users' questions look identical after redaction
  if ((req.n ?? 1) > 1) return "n>1";
  if ((req.temperature ?? 0) > 1) return "high_temperature";
  const last = req.messages.at(-1);
  if (last?.role !== "user") return "last_message_not_user";
  if (Array.isArray(last.content) && last.content.some((p: any) => p?.type !== "text")) return "not_text";
  if (/\b(today|tonight|now|yesterday|tomorrow|latest|current(ly)?|right now|this (week|month|year)|random)\b/i.test(textOf(last))) return "time_sensitive";
  return null;
}
/** Everything except the last question must match exactly: team, route, system prompt, history and output settings. */
export function scopeOf(p: Principal, req: ChatRequest) {
  return `${p.teamId}:${sha256(JSON.stringify([req.model, req.route ?? "", req.messages.slice(0, -1), req.response_format ?? null, req.max_tokens ?? req.max_completion_tokens ?? null, req.stop ?? null, req.top_p ?? null])).slice(0, 24)}`;
}

const NEGATION = /\b(not|no|never|without|cannot|except|\w+n't|nahi|mat)\b|नहीं|मत|बिना/i;
const OPPOSITES = ["enable disable", "increase decrease", "open close", "start stop", "buy sell", "accept reject", "add remove", "before after", "min max", "minimum maximum", "cheapest costliest", "include exclude", "allow deny", "login logout", "best worst", "first last", "more less", "high low", "import export", "upload download", "win lose"].map((s) => s.split(" ").map(stem));
const SAME = [["reset", "change"], ["purchase", "buy"], ["refund", "reimbursement"], ["city", "town"], ["fast", "quick"], ["big", "large"], ["delete", "remove"], ["fix", "resolve"]].map((p) => p.map(stem));
const numbers = (s: string) => (s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966)).match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join("|");

/**
 * Similar is not the same as equivalent: "order 123" and "order 124" are almost identical vectors with different answers.
 * This returns the reason two questions must not share an answer, or null if they may.
 */
export function mismatch(a: string, b: string): string | null {
  if (numbers(a) !== numbers(b)) return "different_numbers";
  if (NEGATION.test(a) !== NEGATION.test(b)) return "different_negation";
  // "plan A" / "plan B": single letters are usually labels, even though "a" also looks like a filler word.
  const labels = (s: string) => (s.match(/(?<=\p{L}{2,}[\s-])\p{L}(?=\s*(?:$|[?.,!]))|\b[B-HJ-Z]\b|\b[b-hj-z]\b/gu) ?? []).map((x) => x.toLowerCase()).filter((x) => x !== "s" && x !== "t").sort().join("|");
  if (labels(a) !== labels(b)) return "different_labels";
  const x = new Set(contentWords(a)), y = new Set(contentWords(b));
  const onlyX = [...x].filter((w) => !y.has(w)), onlyY = [...y].filter((w) => !x.has(w));
  for (const [p, r] of OPPOSITES) if ((onlyX.includes(p) && onlyY.includes(r)) || (onlyX.includes(r) && onlyY.includes(p))) return "opposite_meaning";
  // A capitalised word mid-sentence is probably a name. The other question must mention it too.
  const names = (s: string) => [...s.matchAll(/(?<=[\p{L}\p{N},;]\s+)\p{Lu}[\p{L}\p{N}]+/gu)].map((m) => stem(m[0].toLowerCase()));
  const absent = (from: string, other: Set<string>) => names(from).some((n) => !other.has(n) && contentWords(n).length > 0);
  if (absent(a, y) || absent(b, x)) return "different_names";
  // Exactly one word swapped for another ("capital of france" / "capital of spain") usually changes the question.
  if (onlyX.length === 1 && onlyY.length === 1 && !SAME.some((s) => s.includes(onlyX[0]) && s.includes(onlyY[0]))) return "one_word_swapped";
  // Extra detail on one side ("... on the Android app") narrows the question, so the general answer may not fit.
  if (onlyX.length + onlyY.length > 1 && (!onlyX.length || !onlyY.length)) return "extra_detail";
  return null;
}

export async function lookup(redis: Redis, p: Principal, req: ChatRequest, piiFound: boolean, bypass: boolean): Promise<Lookup> {
  const cfg = p.settings.cache ?? {};
  if (cfg.enabled === false || bypass) return { status: "bypass", reason: "disabled" };
  const reason = cacheable(req, piiFound);
  if (reason) return { status: "bypass", reason };
  const scope = scopeOf(p, req), question = textOf(req.messages.at(-1));
  try {
    const exact = await redis.get(`cache:exact:${scope}:${sha256(normaliseText(question))}`);
    if (exact) return { status: "hit", similarity: 1, entry: JSON.parse(exact), scope, question };
    const [vec, all] = await Promise.all([embed(question), redis.hgetall(`cache:sem:${scope}`)]);
    const threshold = cfg.threshold ?? DEFAULT_THRESHOLD;
    let best: { s: number; e: any } | undefined, rejected: string | undefined, top = 0;
    for (const raw of Object.values(all)) {
      const e = JSON.parse(raw);
      if (e.exp < Date.now() || e.space !== vec.space) continue;
      const buf = Buffer.from(e.v, "base64");
      const s = cosine(vec.v, new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
      top = Math.max(top, s);
      if (s < threshold || (best && s <= best.s)) continue;
      const why = mismatch(question, e.q);
      if (why) { rejected = why; continue; }
      best = { s, e };
    }
    if (best) return { status: "semantic", similarity: best.s, entry: best.e, scope, question };
    return { status: "miss", similarity: top, scope, question, rejected };
  } catch (e) { return { status: "miss", reason: `cache_unavailable: ${e.message}` }; }   // a broken cache only costs money, never an answer
}

export async function store(redis: Redis, p: Principal, look: Lookup, entry: CacheEntry) {
  if (!look.scope || !look.question || !entry.content) return;
  const ttl = Math.max(1, p.settings.cache?.ttl_seconds ?? 3600);
  try {
    const vec = await embed(look.question);
    const key = `cache:sem:${look.scope}`, exp = Date.now() + ttl * 1000;
    const { v, space } = vec;
    await redis.pipeline()
      .set(`cache:exact:${look.scope}:${sha256(normaliseText(look.question))}`, JSON.stringify(entry), "EX", ttl)
      .hset(key, `${exp}:${newId("c")}`, JSON.stringify({ ...entry, exp, space, v: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64") }))
      .expire(key, ttl).exec();
    const fields = await redis.hkeys(key);
    if (fields.length > MAX_ENTRIES) await redis.hdel(key, ...fields.sort().slice(0, fields.length - MAX_ENTRIES));   // oldest expiry first
  } catch (e) { console.error("cache store failed:", e.message); }
}
