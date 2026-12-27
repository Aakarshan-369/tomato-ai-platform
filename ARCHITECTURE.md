# Architecture

## The services

```mermaid
flowchart LR
  C[Product teams] -->|/v1/chat/completions| G[Gateway<br/>hot path]
  A[Refund agent] -->|team API key| G
  G --> P1[Groq]
  G --> P2[Gemini]
  G --> P3[Mistral]
  G <-->|limits, budgets, cache| R[(Redis)]
  G -.->|traces and shadow jobs| R
  R -.->|streams| W[Worker<br/>trace writer, evals, shadow]
  W --> D[(Postgres)]
  W -->|eval and shadow calls| G
  U[Admin UI and MCP] --> CP[Control plane]
  CP --> D
  CP -.->|config changed| R
  G -->|only when config isn't in memory| D
  A --> D
```

Solid arrows are waited on. Dotted arrows are not.

| Service | Job | If it stops |
|---|---|---|
| Gateway | Answers requests | Requests fail. It holds little state, so more copies can run side by side |
| Control plane | Teams, keys, prompts, admin UI, MCP | Traffic continues for keys already in memory; settings can't change |
| Worker | Writes traces, runs evals and shadows | Traffic continues; traces wait in the Redis stream |
| Refund agent | A normal client with a normal API key | Only the agent stops |

On the free live host, all four run as separate processes in one container, and the gateway passes `/admin`, `/api`, `/mcp` and `/agent` through to the others. With docker-compose they are separate containers.

## One request, in order

1. **Authenticate.** Hash the key and find its team in memory. Postgres is only used if it isn't there.
2. **Resolve the prompt**, if the request names one from the registry.
3. **Check the rate limit and budget** in one atomic Redis script, and reserve the expected cost.
4. **Redact personal data.** Nothing after this step sees the original text.
5. **Check blocked topics**, if the team has any.
6. **Look in the cache.**
7. **Call a model**, with retries, fallback and circuit breakers.
8. **Check the JSON schema**, if one was given, with one repair.
9. **Reply.**

**The hot path ends at step 9.** Settling the budget, storing the cache entry, sending the trace and copying shadow traffic all start after the answer has been sent, and the client never waits for them. Traces go into memory, then a Redis stream, then Postgres.

## Key decisions

### Routing and fallback
- Candidates are sorted by the policy. After the first choice comes the best model from each *other* provider, because an outage usually takes down all of one provider's models.
- 5xx and network errors get one retry with backoff and jitter, then the next model. A timeout moves on at once, because the user has already waited 12 seconds. A 429 moves on at once and rests that model for its `Retry-After`. A 400 is not retried on the same model.
- **Streaming falls back only before the first useful chunk.** The gateway holds the response until then. After that, switching would join two different answers, so it sends an error event.

### Circuit breaker
- One per model. Five points in 60 seconds open it: an error is one point and a timeout is three. Requests then skip that model for 15 seconds, after which exactly one probe goes through. Success closes the circuit. Failure opens it again for twice as long, up to 2 minutes.
- 429s don't count, because a full provider isn't a broken one.
- Failures from `X-Tomato-Chaos` use a separate breaker for that team, so a test can't cut off real traffic.
- State is in memory per gateway. Several gateways would each learn about an outage separately, which costs a few extra failed calls and saves a network trip on every request.

### Budgets
- Money is stored as whole micro-rupees, never decimals.
- The expected cost is reserved at the start and replaced with the real one, using the provider's own token counts, at the end. Without this, many simultaneous requests could all pass a nearly empty budget.
- A request that starts just under the limit may finish slightly over it.
- If Redis loses its counters, they are rebuilt from the traces in Postgres.

### Stopping the cache from serving a wrong answer
Similar is not the same as equivalent: "order 123" and "order 124" look almost identical to an embedding model. A stored answer is used only if every check passes:

1. The team, route, system prompt, earlier messages and output settings match exactly. They are part of the key, which also isolates teams.
2. The request has no tools, no personal data and no time words such as "today".
3. The similarity reaches the team's threshold.
4. Numbers, negation, names and labels agree, no single word was swapped, and neither side adds extra detail.

Rule 4 is deliberately strict. A wrong refusal costs a fraction of a rupee; a wrong answer costs trust.

### Personal data
- Redaction runs before the cache, the provider and the trace. Placeholders such as `[PHONE]` are not turned back into real values.
- Requests with personal data are never cached, because two people's questions look the same after redaction.
- The patterns favour catching too much: a 10-digit reference number starting with 6 to 9 will be treated as a phone number.

### Prompts and evals
- Versions can't be edited. Promoting moves one pointer, and the gateway is told through Redis, so it takes effect within moments. Rolling back works the same way.
- Evals call the gateway with fallback and cache off. Otherwise a run could measure the wrong model or a stored answer.
- Provider errors are recorded as errors, not wrong answers. An interrupted run continues where it stopped.

### Refund agent
- The model chooses the tool. Code decides whether a refund is allowed and how much.
- The customer id comes from the session, so nobody can talk the agent into another person's order.
- `order_id` is the primary key of the refunds table, so a retry can't pay twice.

## Data model

```mermaid
erDiagram
  teams ||--o{ api_keys : has
  teams ||--o{ routes : has
  teams ||--o{ prompts : owns
  prompts ||--o{ prompt_versions : has
  teams ||--o{ datasets : owns
  prompts ||--o{ eval_runs : "tested by"
  datasets ||--o{ eval_runs : "used in"
  eval_runs ||--o{ eval_results : has
  teams ||--o{ traces : produces
  traces ||--o| shadow_results : "compared in"
  traces ||--o| feedback : "rated by"
  orders ||--o| refunds : "at most one"
```

| Redis key | Holds |
|---|---|
| `rpm:<key>` | Request times in the last 60 seconds |
| `spend:`, `tokens:`, `reserved:` | A team's totals this month, and cost in progress |
| `cache:exact:`, `cache:sem:` | Stored answers, with vectors |
| `stream:traces`, `stream:jobs` | Work for the worker |

The full schema is in [schema.sql](packages/shared/schema.sql).

## When something fails

| Failure | What happens |
|---|---|
| One provider | Fallback, then the circuit opens |
| All providers | 503 with `Retry-After` |
| Redis | Requests continue without limits or cache. This is a choice: an outage of the limiter shouldn't stop 40 teams |
| Postgres | Keys already in memory work for up to a minute; traces wait in the stream |
| Worker crash | Another worker takes over its unfinished traces after 30 seconds. Duplicates are ignored |
| Embeddings | A simpler local word-matching vector is used, which finds fewer matches |

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Vectors in Redis, at most 200 per scope | No extra database, very fast | Not suited to millions of entries |
| Postgres for traces | One database to run | Slow for analytics at high volume |
| Config kept in memory | No database call per request | Relies on a Redis message; 60 seconds is the worst case |
| One adapter for all providers | Little code | Providers must offer an OpenAI-style API |
| Quality scores set by hand | Works from day one | Should come from eval results |

## What breaks first at 10x traffic

1. **Provider rate limits**, well before our own code. Fix: paid tiers, several keys, and a queue for work that can wait.
2. **Trace writes to Postgres.** One row per request with text gets large quickly. Fix: ClickHouse, with sampling of successful requests.
3. **One gateway process.** It uses a single CPU core. Fix: more copies, which already share limits and cache through Redis.
4. **The vector scan.** Fix: pgvector or Qdrant with an index.
