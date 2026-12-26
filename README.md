# Krikbuzz Live

Krikbuzz Live is a mobile-first live cricket centre. The Node API persists each delivery before publishing it; a React client applies an ordered, deduplicated feed and catches up from PostgreSQL after reconnects. AI commentary runs outside the scoring path and has a deterministic local fallback.

## Architecture

```mermaid
flowchart LR
  Browser[React / Vite client] <-->|REST + Socket.IO /ws| API[Express API instances]
  API --> PG[(PostgreSQL / Prisma)]
  API <--> Redis[(Redis: Socket.IO adapter + rate limits)]
  API --> Jobs[Async commentary worker]
  Jobs --> AI[Gemini / Groq / OpenRouter]
  Jobs --> PG
```

The original repository diagram is retained at [image.png](image.png).

Folders: `client/` contains the responsive React interface and sequence-aware Zustand store; `server/` contains the Express, Socket.IO, match and API code; `prisma/` contains the database model and seed; `infrastructure/docker/` contains service images.

## Stack and local start

- React, TypeScript, Vite, Tailwind CSS, React Router, TanStack Query, Zustand, Lucide, Socket.IO client.
- Node.js, TypeScript, Express, Socket.IO, Prisma, PostgreSQL, Redis, Zod, JWT, bcrypt.
- Docker Compose runs PostgreSQL and Redis. The server and client image definitions are also provided.

```sh
cp .env.example .env
npm install
docker compose up -d postgres redis
npx prisma generate
npx prisma migrate dev --name init
npm run db:seed
npm run dev
```

Open `http://localhost:5173`; API health is at `http://localhost:4000/api/health`. Docker can run the whole stack with `docker compose up --build`, after configuring `.env`. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before seeding to provision an admin. Public signup always creates FAN accounts. Do not use the example secrets in a deployed environment.

### Environment

`DATABASE_URL` (Postgres connection string), `REDIS_URL`, `JWT_SECRET` (long random secret), `PORT`, `CLIENT_ORIGIN`, `AI_PROVIDER` (`none`, `gemini`, `groq`, `openrouter`), provider key (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`), and optional `ADMIN_EMAIL`/`ADMIN_PASSWORD`. Gemini, Groq and OpenRouter adapters are available for commentary and moderation. No credentials are needed for deterministic fallback behavior.

## Data model

`User` owns `Prediction` and `ChatMessage`; `Match` owns `Ball`, `Commentary`, predictions and chat. `Ball` has unique `(matchId, seq)` and the scorecard is aggregated from persisted deliveries. `Prediction` has unique `(userId, matchId, innings, overNumber)`. `Commentary` has unique `(matchId, ballSeq)` and a foreign key to the matching ball. Cascading deletes remove match/user dependents. Indexes support match history, innings/overs, chat timelines and prediction standings. Match total fields are updated in the same transaction for quick current state, while delivery records remain the recoverable source of scorecard truth.

## API

All JSON errors use `{ "error": "..." }`; invalid Zod input returns 400, missing/invalid auth 401 and insufficient role 403.

| Method and path | Access | Purpose |
|---|---|---|
| `GET /api/health` | public | Health status |
| `POST /api/auth/signup` | public | Create FAN and return JWT + user |
| `POST /api/auth/login` | public | Verify credentials and return JWT + user |
| `GET /api/matches` | public | Match cards and derived scorecards |
| `GET /api/matches/:id/balls?since=0&limit=500` | public | Ascending delivery pages; `nextSince`/`hasMore` when another page exists |
| `POST /api/matches/:id/predictions` | FAN/Admin | Submit `{innings, over, bucket}` (`0-5`, `6-10`, `11+`) before over starts |
| `GET /api/matches/:id/leaderboard` | public | Ranked points and counts |
| `POST /api/matches/:id/chat` | authenticated | Submit moderated chat, maximum 500 chars and 5 per 10 seconds/user |
| `POST /api/matches/:id/ask` | authenticated | Ask for match facts; unsupported questions explicitly refuse |
| `POST /api/matches/:id/simulate` | ADMIN | `{action:"start"|"pause"|"step"}` simulation control |

Auth uses `Authorization: Bearer <token>`. Passwords are bcrypt hashed. The access token currently lasts seven days.

## WebSocket and recovery

Connect to Socket.IO at `/ws?matchId=demo&since=123`; authenticated clients may pass a bearer token in Socket.IO `auth.token`. The server joins the match room before reading a high-water sequence. It replays persisted rows in ascending batches, buffers deliveries published while replay runs, then flushes and deduplicates. A client sends its last fully applied sequence on reconnect. The client also persists its sequence in local storage and requests `GET /balls?since=N` if it sees a gap. The HTTP endpoint paginates instead of silently truncating a long outage. Commentary uses a separate `commentary` event keyed by ball sequence.

Ball events contain `type`, `seq`, `matchId`, innings/over/ball coordinates, runs/extras, wicket/legal flags, batter/bowler, a score snapshot and ISO timestamp. Socket.IO heartbeats and automatic exponential reconnects provide liveness and recovery.

## Cricket and prediction logic

The demo simulator generates legal scoring outcomes and extras, persists a monotonically sequenced delivery in a serializable transaction, updates its match summary, then publishes. Legal deliveries alone advance ball/over counts. Wides/no-balls count as extras and do not consume a legal ball. The demo uses named batting/bowling lineups, strike rotation for odd runs and over changes, and wicket replacement. It is intentionally a demo ruleset rather than a full competition engine.

Prediction submissions reject an innings/over once its first legal ball begins and the unique key rejects duplicates. At over completion, the simulator computes total runs from persisted events and applies 10 for exact bucket, 3 for adjacent bucket and 0 otherwise. The `scoredAt IS NULL` guard makes retries idempotent.

## AI, moderation and Q&A

The delivery transaction and publish do not wait for an AI provider. A post-publish async task writes one unique commentary row and broadcasts it when ready; failure uses a concise deterministic line. Gemini, Groq and OpenRouter commentary adapters are selected by environment; no configured key means local fallback. Q&A numerical answers use Prisma-backed facts (score, wickets, run rate, boundaries, top batter, last bowler/over) and unsupported questions return `I don't have enough match data to answer that yet.` It does not pass unchecked LLM numbers through. Chat moderation calls the configured provider when available with a three second timeout and deterministic severe-abuse fallback, then applies Redis counters (single-process memory fallback if Redis is down).

## Scaling and deployment

API processes are stateless apart from per-socket replay buffers. Redis adapter distributes Socket.IO room events and a Redis lease elects a single demo simulator. Redis also holds rate-limit counters. PostgreSQL indexes and bounded history pages keep reads predictable. At 100,000 connected fans, the first pressure points are socket memory/network fan-out and database connections/replay load. Use a dedicated Socket.IO tier, Redis Cluster or managed pub/sub, connection pooling (PgBouncer), read replicas for history, a durable event stream such as Kafka/NATS for fan-out, and shard matches/rooms across regions. The current implementation does not include production autoscaling, Redis cluster configuration, a durable transactional outbox, or an external load test.

## Tests and known limits

Run `npm test` for cricket domain helper coverage and `npm run build` for TypeScript and client production builds. `docker compose up --build` starts services and deploys the committed initial Prisma migration. This environment cannot start containers (Docker is absent and Podman user namespaces are denied), so a PostgreSQL-backed end-to-end run and 50-client WebSocket load test could not be executed. Innings cycle automatically; completed demo matches restart as a new innings pair with a higher innings number and globally increasing ball sequence. Commentary retries are not yet implemented. These limits mean the repository is a functional implementation slice, not a verified 100k-user production deployment.
