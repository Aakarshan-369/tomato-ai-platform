# Tomato AI Platform

One OpenAI-compatible endpoint for Tomato's 40 product teams. It picks a model, falls back when a provider fails, caches, removes personal data, enforces budgets and records a trace of every request. A refund agent runs on top of it as a real client.

**Live:** https://tomato-ai-platform-5fpo.onrender.com &nbsp;·&nbsp; **Admin:** https://tomato-ai-platform-5fpo.onrender.com/admin &nbsp;·&nbsp; **Refund agent:** https://tomato-ai-platform-5fpo.onrender.com/agent &nbsp;·&nbsp; **Design:** [ARCHITECTURE.md](ARCHITECTURE.md)

**Test login:** username `reviewer`, password `tomato-review-2026`

## Try it in a minute

```bash
BASE=https://tomato-ai-platform-5fpo.onrender.com
KEY=$(curl -s -X POST $BASE/api/eval/team -H 'content-type: application/json' -d '{"rpm":60,"budget_inr":20,"blocked_topics":["politics"]}' | sed 's/.*"api_key":"\([^"]*\)".*/\1/')

# Any OpenAI SDK works too: set base_url to $BASE/v1
curl -i $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Name three Indian breads"}]}'

# Take a provider down for this one request. It still answers; see x-tomato-fallback in the headers.
curl -i $BASE/v1/chat/completions -H "Authorization: Bearer $KEY" -H 'X-Tomato-Chaos: fail-provider=groq' \
  -H 'content-type: application/json' -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

## Run it locally

Needs Docker, plus Node 24 for the tests.

```bash
cp .env.example .env          # add at least two provider keys, two passwords and three random secrets
docker compose up --build     # http://localhost:8080/admin
```

No keys? Set `MOCK_PROVIDERS=true` in `.env` and run `docker compose --profile test up --build`.

```bash
npm ci
npm test                                    # unit tests
docker compose up -d postgres redis
npm run test:e2e                            # starts every service and checks M1 to M8 over HTTP
BASE=http://localhost:8080 npm run smoke    # checks a running deployment with real models
```

## Feature status

| | Requirement | Status | Where |
|---|---|---|---|
| M1 | Chat completions, SSE streaming, tool calls, team keys | Done | [chat.ts](services/gateway/chat.ts), [providers.ts](services/gateway/providers.ts) |
| M2 | Cheapest, fastest and best policies; retries, backoff, fallback, circuit breaker | Done | [router.ts](services/gateway/router.ts), [breaker.ts](services/gateway/breaker.ts) |
| M3 | ₹ and token budgets, requests per minute, provider-reported usage | Done | [limits.ts](services/gateway/limits.ts) |
| M4 | Semantic cache with threshold, TTL, team isolation and hit rate | Done | [cache.ts](services/gateway/cache.ts) |
| M5 | PII redaction, blocked topics, JSON schema with one repair | Done | [pii.ts](services/gateway/pii.ts), [topics.ts](services/gateway/topics.ts), [schema.ts](services/gateway/schema.ts) |
| M6 | Versioned prompts, datasets, eval runs, promotion without a deploy | Done | [jobs.ts](services/worker/jobs.ts), Admin → Prompts and Evals |
| M7 | Async traces; dashboard with p50, p95, errors and spend by team | Done | [trace.ts](services/gateway/trace.ts), [main.ts](services/worker/main.ts) |
| M8 | Refund agent on a mock orders database, through the gateway | Done | [services/agent](services/agent) |
| G1 | Admin UI | Done | `/admin` |
| G2 | 50 concurrent streams, overhead p95 under 50 ms | Done, measured locally | below |
| G3 | Shadow traffic with a comparison report | Done | Teams → Routes, then Experiments |
| Bonus | MCP server, A/B routing with metrics, Hindi PII | Done | `/mcp`, Experiments, [pii.ts](services/gateway/pii.ts) |

## Load test

`node scripts/load.ts 50 1000` against the production container on a laptop (Apple Silicon, container limited to 512 MB), with fake providers so that only the gateway is measured. Measured on 27 Dec 2026.

| Concurrent streams | Requests | Failed | Gateway overhead p95 | Time to first byte p95 | Throughput |
|---|---|---|---|---|---|
| 50 | 1,000 | 0 | **2.2 ms** | 49 ms, including 30 ms of simulated provider delay | 325 a second |

- Overhead is total time minus time waiting on the provider, taken from each request's trace.
- The semantic cache was off for this run. When it is on, a cache miss adds one embedding call to the request.
- The live demo runs on a free 0.1 CPU instance, so its overhead under load is much higher than this.

## Using the gateway

| To do this | Send |
|---|---|
| Use the team's policy | `"model": "auto"`, or any name the gateway doesn't know |
| Choose a policy for one call | `"model": "auto:cheapest"`, `auto:fastest` or `auto:best` |
| Pin a model (fallback still applies) | `"model": "groq/gpt-oss-20b"`; list them with `GET /v1/models` |
| Use a named route | `"model": "route:<name>"` or the header `X-Tomato-Route` |
| Use a registry prompt | `"prompt": {"name": "complaint-classifier", "variables": {"complaint": "..."}}`, with `version` optional |
| Skip the cache | header `X-Tomato-Cache: bypass` |
| Group traces | header `X-Tomato-Session` |
| Force a schema repair | header `X-Tomato-Chaos: malformed-json` along with a `response_format` |

Response headers show what happened: `x-request-id` (the trace id), `x-tomato-model`, `x-tomato-cache`, `x-tomato-fallback` and `x-tomato-attempts`.

| Error | Status | Code |
|---|---|---|
| Too many requests this minute | 429 | `rate_limit_exceeded`, with `Retry-After` |
| Budget used up | 429 | `budget_exceeded` or `token_budget_exceeded` |
| Blocked topic | 400 | `blocked_topic` |
| Answer still breaks the schema after one repair | 422 | `schema_validation_failed` |
| Every provider failed | 503 | `all_providers_failed` |

**MCP:** `POST /mcp` (streamable HTTP) with `Authorization: Bearer <token>`, using a token from `POST /api/login`. Ask "which team spent the most yesterday?".

## Known limits

- Free provider tiers are small: Groq allows 10 requests a minute and 100 a day per model. The router moves to the next model on a 429, but heavy testing can use up all of them and return 503.
- Costs use list prices converted at a fixed ₹90 per US dollar, even though the demo itself runs on free tiers.
- Blocked topics fall back to keywords only if the classifier model is unavailable. The trace records when that happens.
- The live demo runs all services in one container to fit a free host. `docker-compose.yml` runs them separately.

## AI usage log

The rules allow any AI tool. This is what was used:

| What | How |
|---|---|
| Tool | Claude Code (Claude Opus) |
| Code, tests and docs | Written by Claude Code from the brief, in one working session on 27 Dec 2026, directed by me |
| Provider limits and prices | Read from the Groq and Google docs on 27 Dec 2026 |

Problems found by running it, and how they were fixed:

- **The cache matched "mock-a" with "mock-b".** It ignored the single letter "a" as filler. Labels must now match, and extra detail on one side is refused.
- **"What's" broke a valid match.** The stray "s" counted as a real word. A stricter rule exposed it and a unit test now covers it.
- **The circuit breaker never opened for a slow provider.** One Gemini model hung for 20 seconds per call during real testing, so it never reached five failures in 30 seconds and the agent took 40 seconds to answer. Timeouts now count triple, aren't retried, and are cut off at 12 seconds.
- **Outage tests could be answered from the cache.** That proved nothing about fallback, so chaos requests now skip it.
