/** PII redaction. Runs before the cache, the provider, the trace and any log line, so nothing downstream sees raw values. */
export type PiiCounts = Record<string, number>;

const HI_DIGIT = "(?:शून्य|ज़ीरो|जीरो|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|डबल|ट्रिपल)";
const PATTERNS: [string, RegExp][] = [
  ["EMAIL", /[A-Za-z0-9._%+-]+\s?@\s?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
  ["EMAIL", /[^\s,।]+\s+(?:एट|ऐट|at the rate|ऐट द रेट|एट द रेट)\s+[^\s,।]+\s+(?:डॉट|dot)\s+[^\s,।]+/g],
  ["PAN", /(?<![A-Za-z0-9])[A-Za-z]{5}[\s-]?\d{4}[\s-]?[A-Za-z](?![A-Za-z0-9])/g],
  ["CARD", /(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g],
  ["PHONE", /(?<!\d)(?:\+|00)91[\s.-]*\d(?:[\s.-]*\d){9}(?!\d)/g],
  ["AADHAAR", /(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g],
  ["PHONE", /(?<!\d)(?:91[\s.-]*|0)?[6-9]\d(?:[\s.-]?\d){8}(?!\d)/g],
  ["PHONE", /\+\d{1,3}(?:[\s.()-]*\d){8,12}(?!\d)/g],
  ["PHONE", new RegExp(`${HI_DIGIT}(?:[\\s,-]+${HI_DIGIT}){7,}`, "g")],   // a phone number spoken in Hindi words
];
// Devanagari digits (०-९) are matched as ASCII. The swap is one character for one, so positions stay the same.
const asciiDigits = (s: string) => s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));

export function redactText(text: string, counts: PiiCounts = {}): string {
  for (const [label, re] of PATTERNS) {
    const probe = asciiDigits(text);
    let out = "", at = 0;
    for (const m of probe.matchAll(re)) {
      out += text.slice(at, m.index) + `[${label}]`;
      at = m.index + m[0].length;
      counts[label] = (counts[label] ?? 0) + 1;
    }
    if (at) text = out + text.slice(at);
  }
  return text;
}
/** Redacts inside JSON values, so tool arguments and results remain valid JSON. */
function redactJson(v: any, counts: PiiCounts): any {
  if (typeof v === "string") return redactText(v, counts);
  if (typeof v === "number") { const s = String(v), r = redactText(s, counts); return r === s ? v : r; }
  if (Array.isArray(v)) return v.map((x) => redactJson(x, counts));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactJson(x, counts)]));
  return v;
}
export function redactMaybeJson(text: string, counts: PiiCounts): string {
  if (/^\s*[{[]/.test(text)) try { return JSON.stringify(redactJson(JSON.parse(text), counts)); } catch {}
  return redactText(text, counts);
}
export function redactMessages(messages: any[], counts: PiiCounts): any[] {
  return messages.map((m) => ({
    ...m,
    content: typeof m.content === "string" ? redactMaybeJson(m.content, counts)
      : Array.isArray(m.content) ? m.content.map((p: any) => (p?.type === "text" ? { ...p, text: redactText(String(p.text), counts) } : p)) : m.content,
    ...(m.tool_calls ? { tool_calls: m.tool_calls.map((t: any) => ({ ...t, function: { ...t.function, arguments: redactMaybeJson(String(t.function?.arguments ?? "{}"), counts) } })) } : {}),
  }));
}
export const textOf = (m: any): string => typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((p: any) => p?.text ?? "").join("\n") : "";
