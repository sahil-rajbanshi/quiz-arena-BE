# Quiz Backend: Task Plan

Build plan for the architecture in `quiz-backend-architecture.md`. Tasks are ordered so every phase ends with something you can run and test.

## How to use this file

- **IDs** (`P3.4`) are stable. Reference them in commits and PRs.
- **Size:** S is under half a day, M is about a day, L is two to three days. These are rough guesses for one developer, so adjust after Phase 1 once you know your real pace.
- **Done** means the acceptance criteria are met and a test covers them. A task without a test is not done.
- **Depends** lists tasks that must be finished first.

## Milestones

| Milestone | After phase | What works |
|---|---|---|
| M1: Accounts and quizzes | 2 | Register, log in, create and browse quizzes over REST |
| M2: Rooms and lobby | 4 | Create a room, share the code or link, players join a live lobby |
| M3: Playable game | 5 | A full game runs from start to final leaderboard |
| M4: Production ready | 8 | Survives restarts and disconnects, tested, deployed |

---

## Phase 0: Project setup

- [ ] **P0.1 Repository and tooling** (S)
  - `npm init`, Node 20+, ESLint, Prettier, `.editorconfig`, `.gitignore`, `.env.example`.
  - Scripts: `dev` (nodemon), `start`, `lint`, `test`.
  - *Acceptance:* `npm run lint` and `npm test` run clean on an empty project.
- [ ] **P0.2 Folder structure** (S)
  - Create the layout from section 2 of the architecture file, with empty modules and an index per folder.
  - *Acceptance:* structure matches the architecture document.
- [ ] **P0.3 Config module** (S)
  - `config/env.js` parses and validates env vars with Zod and exits on startup if any are missing.
  - Variables: `PORT`, `MONGO_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CORS_ORIGINS`, `APP_BASE_URL`, `INVITE_TTL_MIN_DEFAULT`, `INVITE_TTL_MIN_MAX`.
  - *Acceptance:* a missing variable produces a clear error naming it.
- [ ] **P0.4 Database connection** (S)
  - `config/db.js` with Mongoose, connection events logged, graceful shutdown on SIGTERM.
  - Use a replica set locally (Docker Compose or Atlas free tier) so behaviour matches production.
  - *Acceptance:* app boots, connects, and closes cleanly on Ctrl+C.
- [ ] **P0.5 Express skeleton** (S)
  - `app.js` with helmet, CORS allowlist, JSON body limit (for example 100 kb), pino-http logging, `GET /health`.
  - Separate `app.js` from `server.js` so tests can import the app without opening a port.
  - *Acceptance:* `GET /health` returns 200, and requests are logged with an id.
- [ ] **P0.6 Error handling** (S)
  - `ApiError` class, central error middleware, 404 handler, async wrapper for controllers.
  - Error shape: `{ error: { code, message, details? } }`.
  - *Acceptance:* thrown errors and unknown routes return the standard shape, with no stack traces outside development.
- [ ] **P0.7 Test harness** (M)
  - Jest (or Vitest) with `supertest` and `mongodb-memory-server` set up as a replica set.
  - Helpers: create user, get auth header, clear collections between tests.
  - *Acceptance:* one example test passes in CI-like conditions.
- [ ] **P0.8 Validation middleware** (S)
  - `validate(schema)` for body, params and query, using `.strict()` Zod schemas.
  - *Acceptance:* unknown keys and wrong types return 400 with field-level details.

## Phase 1: Users and auth

*Depends: Phase 0.*

- [ ] **P1.1 User model** (S)
  - Fields and indexes from the architecture file. `passwordHash` has `select: false`.
  - *Acceptance:* duplicate username or email is rejected by the unique index.
- [ ] **P1.2 Session model** (S)
  - Hashed refresh token, `userId`, `expiresAt` with a TTL index, optional device label.
  - *Acceptance:* expired sessions are removed by MongoDB.
- [ ] **P1.3 Password and token utilities** (M)
  - argon2 or bcrypt hash and verify. Access JWT (15 min). Refresh token as 32 random bytes, stored as a SHA-256 hash.
  - *Acceptance:* unit tests for hashing, token signing, expiry and tampering.
- [ ] **P1.4 `POST /auth/register`** (M)
  - Validate username (3 to 24 chars), email, password (minimum length). Return the user and tokens.
  - Case-insensitive uniqueness for email.
  - *Acceptance:* weak input gives 400, duplicates give 409, the response never contains `passwordHash`.
- [ ] **P1.5 `POST /auth/login`** (S)
  - Same error for wrong email and wrong password, so accounts cannot be enumerated.
  - *Acceptance:* both failure cases return an identical 401 body.
- [ ] **P1.6 `POST /auth/refresh` with rotation** (M)
  - Each refresh issues a new refresh token and invalidates the old one. Reuse of an old token revokes that session.
  - *Acceptance:* old token fails after use, and reuse is detected.
- [ ] **P1.7 `POST /auth/logout`** (S)
  - Deletes the session.
  - *Acceptance:* the refresh token no longer works afterwards.
- [ ] **P1.8 Auth middleware** (S)
  - Verifies the access token and sets `req.user`. Optional-auth variant for public routes.
  - *Acceptance:* missing, malformed and expired tokens each return 401 with a distinct code.
- [ ] **P1.9 User endpoints** (S)
  - `GET /users/me`, `PATCH /users/me` (username, avatarUrl), `GET /users/:id` (no email).
  - *Acceptance:* a user cannot edit another user, and the public profile hides the email.
- [ ] **P1.10 Rate limiting on auth** (S)
  - Strict limits on register, login and refresh, keyed by IP.
  - *Acceptance:* the limit returns 429 with a `Retry-After` header.

## Phase 2: Quizzes

*Depends: Phase 1.*

- [ ] **P2.1 Quiz model** (M)
  - Embedded questions, 1 to 50, options 2 to 4, `correctIndex` validated against the options length.
  - Indexes: `{ visibility, category, createdAt }` and a text index on title and tags.
  - *Acceptance:* invalid questions are rejected with a clear message.
- [ ] **P2.2 Quiz serializer** (S)
  - One function decides what a caller may see. Non-owners never get `correctIndex`.
  - Use explicit field projection, not field deletion after the fact.
  - *Acceptance:* a test confirms `correctIndex` is absent for guests and other users, and present for the owner.
- [ ] **P2.3 `POST /quizzes`** (S)
  - Any authenticated user. The owner comes from the token, never from the body.
  - *Acceptance:* a client cannot set `owner` or `timesPlayed`.
- [ ] **P2.4 `GET /quizzes` (public listing)** (M)
  - Public quizzes only. Search, category filter, pagination, newest first.
  - *Acceptance:* private quizzes never appear, and pagination is stable.
- [ ] **P2.5 `GET /quizzes/mine`** (S)
  - Includes private quizzes, with `correctIndex`.
  - *Acceptance:* only the caller's quizzes are returned.
- [ ] **P2.6 `GET /quizzes/:id`** (S)
  - Public quizzes are visible to anyone, private ones only to the owner (404 for others).
  - *Acceptance:* a private quiz returns 404, not 403, to non-owners.
- [ ] **P2.7 `PATCH` and `DELETE /quizzes/:id`** (M)
  - Owner only. Decide and document what happens to quizzes referenced by rooms in progress. Rooms hold a snapshot, so edits are safe.
  - *Acceptance:* non-owners get 404 or 403, and editing a quiz does not change an active room.
- [ ] **P2.8 Quiz service tests** (M)
  - Cover ownership, visibility and serialization.
  - *Acceptance:* all the access rules above are covered by tests.

**Milestone M1 reached.**

## Phase 3: Rooms (REST) and invites

*Depends: Phase 2.*

- [ ] **P3.1 Room model** (M)
  - Fields from the architecture file, including `invite`, `settings.inviteTtlMin`, `players`, `currentQuestion` and the `expiresAt` TTL index.
  - `questions` has `select: false`.
  - *Acceptance:* a room can be created and stored, and `invite.token` is not returned by default queries.
- [ ] **P3.2 Room code generator** (S)
  - 6 characters from an alphabet without 0, O, 1, I and L. Retry on duplicate key, up to a small limit.
  - *Acceptance:* a collision test (forced duplicate) retries and succeeds, and exhausting retries throws a clear error.
- [ ] **P3.3 Invite token utilities** (S)
  - `inviteToken.js`: generate 24 random bytes as base64url, compare with `crypto.timingSafeEqual`, build the link from `APP_BASE_URL`.
  - *Acceptance:* unit tests for generation, equal and unequal comparison, and different-length input.
- [ ] **P3.4 `POST /rooms`** (M)
  - Body: `quizId`, optional `inviteTtlMin`. The quiz must be public or owned by the caller.
  - Sets the host to the caller, status `lobby`, `invite.expiresAt = now + ttl`, and a room `expiresAt` that is later than the invite expiry.
  - Returns the room code, link and invite expiry.
  - *Acceptance:* a private quiz owned by someone else is rejected, TTL outside 5 to 1440 is rejected, and the response contains a working link.
- [ ] **P3.5 `GET /rooms/:code` (lobby preview)** (M)
  - Returns quiz title, host username, player count, max players, status.
  - With `?t=` it also returns `inviteStatus`: `valid`, `expired`, `invalid` or `none`.
  - Never returns the token, the questions or `correctIndex`.
  - *Acceptance:* each invite status is covered by a test.
- [ ] **P3.6 `GET /rooms/:code/invite`** (S)
  - Host only. Returns the current link and expiry. If expired, returns the expiry and a flag so the UI can offer renewal.
  - *Acceptance:* non-hosts get 403, and the token never appears for anyone else.
- [ ] **P3.7 `POST /rooms/:code/invite` (renew)** (M)
  - Host only, lobby only. New token, new expiry, and extension of the room `expiresAt` if needed.
  - *Acceptance:* the old token stops validating immediately, the code is unchanged, and calling it on an active room returns an error.
- [ ] **P3.8 `DELETE /rooms/:code`** (S)
  - Host cancels. Status becomes `cancelled`. Notifying connected sockets is added in Phase 4.
  - *Acceptance:* only the host can cancel, and a finished room cannot be cancelled.
- [ ] **P3.9 Join-check service function** (M)
  - One function used by both the preview and the socket join: room exists, status is lobby, not full, invite valid.
  - Returns a typed result or throws one of `ROOM_NOT_FOUND`, `ROOM_NOT_JOINABLE`, `ROOM_FULL`, `INVITE_EXPIRED`, `INVITE_INVALID`.
  - *Acceptance:* a table-driven test covers every error and the success case.
- [ ] **P3.10 Rate limits for rooms** (S)
  - Limits on `POST /rooms` per user, and on `GET /rooms/:code` per IP to slow code guessing.
  - *Acceptance:* the limits return 429 and are covered by a test.

## Phase 4: Sockets and the lobby

*Depends: Phase 3.*

- [ ] **P4.1 Socket.io server setup** (S)
  - Attach to the HTTP server in `server.js`, with explicit CORS origins.
  - *Acceptance:* a client can connect to the server.
- [ ] **P4.2 Socket auth middleware** (S)
  - Verify the JWT from `handshake.auth.token`, set `socket.data.user`, reject otherwise.
  - *Acceptance:* a connection without a valid token is refused, with a clear error.
- [ ] **P4.3 Event validation and acks** (M)
  - A wrapper that validates each payload with Zod, catches errors, and always replies through the acknowledgement as `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.
  - *Acceptance:* a malformed payload gets an error ack and never crashes the process.
- [ ] **P4.4 `room:join`** (L)
  - Payload `{ code, token? }`. Uses the join-check from P3.9.
  - Adds the player with one atomic update that checks status and capacity: `updateOne({ code, status: 'lobby', 'players.user': { $ne: uid }, $expr: { $lt: [{ $size: '$players' }, '$settings.maxPlayers'] } }, { $push: ... })`.
  - A player already in the room is restored (`connected: true`) instead of added again.
  - Joins the Socket.io room, sends `room:state` to the joiner, broadcasts `room:updated`.
  - *Acceptance:* two simultaneous joins into the last open slot result in exactly one success.
- [ ] **P4.5 `room:leave`** (S)
  - Removes the player in the lobby, or marks them disconnected during a game. Broadcasts `room:updated`.
  - *Acceptance:* the player list updates for everyone.
- [ ] **P4.6 Disconnect handling** (M)
  - On disconnect, set `connected: false` and broadcast. Handle a user connected from two tabs: do not mark them disconnected while another socket for the same user is still in the room.
  - *Acceptance:* closing one of two tabs keeps the player connected.
- [ ] **P4.7 Cancel broadcast** (S)
  - `DELETE /rooms/:code` emits `room:closed` to the room and disconnects its sockets from it.
  - *Acceptance:* connected clients receive `room:closed`.
- [ ] **P4.8 Socket throttling** (S)
  - Per-connection limits on `room:join` and later on `answer:submit`.
  - *Acceptance:* excess events get a rate-limit error ack.
- [ ] **P4.9 Lobby integration test** (M)
  - Two socket clients plus REST: create room, join with the code, join with the link token, fail with an expired token, fail when full.
  - *Acceptance:* all scenarios pass reliably.

**Milestone M2 reached.**

## Phase 5: Game engine

*Depends: Phase 4.*

- [ ] **P5.1 Scoring module** (S)
  - `scoring.js`: `points = isCorrect ? round(base * (1 - 0.5 * responseTimeMs / (timeLimitSec * 1000))) : 0`, clamped to `[base / 2, base]`.
  - *Acceptance:* unit tests at 0 ms, half time, full time, beyond the limit and incorrect answers.
- [ ] **P5.2 `game:start`** (M)
  - Host only, lobby only, at least one player (decide whether the host alone can play).
  - Copies the quiz questions into `room.questions`, sets status `active` and `startedAt`, bumps room `expiresAt` far enough for the game to finish, increments `quiz.timesPlayed`, emits `game:started`.
  - *Acceptance:* a non-host gets an error, and editing the quiz afterwards does not change the room.
- [ ] **P5.3 GameEngine class** (L)
  - One instance per active room, held in a registry keyed by room id. Methods: `start`, `startQuestion(i)`, `endQuestion(i)`, `finish`.
  - Keep timers and nothing else in memory. All state lives in MongoDB.
  - *Acceptance:* the engine can be driven in tests with fake timers.
- [ ] **P5.4 `startQuestion`** (M)
  - Persist `currentQuestion { index, startedAt, endsAt, closed: false }`, emit `question:start` using a projection without `correctIndex`, arm the timer for the deadline.
  - *Acceptance:* the emitted payload is checked in a test to contain no correct answer.
- [ ] **P5.5 `answer:submit`** (L)
  - Checks in order: room active, question not closed, `questionId` matches the current question, `now <= endsAt + 300 ms` grace, `selectedIndex` within range.
  - Computes `responseTimeMs` on the server, inserts the Answer, handles the duplicate key error as "already answered", then adds points with an atomic `$inc` on the player's entry.
  - Ack returns `accepted` only. It must not reveal whether the answer was correct before the question ends.
  - *Acceptance:* a double submit from two sockets records one answer, and a late answer is rejected.
- [ ] **P5.6 `answer:count` broadcast** (S)
  - Emit how many players have answered, without saying who chose what.
  - *Acceptance:* the count matches the number of stored answers.
- [ ] **P5.7 `endQuestion` (idempotent)** (M)
  - Guarded `findOneAndUpdate` on `currentQuestion.closed: false`. If nothing matched, return without emitting.
  - Emits `question:end` with `correctIndex`, per-player points and the leaderboard.
  - *Acceptance:* calling it twice, or from the timer and the early-close path at once, emits once.
- [ ] **P5.8 Early close** (S)
  - When every connected player has answered, call `endQuestion` immediately and clear the timer.
  - *Acceptance:* a game with all players answering quickly advances without waiting for the deadline.
- [ ] **P5.9 Interlude and advance** (S)
  - Wait `settings.interludeSec`, then start the next question or finish.
  - *Acceptance:* the sequence of events over a full game matches the architecture document.
- [ ] **P5.10 `finish`** (M)
  - Set status `finished` and `finishedAt`, emit `game:finished` with the final leaderboard, update each user's `stats` with `$inc`, set a retention `expiresAt` for the room.
  - Make the stats update idempotent so a retry cannot double-count.
  - *Acceptance:* stats change exactly once per finished game.
- [ ] **P5.11 Results and review endpoints** (M)
  - `GET /rooms/:code/results`, `GET /rooms/:code/answers/me`, `GET /rooms/:code/answers` (host only). Only after the game is finished, so nothing leaks early.
  - *Acceptance:* each returns 403 or 409 while the game is active.
- [ ] **P5.12 Full game integration test** (L)
  - Three socket clients play a three-question quiz through to the final leaderboard, with one player timing out on a question.
  - *Acceptance:* scores, ranking and stored answers match hand-calculated values.

**Milestone M3 reached.**

## Phase 6: Resilience

*Depends: Phase 5.*

- [ ] **P6.1 Reconnect during a game** (M)
  - A returning player re-emits `room:join` and receives `room:state` including the current question, remaining time (from `endsAt`) and their score. They must not receive a question they have already answered as open.
  - *Acceptance:* a client that drops and reconnects mid-question can still answer within the deadline.
- [ ] **P6.2 Host disconnect grace** (M)
  - A 30-second timer after the host disconnects. If they return, cancel the timer. If not, transfer the host to the longest-connected player, or cancel the room if it is in the lobby.
  - Broadcast the new host.
  - *Acceptance:* both outcomes are tested with fake timers.
- [ ] **P6.3 Boot-time recovery** (L)
  - On startup, find rooms with status `active`. For each, compare `currentQuestion.endsAt` with now: if the question is still open, re-arm the timer, otherwise call `endQuestion` and continue.
  - *Acceptance:* kill the process mid-question, restart it, and the game continues.
- [ ] **P6.4 Stale room cleanup** (S)
  - Verify the TTL index removes abandoned rooms. Also close lobbies with no connected players after a timeout, and delete their Answers if any.
  - *Acceptance:* an abandoned lobby is cancelled, and TTL deletion is confirmed in a test or manual run.
- [ ] **P6.5 Graceful shutdown** (S)
  - On SIGTERM, stop accepting connections, let in-flight events finish, close Socket.io and the database.
  - *Acceptance:* a deploy does not produce dropped acknowledgements in a test.
- [ ] **P6.6 Edge-case sweep** (M)
  - Host leaves the lobby, last player leaves, quiz deleted while a room is in lobby, all players disconnected mid-question, a clock-skewed client.
  - *Acceptance:* each case has a test and a defined behaviour.

## Phase 7: Polish and quality

*Depends: Phase 5 (can overlap with Phase 6).*

- [ ] **P7.1 Game history** (M)
  - `GET /users/me/games` with pagination: rooms the user played, rank, score, quiz title.
  - Add the indexes needed for this query.
  - *Acceptance:* results are paginated, and the query is covered by an index (check with `explain`).
- [ ] **P7.2 Security review pass** (M)
  - Walk the checklist in section 9 of the architecture file against the code. Specifically grep for any path that serializes `correctIndex`, `invite.token` or `passwordHash`.
  - *Acceptance:* a written list of findings, each fixed or accepted.
- [ ] **P7.3 Input hardening** (S)
  - Confirm Mongo operator stripping, body size limits, string length caps and `.strict()` on every schema.
  - *Acceptance:* a test sends `{ "$gt": "" }` style payloads and gets 400.
- [ ] **P7.4 Indexes audit** (S)
  - Run `explain` on the hot queries: quiz listing, room by code, answers by room and question.
  - *Acceptance:* no collection scans on those queries.
- [ ] **P7.5 Test coverage target** (M)
  - Aim for the services, scoring, invite logic and game engine at high coverage. Do not chase a number on controllers.
  - *Acceptance:* coverage report reviewed, and gaps in critical paths are filled.
- [ ] **P7.6 Load sanity test** (M)
  - Script that simulates, for example, 20 rooms with 20 players each answering on every question.
  - Watch event loop lag, memory and Mongo operation times.
  - *Acceptance:* results are recorded, with a note of where the single instance breaks down.
- [ ] **P7.7 API documentation** (M)
  - OpenAPI file for REST and a markdown reference for socket events and error codes.
  - *Acceptance:* a frontend developer can build against it without reading the code.
- [ ] **P7.8 Structured logging and request ids** (S)
  - Log room code, user id and event name on socket events. Never log tokens or passwords.
  - *Acceptance:* one game can be traced through the logs.

## Phase 8: Deployment

*Depends: Phase 6 and Phase 7.*

- [ ] **P8.1 Dockerfile and compose file** (S)
  - Multi-stage build, non-root user, healthcheck.
  - *Acceptance:* `docker compose up` brings up the app and a Mongo replica set.
- [ ] **P8.2 Environment and secrets** (S)
  - Production values for all env vars, with strong secrets kept out of the repo.
  - *Acceptance:* the app refuses to start with default or missing secrets in production.
- [ ] **P8.3 Production database** (S)
  - Atlas (or a managed replica set), a restricted database user, IP allowlist, backups on.
  - *Acceptance:* the app connects with the least-privilege user.
- [ ] **P8.4 Hosting and TLS** (M)
  - A single instance behind a reverse proxy with TLS and WebSocket support. Confirm proxy timeouts do not cut idle sockets.
  - *Acceptance:* a game works end to end through the proxy.
- [ ] **P8.5 CI pipeline** (M)
  - Lint, tests and a Docker build on each push.
  - *Acceptance:* a failing test blocks the merge.
- [ ] **P8.6 Monitoring** (S)
  - Uptime check on `/health`, error alerts, and basic metrics (connected sockets, active rooms).
  - *Acceptance:* an induced failure triggers an alert.

**Milestone M4 reached.**

---

## Decision-dependent task

Pending the open decision in section 11 of the architecture file.

- [ ] **D1 `settings.joinMode`** (S)
  - Add `joinMode` (`open` or `link_only`) to room settings and to `POST /rooms`. In the join check, reject a bare code with `INVITE_INVALID` when the mode is `link_only`.
  - Do this only if expiry should close the room to new joiners. Without it, anyone who has seen the link can still type the code.
  - *Acceptance:* in `link_only` mode a code-only join fails and a valid token succeeds. In `open` mode behaviour is unchanged.

## Later (not in this plan)

- Redis adapter and sticky sessions, only when one instance is not enough.
- Email verification and password reset.
- Reconnecting players across devices.
- Spectator mode, team games, question images.
- Admin moderation of public quizzes.
- Rematch from a finished room.

## Risks to watch

| Risk | Where it shows up | Mitigation |
|---|---|---|
| Timers lost on restart | P5.3, P6.3 | Persist `endsAt`, re-arm on boot, test by killing the process |
| Answer race conditions | P4.4, P5.5 | Unique index and atomic updates, with concurrent tests |
| Answer leaks to clients | P2.2, P5.4, P7.2 | Explicit projections plus tests that assert the field is absent |
| Brute-forced room codes | P3.5, P3.10 | Rate limits, short-lived lobbies, `link_only` mode if needed |
| Single instance ceiling | P7.6 | Measure early, scale only when the numbers say so |
