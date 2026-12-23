# Quiz Arena Backend

Multiplayer quiz backend: REST for accounts, quizzes, rooms and results;
Socket.io for live lobby and gameplay. Built with Node 22 (ESM), Express,
MongoDB/Mongoose, Zod and Socket.io, following
`Plans/quiz-backend-architecture.md` and `Plans/task.md`.

## Features

- JWT access tokens + rotating refresh tokens with reuse detection
- Public/private quizzes with owner-only editing and `correctIndex` stripping
- Rooms with short codes, expiring invite links, lobby preview and host controls
- Realtime lobby presence, multi-tab handling, host disconnect grace and transfer
- Server-authoritative game loop: time-based scoring, early close when everyone
  answered, idempotent question end, exactly-once stats
- Reconnect mid-game, boot-time recovery of active rooms, stale lobby sweeping,
  TTL cleanup
- Structured logging with request ids and secret redaction, rate limits,
  helmet, strict input validation
- OpenAPI spec, socket event reference, security review and load test results

## Requirements

- Node.js 20+ (22 recommended)
- MongoDB 7 replica set (local via Docker Compose or Atlas). The app uses
  atomic single-document updates and does not require transactions, but a
  replica set matches production.

## Quick start

```bash
npm install
cp .env.example .env
# edit .env: set MONGO_URI and generate strong JWT_SECRET / JWT_REFRESH_SECRET
npm run dev
```

Generate secrets:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

`GET http://localhost:3000/health` returns service status, DB ping, socket
count, active games, event-loop lag and memory usage. It returns `503` when the
database is unreachable.

### With Docker Compose

```bash
# .env needs JWT_SECRET and JWT_REFRESH_SECRET set
docker compose up --build
```

This starts MongoDB as a single-node replica set (`rs0`) and the app on port 3000. The compose file fails fast if the JWT secrets are missing.

## Environment variables

| Variable                 | Default                 | Notes                                            |
| ------------------------ | ----------------------- | ------------------------------------------------ |
| `NODE_ENV`               | `development`           | `production` refuses placeholder JWT secrets     |
| `PORT`                   | `3000`                  |                                                  |
| `LOG_LEVEL`              | `info`                  | pino level                                       |
| `MONGO_URI`              | required                | `mongodb://` or `mongodb+srv://`                 |
| `JWT_SECRET`             | required                | min 32 chars                                     |
| `JWT_REFRESH_SECRET`     | required                | min 32 chars; keys the refresh-token HMAC        |
| `ACCESS_TOKEN_TTL_MIN`   | `15`                    |                                                  |
| `REFRESH_TOKEN_TTL_DAYS` | `30`                    |                                                  |
| `BCRYPT_ROUNDS`          | `10`                    |                                                  |
| `APP_BASE_URL`           | `http://localhost:5173` | used to build invite links                       |
| `CORS_ORIGINS`           | `http://localhost:5173` | comma-separated allowlist for REST and Socket.io |
| `INVITE_TTL_MIN_DEFAULT` | `30`                    |                                                  |
| `INVITE_TTL_MIN_MAX`     | `1440`                  |                                                  |
| `HOST_GRACE_SEC`         | `30`                    | host disconnect grace before transfer/cancel     |
| `STALE_LOBBY_SEC`        | `600`                   | abandoned lobby timeout; swept every 60 s        |
| `AUTH_RATE_MAX`          | `10`                    | per IP per 15 min on auth routes                 |
| `ROOM_CREATE_RATE_MAX`   | `20`                    | per user per minute                              |
| `ROOM_PREVIEW_RATE_MAX`  | `120`                   | per IP per minute on room preview                |
| `API_RATE_MAX`           | `600`                   | per IP per minute on other API routes            |

## Scripts

| Command                   | What it does                                              |
| ------------------------- | --------------------------------------------------------- |
| `npm run dev`             | nodemon on `src/server.js`                                |
| `npm start`               | run the server                                            |
| `npm run lint`            | ESLint                                                    |
| `npm run format:check`    | Prettier check                                            |
| `npm test`                | full Vitest suite against an in-memory MongoDB replica    |
| `npm run test:coverage`   | coverage report (v8)                                      |
| `npm run load-test:local` | boot server + in-memory Mongo and run the 20×20 load test |
| `npm run load-test`       | run the load script against `BASE_URL`                    |

## Project layout

```
src/
  app.js                 Express app (helmet, CORS, routes, error handling, /health)
  server.js              HTTP + Socket.io, boot recovery, cleanup scheduler, shutdown
  config/                env validation, Mongoose connection
  models/                User, Session, Quiz, Room, Answer
  serializers/           explicit response shapes (never leak secrets)
  services/              auth, quiz, room, game, cleanup logic
  game/                  scoring, engine, registry, constants
  sockets/               auth, throttle, handler wrapper, room/game handlers, emitter
  controllers/ routes/   REST layer
  validation/            strict Zod schemas
  middleware/            auth, validation, rate limits, errors
  utils/                 tokens, room codes, invite tokens, pagination, logger, metrics
docs/
  openapi.yaml           REST API spec
  socket-events.md       Socket.io events, payloads, error codes
  security-review.md     checklist walk and residual risks
  load-test.md           load test procedure and recorded results
scripts/
  load-test.js           load generator
  load-harness.js        self-contained server + in-memory Mongo runner
tests/                   unit + integration tests
```

## API overview

Base path `/api/v1`. Errors always use
`{ "error": { "code", "message", "details?" } }`.

- `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`,
  `POST /auth/logout`
- `GET/PATCH /users/me`, `GET /users/me/games`, `GET /users/:id`
- `GET/POST /quizzes`, `GET /quizzes/mine`, `GET/PATCH/DELETE /quizzes/:id`
- `POST /rooms`, `GET/DELETE /rooms/:code`
- `GET/POST /rooms/:code/invite`
- `GET /rooms/:code/results`, `GET /rooms/:code/answers/me`,
  `GET /rooms/:code/answers`

Full request/response shapes: [`docs/openapi.yaml`](docs/openapi.yaml).
Realtime events: [`docs/socket-events.md`](docs/socket-events.md).

### Gameplay rules in brief

- The host observes; players join with the room code (open mode) or the invite
  token. Open decision D1 (`settings.joinMode`) is not implemented.
- `game:start` snapshots the quiz questions into the room; later quiz edits do
  not affect the running game.
- Scoring: correct answer earns
  `round(points * (1 - 0.5 * responseTimeMs / (timeLimitSec * 1000)))`, clamped
  to `[points / 2, points]`. Wrong or missing answers earn 0. Response time is
  computed on the server.
- The question ends at its deadline or as soon as every connected player has
  answered. `correctIndex` is only revealed in `question:end`.
- Ties for the top score all count as wins. If nobody scored, there are no
  winners.
- User stats and quiz `timesPlayed` are applied exactly once via an atomic
  `statsAppliedAt` claim.

## Resilience

- **Reconnect:** `room:join` restores the player and returns `room:state` with
  the open question, remaining time and whether they already answered.
- **Host disconnect:** grace timer (`HOST_GRACE_SEC`), cancelled if the host
  rejoins; otherwise host moves to the longest-connected player, or the lobby is
  cancelled when nobody is left.
- **Server restart:** boot scans `active` rooms, re-arms open question timers or
  closes overdue questions, and finishes rooms whose stats were not applied.
- **Stale lobbies:** lobbies with no connected players and no live socket for
  `STALE_LOBBY_SEC` are cancelled and their answers removed.
- **TTL:** room `expiresAt` and session `expiresAt` have MongoDB TTL indexes.
- **Shutdown:** SIGTERM stops the cleanup scheduler, stops accepting new
  connections, drains in-flight disconnect cleanup, then closes Socket.io and
  MongoDB.

## Testing

`npm test` runs unit tests (`scoring`, `utils`, `rateLimit`) and integration
tests (`auth`, `quizzes`, `rooms`, `lobby`, `game`, `resilience`) against an
in-memory MongoDB replica started once by `tests/globalSetup.js`. No external
database or `.env` is needed for tests.

Coverage highlights from the latest `npm run test:coverage`: ~95% statements
overall, 100% on serializers and controllers, ~96% on the game engine, 100% on
scoring and invite token logic. The remaining uncovered lines are defensive
branches in env/db boot code.

## Deployment notes

- Build the image with the included multi-stage `Dockerfile` (non-root user,
  `HEALTHCHECK` on `/health`).
- Run a single instance; game timers live in process memory and are recovered
  on boot from persisted `endsAt`. When scaling out, add
  `@socket.io/redis-adapter`, sticky sessions and a shared rate-limit store.
- Terminate TLS at a reverse proxy with WebSocket upgrade support. Set
  `CORS_ORIGINS` and `APP_BASE_URL` to the public frontend origin.
- Use a least-privilege MongoDB user and a replica set (Atlas or
  `docker-compose.yml`).
- `.github/workflows/ci.yml` runs lint, format check, tests and a Docker build.
- `/health` exposes metrics suitable for uptime checks and basic alerting.

## Known limitations

- `settings.joinMode` (`link_only`) is not implemented (open decision D1).
- Rate limiting is in memory per process.
- No email verification, password reset, admin moderation or rematch flow.
- Access tokens are valid until expiry (15 minutes by default); refresh tokens
  are rotated and revocable.
