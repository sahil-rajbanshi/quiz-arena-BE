# Quiz Backend Architecture

Multiplayer quiz backend built with Node.js, Express, MongoDB and Socket.io. Users create quizzes over REST. Any user can open a room for a quiz, share a join code or an expiring invite link, and run a live game over sockets. The server is the only authority for timing, scoring and answers.

## Contents

1. [Stack](#1-stack)
2. [Project structure](#2-project-structure)
3. [Data models](#3-data-models)
4. [Room code and invite link](#4-room-code-and-invite-link)
5. [REST API](#5-rest-api)
6. [Realtime design (Socket.io)](#6-realtime-design-socketio)
7. [Game integrity and scoring](#7-game-integrity-and-scoring)
8. [Scaling and its limits](#8-scaling-and-its-limits)
9. [Security checklist](#9-security-checklist)
10. [Build order](#10-build-order)
11. [Open decision](#11-open-decision)

---

## 1. Stack

| Concern | Choice |
|---|---|
| Runtime / framework | Node 20+, Express |
| Database | MongoDB (Atlas or a local replica set) with Mongoose |
| Realtime | Socket.io |
| Validation | Zod, strict schemas on every request body and socket payload |
| Auth | JWT access token (15 min) plus rotating refresh token, argon2 or bcrypt for passwords |
| Hardening | helmet, cors allowlist, express-rate-limit, express-mongo-sanitize |
| Logging | pino |

Environment variables: `PORT`, `MONGO_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CORS_ORIGINS`, `APP_BASE_URL` (used to build invite links), `INVITE_TTL_MIN_DEFAULT` (30), `INVITE_TTL_MIN_MAX` (1440).

## 2. Project structure

Layers are strict: routes call controllers, controllers call services, services call models. Socket handlers call the same services and never touch the models directly, so REST and realtime share one set of business rules.

```
src/
  config/        env.js, db.js
  models/        user.js, quiz.js, room.js, answer.js, session.js
  routes/        auth.js, users.js, quizzes.js, rooms.js
  controllers/
  services/      authService, quizService, roomService, inviteService, answerService
  game/          gameEngine.js, scoring.js
  sockets/       index.js, auth.js, roomHandlers.js, gameHandlers.js
  middleware/    auth.js, validate.js, error.js, rateLimit.js
  utils/         roomCode.js, inviteToken.js, ApiError.js
  app.js         express setup
  server.js      http server, socket.io, db connect
```

## 3. Data models

### User

```js
const userSchema = new Schema({
  username:     { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 24 },
  email:        { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true, select: false },
  avatarUrl:    String,
  stats: {
    gamesPlayed: { type: Number, default: 0 },
    gamesWon:    { type: Number, default: 0 },
    totalScore:  { type: Number, default: 0 },
  },
}, { timestamps: true });
```

Refresh tokens live in a small `sessions` collection: hashed token, `userId`, and a TTL index on `expiresAt`. It supports logout and token rotation.

### Quiz

Questions are embedded. They are bounded (cap at 50), always read together with the quiz, and never queried alone.

```js
const questionSchema = new Schema({
  text:         { type: String, required: true, maxlength: 300 },
  options:      { type: [String], validate: v => v.length >= 2 && v.length <= 4 },
  correctIndex: { type: Number, required: true },
  timeLimitSec: { type: Number, default: 20, min: 5, max: 120 },
  points:       { type: Number, default: 1000 },
});

const quizSchema = new Schema({
  owner:       { type: ObjectId, ref: 'User', required: true, index: true },
  title:       { type: String, required: true, maxlength: 100 },
  description: { type: String, maxlength: 500 },
  category:    String,
  tags:        [String],
  visibility:  { type: String, enum: ['public', 'private'], default: 'private' },
  questions:   { type: [questionSchema], validate: v => v.length >= 1 && v.length <= 50 },
  timesPlayed: { type: Number, default: 0 },
}, { timestamps: true });

quizSchema.index({ visibility: 1, category: 1, createdAt: -1 });
quizSchema.index({ title: 'text', tags: 'text' });
```

Also validate `correctIndex < options.length` in a pre-validate hook.

### Room

```js
const roomSchema = new Schema({
  code:   { type: String, required: true, unique: true, uppercase: true },   // 6 chars, no 0/O/1/I
  host:   { type: ObjectId, ref: 'User', required: true },
  quiz:   { type: ObjectId, ref: 'Quiz', required: true },
  status: { type: String, enum: ['lobby', 'active', 'finished', 'cancelled'], default: 'lobby', index: true },

  invite: {
    token:     { type: String, select: false },    // 24 random bytes, base64url
    expiresAt: Date,
    createdAt: Date,
  },

  settings: {
    maxPlayers:   { type: Number, default: 20, max: 100 },
    interludeSec: { type: Number, default: 5 },
    inviteTtlMin: { type: Number, default: 30, min: 5, max: 1440 },
  },

  players: [{
    _id: false,
    user:      { type: ObjectId, ref: 'User' },
    username:  String,                              // denormalized for fast leaderboards
    score:     { type: Number, default: 0 },
    connected: { type: Boolean, default: true },
    joinedAt:  { type: Date, default: Date.now },
  }],

  questions: { type: [questionSchema], select: false },   // snapshot taken at game start

  currentQuestion: {
    index:     { type: Number, default: -1 },
    startedAt: Date,
    endsAt:    Date,
    closed:    { type: Boolean, default: false },
  },

  startedAt:  Date,
  finishedAt: Date,
  expiresAt:  { type: Date, index: { expireAfterSeconds: 0 } },   // TTL cleanup
}, { timestamps: true });
```

Snapshot the questions at game start. If the owner edits the quiz mid-game, the live game must not change under the players. The snapshot also gives answers a stable reference for later review.

### Answer

```js
const answerSchema = new Schema({
  room:           { type: ObjectId, ref: 'Room', required: true },
  user:           { type: ObjectId, ref: 'User', required: true },
  questionId:     { type: ObjectId, required: true },
  questionIndex:  { type: Number, required: true },
  selectedIndex:  { type: Number, required: true },
  isCorrect:      Boolean,
  responseTimeMs: Number,                           // computed on the server
  pointsAwarded:  { type: Number, default: 0 },
}, { timestamps: true });

answerSchema.index({ room: 1, user: 1, questionId: 1 }, { unique: true });   // one answer per player per question
answerSchema.index({ room: 1, questionIndex: 1 });
```

The unique index is the double-submit protection. It holds even when two sockets race, so do not rely on an in-memory check.

## 4. Room code and invite link

Creating a room returns two ways in: a short **code** to read out, and a **link** to send. The link contains the code and expires.

### Create response

`POST /rooms` with `{ quizId, inviteTtlMin? }` returns:

```json
{
  "room":   { "code": "K7M2QX", "status": "lobby" },
  "invite": {
    "link": "https://app.example.com/join/K7M2QX?t=Xk3f...9fA",
    "expiresAt": "2026-12-20T14:30:00Z"
  }
}
```

The link is a route in the frontend, not an API URL. The code is in the path and a random token is in the query string. The host screen shows the code in large type next to the link, with a copy button for each and a countdown to expiry.

### Flow

1. **Create.** The server generates a unique 6-character code from a safe alphabet (retry on collision) and a random invite token, sets `invite.expiresAt = now + inviteTtlMin`, and returns code, link and expiry.
2. **Share.** The host copies the code or the link.
3. **Open.** A guest opens the link or types the code. The app calls `GET /rooms/:code`, adding `?t=<token>` when there is one. The preview returns quiz title, host name, player count and an invite status: `valid`, `expired`, `invalid` or `none`.
4. **Join.** The guest emits `room:join { code, token? }`. The server checks that the room is in the lobby and not full, and that a supplied token matches and has not expired.
5. **Renew.** If a link expires or leaks, the host calls `POST /rooms/:code/invite`. A new token and expiry replace the old ones, so the old link dies at once. The room code stays the same.

### Join errors

| Code | Meaning |
|---|---|
| `ROOM_NOT_FOUND` | No room with that code |
| `ROOM_NOT_JOINABLE` | Room is not in the lobby (started, finished or cancelled) |
| `ROOM_FULL` | `maxPlayers` reached |
| `INVITE_EXPIRED` | Token is correct but past `invite.expiresAt` |
| `INVITE_INVALID` | Token does not match |

### Rules

- **Link lifetime:** `inviteTtlMin`, default 30, range 5 to 1440.
- **Token:** 24 random bytes (`crypto.randomBytes`), stored with `select: false`, compared with `crypto.timingSafeEqual`. Only the host can read it.
- **The link stops working** on expiry, on renew, or when the game starts.
- **Room lifetime:** extend the room's own `expiresAt` when creating or renewing an invite, so the room never expires before its link does.
- **Abuse limits:** rate-limit joins and token guesses per IP. A 6-character code is short enough to be brute-forced without a limit.

## 5. REST API

All routes are under `/api/v1`. Errors use one shape: `{ error: { code, message, details? } }`. List endpoints use cursor or page pagination.

| Area | Endpoint | Notes |
|---|---|---|
| Auth | `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout` | Rate-limit login and register hard |
| Users | `GET /users/me`, `PATCH /users/me`, `GET /users/:id` | Public profile hides the email |
| | `GET /users/me/games` | Game history, built from rooms and answers |
| Quizzes | `POST /quizzes` | Any authenticated user |
| | `GET /quizzes` | Public quizzes, with search, category and pagination |
| | `GET /quizzes/mine` | Includes private quizzes |
| | `GET /quizzes/:id` | Strips `correctIndex` unless the caller is the owner |
| | `PATCH /quizzes/:id`, `DELETE /quizzes/:id` | Owner only |
| Rooms | `POST /rooms` | Body: `quizId`, `inviteTtlMin`. Quiz must be public or owned. Returns code, link, expiry |
| | `GET /rooms/:code` | Lobby preview. With `?t=` it also reports the invite status |
| | `GET /rooms/:code/invite` | Host only. Current link and expiry |
| | `POST /rooms/:code/invite` | Host only, lobby only. New token and expiry, old link stops working |
| | `DELETE /rooms/:code` | Host cancels |
| | `GET /rooms/:code/results` | Final leaderboard, after the game is finished |
| Answers | `GET /rooms/:code/answers/me` | Personal review after the game |
| | `GET /rooms/:code/answers` | Host only, after the game is finished |

Answer submission is socket-only. A parallel REST path would create two code paths for the most sensitive operation in the app.

## 6. Realtime design (Socket.io)

**Auth.** The client sends the JWT in `socket.handshake.auth.token`. A middleware verifies it and sets `socket.data.user`. Reject the connection otherwise.

**Rooms.** Each socket joins the Socket.io room named by the room code.

**Client to server** (all use acknowledgements for success or error):

| Event | Payload | Rule |
|---|---|---|
| `room:join` | `{ code, token? }` | Atomic add: status is `lobby`, player count is under `maxPlayers`, and any supplied invite is valid. A player already in the room is restored |
| `room:leave` | | |
| `game:start` | | Host only. Snapshots the questions, sets status to `active` |
| `answer:submit` | `{ questionId, selectedIndex }` | See section 7 |

**Server to client:**

- `room:state`: full sync on join or reconnect
- `room:updated`: player list changes
- `game:started`
- `question:start`: text, options, `endsAt`, index, total, and no `correctIndex`
- `answer:count`: how many players have answered
- `question:end`: `correctIndex`, per-player points, leaderboard
- `game:finished`: final leaderboard
- `room:closed`

### Game loop

One `GameEngine` instance per active room.

```
startQuestion(i)
  persist currentQuestion { index, startedAt, endsAt, closed: false }
  emit question:start          (endsAt is a server timestamp; clients render the countdown)
  setTimeout(endQuestion, until endsAt)

endQuestion(i)                 (idempotent)
  findOneAndUpdate({ _id, 'currentQuestion.index': i, 'currentQuestion.closed': false },
                   { $set: { 'currentQuestion.closed': true } })
  if nothing matched, return   (someone else already closed it)
  emit question:end with the correct answer and leaderboard
  wait interludeSec, then startQuestion(i + 1) or finishGame()

Early close: if every connected player has answered, call endQuestion immediately.
```

At `game:finished`, update each user's `stats` and `quiz.timesPlayed` with `$inc`. This is not critical, so make it retry-safe or idempotent.

### Disconnects

- **Player drops:** set `connected: false` and keep the score. On reconnect, `room:join` restores them and sends `room:state`.
- **Host drops:** start a 30-second grace timer. If the host does not return, transfer host to the longest-connected player, or cancel the room if it is still in the lobby.

## 7. Game integrity and scoring

The server is the only authority. `answer:submit` handling:

1. Check the room is `active`, the question is not `closed`, and `questionId` matches `currentQuestion`.
2. Check `now <= endsAt + ~300ms` (a small grace for network latency).
3. Compute `responseTimeMs = now - startedAt` on the server. Never accept a client timestamp.
4. Insert the Answer. A duplicate key error means "already answered".
5. Update the score atomically:

```js
Room.updateOne(
  { _id, 'players.user': uid },
  { $inc: { 'players.$.score': pts } }
);
```

**Scoring** (`game/scoring.js`):

```js
points = isCorrect
  ? Math.round(base * (1 - 0.5 * responseTimeMs / (timeLimitSec * 1000)))
  : 0;
```

Clamp to `[base / 2, base]`. The leaderboard reads from `room.players[].score` (fast). Answers are the audit trail and the source for reviews and stats.

## 8. Scaling and its limits

Game timers live in process memory. For a first version, run a single Node instance and accept that. Two things keep that from hurting:

- Deadlines are persisted (`endsAt`), so on boot you scan `active` rooms and re-arm their timers. A restart does not kill games.
- The engine sits behind a small interface, so moving ownership of rooms to specific nodes later is a contained change.

When you need more than one instance, add `@socket.io/redis-adapter` and sticky sessions at the load balancer. Do not build that on day one.

Avoid multi-document transactions. They require a replica set and you do not need them here. Atomic single-document updates plus the unique index on answers cover every race above.

## 9. Security checklist

- Never send `correctIndex` before `question:end`, in REST responses or socket payloads. Use explicit projections, not "delete the field before sending".
- Zod-validate every REST body and socket payload, with `.strict()` to reject unknown keys.
- Check ownership in the service layer (quiz edit and delete, host-only events, invite endpoints), not only in routes.
- Rate-limit auth routes, join attempts and invite token guesses. Throttle socket events per connection, especially `room:join` and `answer:submit`.
- Generate room codes from a safe alphabet with a retry on collision.
- Keep `invite.token` out of every response except the host's.
- Set CORS origins for both Express and Socket.io explicitly.

## 10. Build order

1. **Foundation:** config, DB connection, error handling, auth (register, login, refresh), User model.
2. **Quizzes:** model, CRUD, public listing, `correctIndex` stripping.
3. **Rooms (REST):** create, get, cancel, code generation, invite create and renew.
4. **Sockets:** auth middleware, `room:join` with invite checks, `room:leave`, lobby presence.
5. **Game engine:** start, question loop, answers, scoring, finish, results endpoints.
6. **Resilience:** reconnect, host transfer, boot-time timer recovery, TTL cleanup.
7. **Polish:** stats updates, game history, tests (service unit tests, plus a socket integration test with two clients playing a full game, including an expired-link join).

## 11. Open decision

Because the link contains the room code, expiring the link does not stop anyone who has seen it from typing the code and joining. In this plan the code keeps working while the room is in the lobby.

If you want expiry to actually close the door, add `settings.joinMode`:

- `open`: code or link works while the room is in the lobby (current behaviour).
- `link_only`: joining requires a valid, unexpired token. A bare code is rejected with `INVITE_INVALID`.

It is about ten lines in the join check in `roomService`.
