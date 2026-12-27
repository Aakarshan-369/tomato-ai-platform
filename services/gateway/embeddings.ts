import { env } from "../../packages/shared/env.ts";
import { providers } from "../../packages/shared/models.ts";

export type Embedding = { space: string; v: Float32Array };
const memo = new Map<string, Embedding>();
let pausedUntil = 0;

/** Vectors are normalised, so cosine similarity is a plain dot product. */
const normalise = (a: ArrayLike<number>) => {
  let n = 0; for (let i = 0; i < a.length; i++) n += a[i] * a[i];
  const v = new Float32Array(a.length), d = Math.sqrt(n) || 1;
  for (let i = 0; i < a.length; i++) v[i] = a[i] / d;
  return v;
};
export const cosine = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

const STOP = new Set("a an the is are was were be been do does did how what whats which who when where why can could would should will i me my you your we us our it its this that these those to of in on at for from by with and or as please tell give explain want need know about get so just if there have has had any some s t re ve ll m d kindly".split(" "));
export const stem = (w: string) => w.length > 4 ? w.replace(/(ings?|ed|es|s|ly)$/, "") : w;
export const contentWords = (s: string) => (s.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w)).map(stem);

/** Offline fallback: a bag of stemmed words. It only recognises rewordings that share vocabulary, so it errs towards a miss. */
export function localEmbedding(text: string): Embedding {
  const v = new Float32Array(512);
  for (const w of contentWords(text)) { let h = 2166136261; for (const c of w) h = Math.imul(h ^ c.codePointAt(0)!, 16777619); v[(h >>> 0) % 512] += 1; }
  return { space: "local", v: normalise(v) };
}

export async function embed(text: string): Promise<Embedding> {
  const hit = memo.get(text);
  if (hit) return hit;
  const p = providers.get("gemini");
  let out: Embedding | undefined;
  if (p && Date.now() > pausedUntil) try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent", {
      method: "POST", signal: AbortSignal.timeout(1500), headers: { "content-type": "application/json", "x-goog-api-key": p.key },
      body: JSON.stringify({ content: { parts: [{ text: text.slice(0, 6000) }] }, taskType: "SEMANTIC_SIMILARITY", outputDimensionality: 768 }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    out = { space: "gemini-001", v: normalise(((await res.json()) as any).embedding.values) };
  } catch (e) { pausedUntil = Date.now() + 10_000; console.error("embedding provider unavailable, using local vectors for 10s:", e.message); }
  out ??= localEmbedding(text);
  if (memo.size > 1000) memo.clear();
  if (out.space !== "local" || !p) memo.set(text, out);
  return out;
}
