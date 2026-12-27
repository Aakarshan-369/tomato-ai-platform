import { env } from "./env.ts";

export type Provider = { name: string; baseUrl: string; key: string };
export type Model = {
  id: string; provider: string; upstream: string;
  /** USD per 1M tokens. */ inUsd: number; outUsd: number;
  /** 0-100, a hand-set prior used by the "best" policy. Replace it with eval results. */ quality: number;
  /** Starting guess in ms; replaced by a live moving average as traffic flows. */ latencyMs: number;
  /** Reasoning models spend completion tokens on hidden thinking. */ reasoning?: boolean;
};

// Every provider here speaks the OpenAI wire format, so one adapter covers all of them.
const candidates: Provider[] = [
  { name: "groq", baseUrl: "https://api.groq.com/openai/v1", key: process.env.GROQ_API_KEY ?? "" },
  { name: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", key: process.env.GEMINI_API_KEY ?? "" },
  { name: "mistral", baseUrl: "https://api.mistral.ai/v1", key: process.env.MISTRAL_API_KEY ?? "" },
  ...(env.mockProviders ? [
    { name: "mock-a", baseUrl: `${env.mockUrl}/a/v1`, key: "mock" },
    { name: "mock-b", baseUrl: `${env.mockUrl}/b/v1`, key: "mock" },
  ] : []),
];
/** A provider is live only when its key is configured. */
export const providers = new Map(candidates.filter((p) => p.key).map((p) => [p.name, p]));

// Gemini 3.8 Flash doubles in price on 1 Jan 2027 (ai.google.dev/gemini-api/docs/pricing, read 27 Dec 2026).
const gemini38 = Date.now() < Date.UTC(2027, 0, 1) ? { inUsd: 0.75, outUsd: 3.75 } : { inUsd: 1.5, outUsd: 7.5 };

export const models: Model[] = ([
  { id: "groq/gpt-oss-20b", provider: "groq", upstream: "openai/gpt-oss-20b", inUsd: 0.17, outUsd: 0.36, quality: 66, latencyMs: 450, reasoning: true },
  { id: "groq/gpt-oss-120b", provider: "groq", upstream: "openai/gpt-oss-120b", inUsd: 0.33, outUsd: 0.71, quality: 82, latencyMs: 650, reasoning: true },
  { id: "groq/qwen3.8-27b", provider: "groq", upstream: "qwen/qwen3.8-27b", inUsd: 0.8, outUsd: 4, quality: 84, latencyMs: 700, reasoning: true },
  { id: "gemini/flash-lite-3.1", provider: "gemini", upstream: "gemini-3.1-flash-lite", inUsd: 0.25, outUsd: 1.5, quality: 72, latencyMs: 900 },
  { id: "gemini/flash-lite-3.5", provider: "gemini", upstream: "gemini-3.5-flash-lite", inUsd: 0.3, outUsd: 2.5, quality: 78, latencyMs: 950 },
  { id: "gemini/flash-3.8", provider: "gemini", upstream: "gemini-3.8-flash", ...gemini38, quality: 92, latencyMs: 1800, reasoning: true },
  { id: "mistral/small", provider: "mistral", upstream: "mistral-small-latest", inUsd: 0.15, outUsd: 0.6, quality: 74, latencyMs: 800 },
  { id: "mock-a/fast", provider: "mock-a", upstream: "fast", inUsd: 0.1, outUsd: 0.4, quality: 50, latencyMs: 50 },
  { id: "mock-b/smart", provider: "mock-b", upstream: "smart", inUsd: 1, outUsd: 4, quality: 90, latencyMs: 90 },
] as Model[]).filter((m) => providers.has(m.provider));

export const findModel = (name: string) => models.find((m) => m.id === name || m.upstream === name);

/**
 * Money is stored as integer micro-rupees (1 INR = 1,000,000), never as a float.
 * tokens x USD-per-million = micro-USD; x exchange rate = micro-INR. Rounded up.
 */
export const costMicroInr = (m: Model, inTok: number, outTok: number) =>
  Math.ceil((inTok * m.inUsd + outTok * m.outUsd) * env.usdInr);
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);
