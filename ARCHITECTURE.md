# Architecture and operating notes

## Request and event flow

The Vite React client calls the Express REST API and connects to Socket.IO at `/ws`. Prisma uses PostgreSQL as the source of truth for deliveries, accounts, predictions, chat, and commentary. Redis backs Socket.IO's Redis adapter, simulator leadership, and a shared chat rate limiter.

Each simulator delivery is inserted into PostgreSQL before a `ball` event is emitted. Its `seq` is unique per match. The current scorecard is derived from deliveries in the current innings; legal deliveries alone advance overs. Commentary runs after the delivery event in a bounded in-process worker and is persisted separately. The `commentary` event contains `type`, `seq`, `text`, and an `AI` or `FALLBACK` status. Fallback text is prefixed `[Fallback]`; provider output is prefixed `[AI]`.

Replay reads persisted balls in ascending sequence order. The browser also detects sequence gaps and requests paged history. During replay and live delivery races, clients can see a live event before replay catches up; the browser's gap recovery reconciles it. The server currently does not provide a strict per-socket replay barrier across Redis adapter instances. A durable outbox/stream is needed for that guarantee.

## Data model

- `User`: bcrypt password hash and FAN/ADMIN role.
- `Match`: current innings and current score summary fields.
- `Ball`: delivery facts, legal-ball state, unique `(matchId, seq)`.
- `Commentary`: unique row per `(matchId, ballSeq)`, linked to a ball.
- `Prediction`: one row per user/match/innings/over, enforced by a database unique key.
- `ChatMessage`: persistent moderated fan message.

The scorecard and Ask facts are calculated from `Ball` rows. Predictions receive 10 points for the exact over-run bucket, 3 for an adjacent bucket, and 0 otherwise.

## AI behavior

`AI_PROVIDER` selects `groq`, `gemini`, `openrouter`, or `none`; `AI_MODEL` overrides the provider's default model. Keys are read only from the matching provider environment variable. `AI_TIMEOUT_MS`, `AI_MIN_INTERVAL_MS`, `AI_QUEUE_LIMIT`, and `AI_RETRY` bound commentary calls. No reasoning field is requested or returned.

Commentary is not on the scoring path. The single worker retries one 429/5xx response, then stores a clearly marked fallback if the call fails or returns invalid/empty content. The default 6.5 second pacing is below a 10 RPM provider limit, while the simulator can produce a ball every 2.5 seconds. The bounded queue can overflow; those deliveries receive fallback. This does not meet a literal requirement for AI-generated commentary on every ball. Multi-instance workers do not share a queue or deduplication lease, so commentary may also be attempted more than once when multiple API nodes handle work.

Ask the Match aggregates match facts in PostgreSQL, sends compact facts plus the question to the configured model, and checks that numeric claims occur in the supplied facts. If AI is disabled, unavailable, or fails validation, the API returns a deterministic answer from the database. Unsupported questions return `{ "answer": "I don't have enough match data to answer that yet." }`.

## Scaling limits

Redis adapter wiring is enabled after Redis connects. If Redis is unavailable the API runs in single-node mode. Each instance currently treats itself as simulator leader when Redis is down, so running multiple instances without Redis can create duplicate deliveries. The Redis lease and adapter have not been integration-tested in this workspace. Strict cross-instance ordered replay, durable commentary jobs, and a durable delivery outbox remain future work.

The Redis chat limiter uses a sorted-set sliding 10-second window and is shared across API instances while Redis is available. Its in-memory fallback is process-local and only appropriate for a single instance.
