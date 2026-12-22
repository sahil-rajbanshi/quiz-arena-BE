# Security Review (P7.2)

Walk of section 9 of `Plans/quiz-backend-architecture.md` against the code.
Each item lists where it is enforced, how it is tested, and any residual risk.

## Checklist walk

### 1. Never send `correctIndex` before `question:end`

**Status: verified.**

- REST quiz responses go through `src/serializers/quiz.js`. `serializeQuiz`
  only adds `correctIndex` when `includeCorrectAnswers` is true, and the
  controller sets that only when the caller is the owner.
- List and non-owner reads use an explicit Mongo projection (`PUBLIC_FIELDS` /
  `OWNER_FIELDS` in `src/services/quizService.js`) that omits `questions` or
  `questions.correctIndex`; the field is never fetched and then deleted.
- `GET /quizzes` returns summaries without `questions` at all.
- Room documents keep `questions` and `invite.token` at `select: false`
  (`src/models/room.js`). Game code opts in with `.select('+questions')` only
  where it needs the snapshot.
- Socket payloads:
  - `room:state` / `currentQuestion` come from `serializeRoomState`
    (`src/serializers/room.js`) and never read `correctIndex`.
  - `question:start` builds its payload from text, options, limit and points
    only (`src/game/engine.js`).
  - `correctIndex` is added only in `question:end` (`src/game/engine.js`) and in
    post-game review endpoints, which require status `finished`.
- The answer ack is always `{ accepted: true }` and never includes correctness.
- Tests: `tests/integration/quizzes.test.js` asserts the field is absent for
  guests and other users and present for the owner; `tests/integration/game.test.js`
  asserts `question:start` and `room:state` contain no `correctIndex`, and that
  review endpoints return 409 while the game is active.

### 2. Zod-validate every REST body and socket payload with `.strict()`

**Status: verified.**

- REST: `src/validation/*Schemas.js` are strict objects, enforced by the
  `validate` middleware for body, params and query.
- Sockets: `src/validation/socketSchemas.js` are strict; `registerHandler`
  parses every payload before the handler runs. Unknown keys such as
  `responseTimeMs` or `clientTime` are rejected with `VALIDATION_ERROR`.
- Tests: `tests/integration/resilience.test.js` sends client timing fields and
  gets a validation error with no answer stored; `tests/integration/auth.test.js`
  covers unknown keys and `$gt`-style operator payloads.
- Body limit: 100 kb JSON limit in `src/app.js`.

### 3. Ownership checks in the service layer

**Status: verified.**

- Quiz edit/delete check ownership in `quizService`; a non-owner gets 403 for a
  public quiz and 404 for a private one.
- Host-only operations (`getInvite`, `renewInvite`, `cancelRoom`,
  `transferHost`, `game:start`, host answer review) check `host` inside the
  service.
- Results/reviews require participation or host role, and status `finished`.
- `POST /quizzes` never accepts `owner` or `timesPlayed`; strict schemas reject
  those keys, and the service sets the owner from the token.

### 4. Rate-limit auth routes, joins, invite guesses and socket events

**Status: verified.**

- REST (`src/middleware/rateLimit.js`): auth limiter on register/login/refresh
  (15 minute window, `AUTH_RATE_MAX`), room-create limiter per user (1 minute,
  `ROOM_CREATE_RATE_MAX`), room preview limiter per IP (1 minute,
  `ROOM_PREVIEW_RATE_MAX`), general API limiter (`API_RATE_MAX`). 429 responses
  carry `Retry-After`.
- Sockets (`src/sockets/throttle.js`): per-connection sliding windows —
  `room:join` 5/10s, `room:leave` 5/10s, `game:start` 3/10s, `answer:submit`
  10/5s.
- Tests: `tests/unit/rateLimit.test.js`, rate-limit cases in
  `tests/integration/auth.test.js`, `rooms.test.js`, `lobby.test.js`.
- **Residual risk (accepted for single instance):** limiter state is in memory.
  A restart resets counters, and multiple instances would each have their own
  budget. Move to a shared store when scaling out.

### 5. Room codes from a safe alphabet with collision retry

**Status: verified.**

- `src/utils/roomCode.js` uses `crypto.randomInt` over an alphabet without
  `0/O/1/I/L`, six characters, and retries on duplicate-key errors with a
  bounded attempt count that throws a clear `ROOM_CODE_UNAVAILABLE` error.
- Unique index on `Room.code`.
- Tests: `tests/unit/utils.test.js` covers generation and retry/exhaustion;
  `tests/integration/rooms.test.js` covers creation.

### 6. Keep `invite.token` out of every response except the host's

**Status: verified.**

- `invite.token` is `select: false` in the room schema. Only invite reads and
  join checks request it explicitly.
- `GET /rooms/:code` (public preview) returns only `inviteStatus`
  (`valid`/`expired`/`invalid`/`none`), never the token.
- `GET/POST /rooms/:code/invite` verify the caller is the host before returning
  the link. Tokens are compared with `crypto.timingSafeEqual` over equal-length
  buffers.
- `POST /rooms` returns the raw token once at creation, to the host.
- Serializers for lobby broadcasts (`room:updated`) contain no token.
- Tests: `tests/integration/rooms.test.js` asserts non-hosts get 403 and that
  preview/broadcast payloads contain no token.

### 7. Explicit CORS origins for Express and Socket.io

**Status: verified.**

- `CORS_ORIGINS` is parsed into an allowlist in `src/config/env.js`.
- Express (`src/app.js`) rejects origins not in the list.
- Socket.io (`src/server.js`) uses the same allowlist in its `cors.origin`
  callback.
- `*` is only allowed if the operator explicitly configures it.
- **Operational note:** production must set the real frontend origin, not `*`.

## Additional checks (beyond the checklist)

| Area              | Control                                                                                                                                                     | Where                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Passwords         | bcrypt hash, `select: false`, never serialized                                                                                                              | `src/models/user.js`, `src/utils/authTokens.js`        |
| Login enumeration | Same 401 body for unknown email and wrong password; dummy hash compare keeps timing similar                                                                 | `src/services/authService.js`                          |
| Refresh tokens    | 32 random bytes, stored as HMAC-SHA256 with `JWT_REFRESH_SECRET`, rotated on use, reuse revokes all sessions for the user                                   | `src/services/authService.js`, `src/models/session.js` |
| Logging           | pino redacts auth/cookie headers, `password`, `passwordHash`, `refreshToken`, `token`, `invite.token`; errors are serialized with `pino.stdSerializers.err` | `src/utils/logger.js`                                  |
| Mongo operators   | `express-mongo-sanitize` strips `$`/`.` keys; Zod schemas also reject them                                                                                  | `src/app.js`                                           |
| HTTP headers      | helmet defaults; JSON body limit 100 kb                                                                                                                     | `src/app.js`                                           |
| Proxy             | `trust proxy` set to 1 so rate limiting keys on the real client IP behind one reverse proxy                                                                 | `src/app.js`                                           |
| JWT secrets       | Minimum 32 characters; production refuses example placeholders                                                                                              | `src/config/env.js`                                    |
| Room in use       | Quiz deletion blocked while a lobby/active room references it                                                                                               | `src/services/quizService.js`                          |
| Answer races      | Unique index `{ room, user, questionId }`; duplicate submit returns `ALREADY_ANSWERED`                                                                      | `src/models/answer.js`, `src/services/gameService.js`  |
| Client timestamps | Not accepted in schemas; `responseTimeMs` computed from server `startedAt`                                                                                  | `src/services/gameService.js`                          |
| Stats             | Atomic `statsAppliedAt` claim so stats apply once                                                                                                           | `src/services/gameService.js`                          |
| Graceful shutdown | New disconnect cleanup skipped during shutdown; in-flight cleanups drained before DB close                                                                  | `src/server.js`, `src/sockets/roomHandlers.js`         |

## Findings from the final review and load test

1. **Error objects were logged as `{ errorLabelSet: {} }`.** pino does not
   serialize `Error` values under an `error` key by default. Fixed by adding
   `serializers: { error: pino.stdSerializers.err }` to the logger.
2. **Mass disconnect during shutdown raced the DB close.** When the process
   received SIGTERM while disconnect handlers were running, `disconnectDB()`
   interrupted in-flight writes and logged `MongoClientClosedError`. Fixed by
   marking shutdown, skipping new presence cleanup, and awaiting in-flight
   cleanups before closing the DB.
3. **Earlier audit passes** confirmed `correctIndex` and `invite.token` are
   only reachable through the explicit owner/host paths listed above.

## Accepted residual risks

- **Room codes are not secrets in open mode.** The link contains the code, so
  anyone who has seen a link can type the code while the lobby is open.
  Mitigated by short invite TTLs, preview rate limits, stale-lobby sweeping and
  host cancellation. `link_only` mode (open decision D1) is intentionally not
  implemented.
- **Access tokens cannot be revoked before expiry** (15 minutes by default).
  Refresh tokens are revocable and rotated; a shorter `ACCESS_TOKEN_TTL_MIN`
  reduces the window.
- **Rate limits are per process.** Fine for the single-instance deployment this
  architecture targets; revisit with Redis when scaling horizontally.
- **No email verification, password reset, or admin moderation.** Listed as
  later work in the task plan.
- **TLS termination is external.** Run behind a reverse proxy with HTTPS and
  WebSocket upgrade support; do not expose the Node port directly.
