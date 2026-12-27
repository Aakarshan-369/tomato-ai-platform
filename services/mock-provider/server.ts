// A fake OpenAI-compatible provider for tests and load runs. It is never enabled on the live deployment.
import http from "node:http";
const port = Number(process.env.MOCK_PORT ?? 8090), DELAY = Number(process.env.MOCK_DELAY_MS ?? 30), CHUNKS = Number(process.env.MOCK_CHUNKS ?? 20);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
http.createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}"), name = req.url!.split("/")[1];
  const last = body.messages?.at(-1), text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
  const fail = /MOCK_FAIL_(\w)_(\d{3})/.exec(raw);
  if (fail && fail[1].toLowerCase() === name) { res.writeHead(Number(fail[2]), { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: `mock ${fail[2]}` } })); }
  await wait(DELAY);
  let content = `mock-${name} says: ${text}`, tool_calls: any;
  if (raw.includes("strict topic classifier")) content = /bribe/.test(text) ? "politics" : "NONE";
  else if (raw.includes("must satisfy this JSON Schema")) content = raw.includes("MOCK_BAD_ALWAYS") ? "nope" : raw.includes("MOCK_BAD_ONCE") && !raw.includes("That answer is invalid") ? '{"age":"x"}' : '{"name":"Asha","age":30}';
  else if (body.tools?.length && last?.role !== "tool") tool_calls = [{ id: "call_mock00001", type: "function", function: { name: body.tools[0].function.name, arguments: '{"order_id":"ORD-1001"}' } }];
  const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: Math.ceil(content.length / 4), total_tokens: Math.ceil(raw.length / 4) + Math.ceil(content.length / 4) };
  if (!body.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ id: "m", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: tool_calls ? null : content, tool_calls }, finish_reason: tool_calls ? "tool_calls" : "stop" }], usage })); }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (choices: any[], extra = {}) => res.write(`data: ${JSON.stringify({ id: "m", object: "chat.completion.chunk", choices, ...extra })}\n\n`);
  send([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  if (tool_calls) send([{ index: 0, delta: { tool_calls: tool_calls.map((t: any, index: number) => ({ index, ...t })) }, finish_reason: null }]);
  else { const size = Math.max(1, Math.ceil(content.length / CHUNKS)); for (let i = 0; i < content.length; i += size) { send([{ index: 0, delta: { content: content.slice(i, i + size) }, finish_reason: null }]); await wait(5); if (raw.includes("MOCK_DIE_MIDSTREAM") && i > size * 3) return res.destroy(); } }
  send([{ index: 0, delta: {}, finish_reason: tool_calls ? "tool_calls" : "stop" }]);
  send([], { usage }); res.end("data: [DONE]\n\n");
}).listen(port, () => console.log(`mock provider on :${port}`));
