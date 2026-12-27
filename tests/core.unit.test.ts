import test from "node:test"; import assert from "node:assert/strict";
import { redactText, redactMessages } from "../services/gateway/pii.ts";
import { mismatch, cacheable } from "../services/gateway/cache.ts";
import { Breaker } from "../services/gateway/breaker.ts";
import { keywordTopic } from "../services/gateway/topics.ts";
import { jsonContract } from "../services/gateway/schema.ts";
import { parseChaos } from "../services/gateway/router.ts";
import { sseEvents, buildBody } from "../services/gateway/providers.ts";
import { decide } from "../services/agent/tools.ts";

test("PII: every required pattern is removed, in the formats people really type", () => {
  for (const s of ["9876543210", "+91 98765 43210", "+91-9876543210", "098765-43210", "91 9876543210", "98765.43210", "९८७६५४३२१०", "Mob:-9876543210"]) assert.match(redactText(`call ${s} please`), /\[PHONE\]/, s);
  for (const s of ["1234 5678 9012", "1234-5678-9012", "234567890123", "१२३४ ५६७८ ९०१२"]) assert.match(redactText(`id ${s}.`), /\[AADHAAR\]/, s);
  assert.equal(redactText("mail a.b+c@x.co.in, PAN ABCDE1234F or abcde1234f"), "mail [EMAIL], PAN [PAN] or [PAN]");
  assert.equal(redactText("card 4111 1111 1111 1111 end"), "card [CARD] end");
  assert.equal(redactText("+1 415 555 2671"), "[PHONE]");
});
test("PII in Hindi: spoken digits and spoken email", () => {
  assert.equal(redactText("मेरा नंबर नौ आठ सात छह पांच चार तीन दो एक शून्य है"), "मेरा नंबर [PHONE] है");
  assert.match(redactText("ईमेल रवि एट जीमेल डॉट कॉम है"), /\[EMAIL\]/);
});
test("PII: ordinary numbers survive", () => {
  for (const s of ["Order ORD-1001 cost ₹1,250.50", "In 2026 we had 12345 users", "14:30 on 27-12-2026", "एक दो तीन"]) assert.equal(redactText(s), s);
});
test("PII inside tool arguments keeps the JSON valid", () => {
  const [m] = redactMessages([{ role: "assistant", content: null, tool_calls: [{ function: { name: "f", arguments: '{"phone":9876543210,"n":5}' } }] }], {});
  assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), { phone: "[PHONE]", n: 5 });
});
test("cache: similar questions with different answers are refused", () => {
  assert.equal(mismatch("Status of order 123", "Status of order 124"), "different_numbers");
  assert.equal(mismatch("Can I cancel after dispatch", "Can I not cancel after dispatch"), "different_negation");
  assert.ok(mismatch("What is the capital of France?", "What is the capital of Germany?"));
  assert.ok(mismatch("capital of france", "capital of spain"));
  assert.equal(mismatch("What does plan A include", "What does plan B include"), "different_labels");
  assert.equal(mismatch("How do I cancel an order", "How do I cancel an order paid with a gift card"), "extra_detail");
  assert.equal(mismatch("How do I enable alerts for my account", "How do I disable alerts for my account"), "opposite_meaning");
});
test("cache: genuine rewordings are allowed", () => {
  assert.equal(mismatch("What is the capital of France?", "Tell me the capital of France"), null);
  assert.equal(mismatch("What is the capital of France?", "What's the capital city of France?"), null);
  assert.equal(mismatch("How do I reset my password?", "How can I change my password?"), null);
});
test("cache: tools, personal data and time-sensitive questions bypass it", () => {
  const m = [{ role: "user", content: "hi" }];
  assert.equal(cacheable({ messages: m }, false), null);
  assert.equal(cacheable({ messages: m, tools: [{}] }, false), "tools");
  assert.equal(cacheable({ messages: m }, true), "personal_data");
  assert.equal(cacheable({ messages: [{ role: "user", content: "weather today" }] }, false), "time_sensitive");
});
test("breaker: opens after 5 failures, lets one probe through, then closes or reopens", () => {
  let t = 0; const b = new Breaker(5, 30_000, 15_000, () => t);
  for (let i = 0; i < 4; i++) b.failure();
  assert.equal(b.allow(), true); b.failure(); assert.equal(b.state, "open"); assert.equal(b.allow(), false);
  t = 15_000; assert.equal(b.allow(), true); assert.equal(b.allow(), false, "only one probe");
  b.failure(); assert.equal(b.state, "open");
  t = 30_001; assert.equal(b.allow(), false, "a failed probe doubles the wait"); t = 45_001; assert.equal(b.allow(), true); b.success(); assert.equal(b.state, "closed");
});
test("breaker: two timeouts are enough to open it", () => { const b = new Breaker(); b.failure(3); assert.equal(b.state, "closed"); b.failure(3); assert.equal(b.state, "open"); });
test("breaker: old failures expire", () => { let t = 0; const b = new Breaker(5, 30_000, 15_000, () => t); for (let i = 0; i < 10; i++) { b.failure(); t += 20_000; } assert.equal(b.state, "closed"); });
test("topics: keyword and hint matches, without false alarms", () => {
  assert.equal(keywordTopic("Who should win the election?", ["politics"]), "politics");
  assert.equal(keywordTopic("Tell me about POLITICS", ["politics"]), "politics");
  assert.equal(keywordTopic("Suggest a pasta recipe", ["politics"]), undefined);
});
test("schema: validates, unwraps code fences and explains failures", () => {
  const c = jsonContract({ type: "json_schema", json_schema: { schema: { type: "object", required: ["a"], properties: { a: { type: "integer" } } } } })!;
  assert.equal(c.check('```json\n{"a":1}\n```').value, '{"a":1}');
  assert.match(c.check('{"a":"x"}').error!, /integer/); assert.match(c.check("oops").error!, /JSON/);
});
test("chaos header parsing", () => { assert.deepEqual([...parseChaos("fail-provider=Groq, gemini").failProviders], ["groq", "gemini"]); assert.equal(parseChaos(undefined).failProviders.size, 0); });
test("SSE: events split across network packets are reassembled", async () => {
  const bytes = new TextEncoder().encode('data: {"a":"नमस्ते"}\r\n\r\ndata: {"a":2}\n\ndata: [DONE]\n\n');
  const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3)); c.close(); } });
  const got: any[] = []; for await (const e of sseEvents(body)) got.push(e.a);
  assert.deepEqual(got, ["नमस्ते", 2]);
});
test("providers: tool-call ids are rewritten consistently for Mistral", () => {
  const b = buildBody({ id: "x", provider: "mistral", upstream: "s", inUsd: 1, outUsd: 1, quality: 1, latencyMs: 1 }, { messages: [{ role: "assistant", content: null, tool_calls: [{ id: "call_long_identifier", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_long_identifier", content: "1" }] }, true);
  assert.equal(b.messages[0].tool_calls[0].id, b.messages[1].tool_call_id); assert.match(b.messages[1].tool_call_id, /^\w{9}$/);
});
test("refund policy: code sets the amount", () => {
  const o = { status: "delivered", placed_at: new Date(), promised_minutes: 30, actual_minutes: 90, total_paise: 40000, items: [{ name: "Dal", price_paise: 10000 }] };
  assert.deepEqual([decide(o, "late_delivery", []).decision, decide(o, "late_delivery", []).amount_paise], ["approve", 40000]);
  assert.equal(decide({ ...o, actual_minutes: 40 }, "late_delivery", []).decision, "deny");
  assert.equal(decide({ ...o, total_paise: 240000 }, "late_delivery", []).decision, "escalate");
  assert.equal(decide(o, "quality_issue", ["dal"]).amount_paise, 5000);
  assert.equal(decide(o, "missing_item", [""]).decision, "deny");
  assert.equal(decide({ ...o, placed_at: 0 }, "late_delivery", []).decision, "deny");
});
