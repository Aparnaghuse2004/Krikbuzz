# Krikbuzz Live

Krikbuzz Live is a React and Express cricket match centre. It stores deliveries in PostgreSQL, publishes live ball events over Socket.IO, and offers fan predictions, chat, and match questions.

## Setup

Requirements: Node.js 20+, npm, PostgreSQL 16+, and Redis 7+ for multi-instance coordination and shared rate limiting. Docker Compose is available for local services.

```sh
cp .env.example .env
npm install
docker compose up -d postgres redis
npm run db:generate
npx prisma migrate deploy
npm run db:seed
npm run dev
```

Open `http://localhost:5173`; the API health endpoint is `http://localhost:4000/api/health`. `.env` is ignored by Git. Do not use real credentials in a local demo. Signup creates FAN accounts only. For an admin, set `ADMIN_EMAIL` and a disposable `ADMIN_PASSWORD` in your local `.env` before running the seed. The seed hashes that password with bcrypt; it does not create a default admin.

## Configuration

See [.env.example](.env.example) for names and safe placeholders. Required production settings include `DATABASE_URL`, `JWT_SECRET` (at least 32 characters), and `CLIENT_ORIGIN`. `REDIS_URL` enables shared Socket.IO fan-out, simulator leadership, and chat limits. `AI_PROVIDER` is `none`, `groq`, `gemini`, or `openrouter`; set only the matching API key. `AI_MODEL`, `AI_TIMEOUT_MS`, `AI_MIN_INTERVAL_MS`, `AI_QUEUE_LIMIT`, and `AI_RETRY` control provider behavior. AI is optional; deterministic answers and labeled commentary fallback are used when it is unavailable.

## API

Bearer authentication uses `Authorization: Bearer <token>`. Passwords are bcrypt hashed; JWTs last seven days. Public signup always assigns FAN. The server checks ADMIN on simulation routes.

| Method and path | Access | Purpose |
|---|---|---|
| `GET /api/health` | Public | Health response |
| `POST /api/auth/signup` | Public | Create FAN; `{name,email,password}` |
| `POST /api/auth/login` | Public | Verify credentials; returns `{token,user}` |
| `GET /api/matches` | Public | Match summaries and current innings scorecards |
| `GET /api/matches/:id/balls?since=0&limit=500` | Public | Ascending ball history with pagination |
| `POST /api/matches/:id/predictions` | Signed in | `{innings,over,bucket}`; one prediction per over |
| `GET /api/matches/:id/leaderboard` | Public | Ranked prediction scores |
| `GET /api/matches/:id/chat` | Signed in | Recent persistent chat |
| `POST /api/matches/:id/chat` | Signed in | `{text}`; moderation and 5 messages per 10 seconds |
| `POST /api/matches/:id/ask` | Signed in | `{question}`; response `{answer}` |
| `POST /api/matches/:id/simulate` | ADMIN | `{action:"start"|"pause"|"step"}` |

Validation failures return 400, missing/invalid authentication 401, insufficient role 403, moderated chat 422, rate limit 429, and duplicate prediction 409.

## WebSocket

Connect with Socket.IO at path `/ws`, for example `/ws?matchId=demo&since=123`. `ball` events contain `type: "ball"`, a match-wide increasing `seq`, innings/over/ball, delivery facts, score snapshot, and timestamp. Commentary arrives separately as `commentary` with `type`, `seq`, `text`, and `status` (`AI` or `FALLBACK`). Chat is emitted as `chat`. Clients should reconnect with their last fully applied sequence and use the paged balls endpoint if they observe a sequence gap.

## Cricket rules and predictions

Wides and no-balls are illegal deliveries and do not advance the over. Byes and leg-byes are legal. Score, wicket, legal-ball, and run-rate values are derived from delivery rows for the current innings. The simulator is a demo ruleset with a limited lineup and simplified dismissal/strike behavior, not a full cricket scoring engine.

Prediction bucket scoring is exact=10, adjacent=3, otherwise=0. A unique database key rejects duplicate concurrent submissions. A prediction is accepted only for the next over before a delivery in that over begins.

## Tests and builds

```sh
npm test
npm run build
```

`npm test` runs Vitest unit tests. `npm run build` compiles the server TypeScript and creates the Vite production bundle. Database integration, real provider, Redis adapter, and 50-client load tests require the local services and external credentials described above; they have not been verified in this workspace. Current code-level limits are detailed in [ARCHITECTURE.md](ARCHITECTURE.md), and AI call behavior is recorded in [AI_USAGE_LOG.md](AI_USAGE_LOG.md).

In this audit, `npm test` passed 10 unit tests (including password hashing, JWT validation, and role helper checks), `npx tsc -p client/tsconfig.json` passed, and `npm run build` passed. PostgreSQL/Redis integration, actual provider responses, and concurrent Socket.IO load could not be run in this workspace; see the final audit report for the environment blockers.

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for data flow, tables, replay and scaling limitations. Prisma schema and versioned SQL migrations are in `prisma/`; apply committed migrations with `npx prisma migrate deploy`.
