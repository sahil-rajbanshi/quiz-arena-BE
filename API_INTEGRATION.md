# Quiz Arena — Complete API Integration Guide

Everything a frontend or client needs to integrate with Quiz Arena in one file:
REST endpoints, Socket.io events, payload shapes, error codes and a full flow
example.

- REST base URL (local): `http://localhost:3000`
- REST prefix: `/api/v1`
- Socket.io URL: same origin/port as the REST API (`http://localhost:3000`)
- Health check: `GET /health`
- Machine-readable REST spec: [`docs/openapi.yaml`](docs/openapi.yaml)

---

## 1. Setup

### 1.1 Example `.env`

Copy `.env.example` to `.env` and fill in your values:

```env
# Runtime
NODE_ENV=development
PORT=3000
LOG_LEVEL=info

# Database (MongoDB Atlas or a local replica set)
MONGO_URI=mongodb://localhost:27017/quiz_arena

# Auth secrets. Use at least 32 random characters. Generate with:
#   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
JWT_SECRET=replace-me-with-a-long-random-secret
JWT_REFRESH_SECRET=replace-me-with-another-long-random-secret
ACCESS_TOKEN_TTL_MIN=15
REFRESH_TOKEN_TTL_DAYS=30
BCRYPT_ROUNDS=10

# Public URLs
APP_BASE_URL=http://localhost:5173
CORS_ORIGINS=http://localhost:5173,http://localhost:3000

# Invites
INVITE_TTL_MIN_DEFAULT=30
INVITE_TTL_MIN_MAX=1440

# Gameplay
HOST_GRACE_SEC=30
# Lobbies with no connected players for this long are cancelled by the sweeper.
STALE_LOBBY_SEC=600

# Rate limits (per window). Auth window is 15 minutes, rooms 1 minute.
AUTH_RATE_MAX=10
ROOM_CREATE_RATE_MAX=20
ROOM_PREVIEW_RATE_MAX=120
API_RATE_MAX=600
```

Notes:

- `JWT_SECRET` and `JWT_REFRESH_SECRET` must each be at least 32 characters.
  In `NODE_ENV=production`, the example placeholders are rejected at startup.
- Set `CORS_ORIGINS` to your frontend origin(s), comma-separated. It applies to
  both REST and Socket.io.
- Set `APP_BASE_URL` to your frontend URL; invite links are built as
  `${APP_BASE_URL}/join/<ROOM_CODE>?t=<INVITE_TOKEN>`.

### 1.2 REST conventions

Send JSON bodies with `Content-Type: application/json`. Authenticated endpoints
take:

```
Authorization: Bearer <accessToken>
```

Every response body is JSON except `204 No Content` responses. Error responses
always look like:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request",
    "details": [{ "path": "email", "message": "Must be a valid email" }]
  }
}
```

`details` is only present for validation errors. Request schemas are strict:
unknown fields are rejected with `400 VALIDATION_ERROR`.

### 1.3 Token lifecycle

- `accessToken`: JWT, default lifetime 15 minutes (`expiresIn` is in seconds).
  Use it for REST `Authorization` and Socket.io `handshake.auth.token`.
- `refreshToken`: opaque single-use token, default lifetime 30 days
  (`refreshTokenExpiresAt`). Rotate it via `POST /api/v1/auth/refresh`.
- Presenting an already-used refresh token revokes every live session for that
  user and returns `401 REFRESH_REUSED`.
- `POST /api/v1/auth/logout` deletes the session for that refresh token.

---

## 2. Health

### `GET /health`

No auth. Returns `200` when the process and database are healthy, `503` when the
database is not connected or does not answer a ping.

```json
{
  "status": "ok",
  "db": "connected",
  "uptime": 42,
  "connections": 3,
  "activeGames": 1,
  "eventLoopLagMs": { "currentMs": 0, "maxMs": 1 },
  "memoryMb": { "rss": 104.6, "heapUsed": 26.9 },
  "dbPingMs": 3
}
```

---

## 3. Auth endpoints

Rate limited per IP: `AUTH_RATE_MAX` (default 10) requests per 15 minutes on
`register`, `login` and `refresh`. Exceeding it returns `429` with a
`Retry-After` header.

### `POST /api/v1/auth/register`

Body:

```json
{
  "username": "alice_01",
  "email": "alice@example.com",
  "password": "Password123!"
}
```

Rules: `username` 3–24 chars matching `^[A-Za-z0-9_]+$`; valid email up to 254
chars (case-insensitive uniqueness); `password` 8–128 chars.

Response `201`:

```json
{
  "user": {
    "id": "665f0c2a1b2c3d4e5f6a7b8c",
    "username": "alice_01",
    "avatarUrl": null,
    "stats": { "gamesPlayed": 0, "gamesWon": 0, "totalScore": 0 },
    "createdAt": "2026-12-20T10:00:00.000Z",
    "email": "alice@example.com"
  },
  "accessToken": "eyJhbGciOi...",
  "refreshToken": "3q2-7w...",
  "expiresIn": 900,
  "refreshTokenExpiresAt": "2027-01-19T10:00:00.000Z"
}
```

Errors: `400 VALIDATION_ERROR`, `409 EMAIL_TAKEN`, `409 USERNAME_TAKEN`,
`429 AUTH_RATE_LIMITED`.

### `POST /api/v1/auth/login`

Body: `{ "email": "alice@example.com", "password": "Password123!" }`

Response `200`: same shape as register.

Errors: `400 VALIDATION_ERROR`, `401 INVALID_CREDENTIALS` (identical body for
unknown email and wrong password), `429 AUTH_RATE_LIMITED`.

### `POST /api/v1/auth/refresh`

Body: `{ "refreshToken": "<current refresh token>" }`

Response `200`:

```json
{
  "accessToken": "eyJhbGciOi...",
  "refreshToken": "new-opaque-token...",
  "expiresIn": 900,
  "refreshTokenExpiresAt": "2027-01-19T10:00:00.000Z"
}
```

The old refresh token is immediately invalid. Errors: `400 VALIDATION_ERROR`,
`401 REFRESH_INVALID`, `401 REFRESH_EXPIRED`, `401 REFRESH_REUSED`,
`429 AUTH_RATE_LIMITED`.

### `POST /api/v1/auth/logout`

Body: `{ "refreshToken": "<refresh token>" }`

Always returns `204`, even if the token is unknown. Errors: `400 VALIDATION_ERROR`.

---

## 4. User endpoints

### `GET /api/v1/users/me` (auth)

Response `200`: `{ "user": { ...PrivateUser } }` (includes `email`).

### `PATCH /api/v1/users/me` (auth)

Body (at least one field, strict):

```json
{ "username": "new_name", "avatarUrl": "https://example.com/avatar.png" }
```

`avatarUrl` must be a valid URL up to 500 chars, or `null` to clear it.
Response `200`: `{ "user": { ...PrivateUser } }`.

Errors: `400 VALIDATION_ERROR`, `401`, `409 USERNAME_TAKEN`.

### `GET /api/v1/users/:id` (public, no auth)

`id` must be a 24-hex Mongo ObjectId. Response `200`:

```json
{
  "user": {
    "id": "665f0c2a1b2c3d4e5f6a7b8c",
    "username": "alice_01",
    "avatarUrl": null,
    "stats": { "gamesPlayed": 2, "gamesWon": 1, "totalScore": 1840 },
    "createdAt": "2026-12-20T10:00:00.000Z"
  }
}
```

Never includes `email`. Errors: `400 INVALID_ID` / `VALIDATION_ERROR`,
`404 USER_NOT_FOUND`.

### `GET /api/v1/users/me/games` (auth)

Query: `page` (default 1), `limit` (default 20, max 50). Finished games the
caller played in, newest first.

Response `200`:

```json
{
  "items": [
    {
      "code": "K7M2QX",
      "quizTitle": "Space Trivia",
      "score": 1840,
      "rank": 1,
      "totalPlayers": 3,
      "finishedAt": "2026-12-20T10:15:00.000Z",
      "playedAt": "2026-12-20T10:15:00.000Z"
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1,
  "hasMore": false
}
```

---

## 5. Quiz endpoints

Question input shape:

```json
{
  "text": "Which planet is largest?",
  "options": ["Mars", "Jupiter", "Venus"],
  "correctIndex": 1,
  "timeLimitSec": 20,
  "points": 1000
}
```

Rules: `text` 1–300 chars; `options` 2–4 non-empty strings up to 200 chars each;
`correctIndex` must be `< options.length`; `timeLimitSec` 5–120 (default 20);
`points` 1–100000 (default 1000); 1–50 questions per quiz.

**Important:** `correctIndex` is only returned to the quiz owner. Guests and
other users never receive it in any REST response or socket event before
`question:end`.

### `POST /api/v1/quizzes` (auth)

Body:

```json
{
  "title": "Space Trivia",
  "description": "A short quiz about space",
  "category": "science",
  "tags": ["space", "trivia"],
  "visibility": "public",
  "questions": [
    {
      "text": "Which planet is largest?",
      "options": ["Mars", "Jupiter", "Venus"],
      "correctIndex": 1,
      "timeLimitSec": 20,
      "points": 1000
    }
  ]page": 1,
  "limit": 20,
  "total": 1,
  "hasMore": false
}
```

`visibility` is `public` or `private` (default `private`). `description` up to
500 chars, `category` up to 50 chars, `tags` up to 10 strings up to 30 chars.
The owner always comes from the token; `owner` and `timesPlayed` in the body are
rejected.

Response `201`:

```json
{
  "quiz": {
    "id": "6660a1b2c3d4e5f6a7b8c9d0",
    "owner": "665f0c2a1b2c3d4e5f6a7b8c",
    "ownerUsername": "alice_01",
    "title": "Space Trivia",
    "description": "A short quiz about space",
    "category": "science",
    "tags": ["space", "trivia"],
    "visibility": "public",
    "timesPlayed": 0,
    "questionCount": 1,
    "createdAt": "2026-12-20T10:05:00.000Z",
    "updatedAt": "2026-12-20T10:05:00.000Z",
    "questions": [
      {
        "id": "6660a1b2c3d4e5f6a7b8c9d1",
        "text": "Which planet is largest?",
        "options": ["Mars", "Jupiter", "Venus"],
        "timeLimitSec": 20,
        "points": 1000,
        "correctIndex": 1
      }
    ]
  }
}
```

Errors: `400 VALIDATION_ERROR`, `401`.

### `GET /api/v1/quizzes` (public, no auth)

Public quizzes only, newest first. Query: `page`, `limit` (max 50), `search`
(text search over title and tags), `category`.

Response `200`: paginated list of `QuizSummary` (no `questions`):

```json
{
  "items": [
    {
      "id": "6660a1b2c3d4e5f6a7b8c9d0",
      "owner": "665f0c2a1b2c3d4e5f6a7b8c",
      "ownerUsername": "alice_01",
      "title": "Space Trivia",
      "description": "A short quiz about space",
      "category": "science",
      "tags": ["space", "trivia"],
      "visibility": "public",
      "timesPlayed": 0,
      "questionCount": 1,
      "createdAt": "2026-12-20T10:05:00.000Z",
      "updatedAt": "2026-12-20T10:05:00.000Z"
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1,
  "hasMore": false
}
```

Errors: `400 VALIDATION_ERROR` (for example an unknown query key).

### `GET /api/v1/quizzes/mine` (auth)

Same query and pagination as the public list, but returns all of the caller's
quizzes including private ones and `correctIndex` on each question.

### `GET /api/v1/quizzes/:id` (optional auth)

Public quizzes are readable by anyone. Private quizzes return `404` to anyone
except the owner. If a valid `Authorization` header is sent by the owner, each
question includes `correctIndex`; otherwise the field is absent.

Response `200`: `{ "quiz": { ... } }`.

Errors: `400 INVALID_ID`, `404 QUIZ_NOT_FOUND`.

### `PATCH /api/v1/quizzes/:id` (auth, owner only)

Body: any subset of `title`, `description` (string or `null`), `category`
(string or `null`), `tags`, `visibility`, `questions` (replaces the full list).
At least one field is required.

Response `200`: `{ "quiz": { ...OwnerQuiz } }`.

Editing a quiz does not change rooms that already started: `game:start`
snapshots the questions into the room.

Errors: `400`, `401`, `403 QUIZ_FORBIDDEN` (public quiz owned by someone else),
`404 QUIZ_NOT_FOUND` (missing or another user's private quiz).

### `DELETE /api/v1/quizzes/:id` (auth, owner only)

Response `204`. Blocked with `409 QUIZ_IN_USE` while any `lobby` or `active`
room references the quiz. Finished/cancelled rooms do not block deletion.

Errors: `400`, `401`, `403 QUIZ_FORBIDDEN`, `404 QUIZ_NOT_FOUND`,
`409 QUIZ_IN_USE`.

---

## 6. Room and invite endpoints

### `POST /api/v1/rooms` (auth)

Rate limited per user: `ROOM_CREATE_RATE_MAX` (default 20) per minute.

Body:

```json
{
  "quizId": "6660a1b2c3d4e5f6a7b8c9d0",
  "inviteTtlMin": 30,
  "maxPlayers": 20,
  "interludeSec": 5
}
```

Only `quizId` is required. The quiz must be public or owned by the caller.
`inviteTtlMin` 5–1440 (default 30, also capped by `INVITE_TTL_MIN_MAX`);
`maxPlayers` 1–100 (default 20); `interludeSec` 0–60 (default 5).

Response `201`:

```json
{
  "room": {
    "code": "K7M2QX",
    "status": "lobby",
    "quizId": "6660a1b2c3d4e5f6a7b8c9d0",
    "quizTitle": "Space Trivia",
    "hostId": "665f0c2a1b2c3d4e5f6a7b8c",
    "settings": { "maxPlayers": 20, "interludeSec": 5, "inviteTtlMin": 30 }
  },
  "invite": {
    "link": "http://localhost:5173/join/K7M2QX?t=abc123...",
    "expiresAt": "2026-12-20T10:35:00.000Z",
    "ttlMin": 30
  }
}
```

`invite.link` is the only time the raw invite token is returned at creation.
Share it with players; the token is never exposed in previews, broadcasts or to
non-hosts.

Errors: `400`, `401`, `403 QUIZ_FORBIDDEN` (private quiz owned by another user),
`404 QUIZ_NOT_FOUND`, `429 ROOM_RATE_LIMITED`.

### `GET /api/v1/rooms/:code` (public lobby preview)

Rate limited per IP: `ROOM_PREVIEW_RATE_MAX` (default 120) per minute.
`code` is six alphanumeric characters, case-insensitive.

Optional query `t`: the invite token from the link. It is only used to compute
`inviteStatus`; it is never echoed back.

Response `200`:

```json
{
  "room": {
    "code": "K7M2QX",
    "status": "lobby",
    "quiz": { "id": "6660a1b2c3d4e5f6a7b8c9d0", "title": "Space Trivia", "category": "science" },
    "host": { "id": "665f0c2a1b2c3d4e5f6a7b8c", "username": "alice_01" },
    "players": { "count": 2, "max": 20 },
    "joinable": true,
    "inviteStatus": "valid",
    "createdAt": "2026-12-20T10:05:00.000Z"
  }
}
```

`status`: `lobby | active | finished | cancelled`.
`inviteStatus`: `none` (no `t` supplied) | `valid` | `expired` | `invalid`.
Never returns the invite token, the questions or `correctIndex`.

Errors: `400 VALIDATION_ERROR`, `404 ROOM_NOT_FOUND`,
`429 ROOM_LOOKUP_RATE_LIMITED`.

### `GET /api/v1/rooms/:code/invite` (auth, host only)

Response `200`:

```json
{
  "invite": {
    "link": "http://localhost:5173/join/K7M2QX?t=abc123...",
    "expiresAt": "2026-12-20T10:35:00.000Z",
    "expired": false,
    "joinable": true,
    "status": "lobby"
  }
}
```

Errors: `401`, `403 NOT_HOST`, `404 ROOM_NOT_FOUND`, `404 INVITE_NOT_FOUND`.

### `POST /api/v1/rooms/:code/invite` (auth, host only, lobby only)

Generates a new token and expiry. The old token stops validating immediately;
the room code stays the same.

Response `200`:

```json
{
  "invite": {
    "link": "http://localhost:5173/join/K7M2QX?t=newtoken...",
    "expiresAt": "2026-12-20T10:35:00.000Z",
    "ttlMin": 30
  }
}
```

Errors: `401`, `403 NOT_HOST`, `404 ROOM_NOT_FOUND`,
`409 ROOM_NOT_JOINABLE` (not in lobby).

### `DELETE /api/v1/rooms/:code` (auth, host only)

Cancels a room in `lobby` or `active`. Sets status to `cancelled`, stops the
game engine, deletes stored answers and broadcasts `room:closed` with
`reason: "cancelled"` to sockets in the room.

Response `204`.

Errors: `401`, `403 NOT_HOST`, `404 ROOM_NOT_FOUND`,
`409 ROOM_NOT_CANCELLABLE` (finished or already cancelled).

---

## 7. Results and review endpoints

All three require status `finished`; before that they return
`409 GAME_NOT_FINISHED`.

### `GET /api/v1/rooms/:code/results` (auth, host or player)

Response `200`:

```json
{
  "results": {
    "code": "K7M2QX",
    "quizTitle": "Space Trivia",
    "status": "finished",
    "finishedAt": "2026-12-20T10:15:00.000Z",
    "totalQuestions": 3,
    "leaderboard": [
      { "rank": 1, "userId": "665f...", "username": "bob", "score": 1840, "connected": true },
      { "rank": 2, "userId": "665e...", "username": "carol", "score": 1200, "connected": false }
    ]
  }
}
```

Leaderboard sorting: score descending, then earlier `joinedAt` first. Errors:
`401`, `403 NOT_A_PARTICIPANT`, `404 ROOM_NOT_FOUND`, `409 GAME_NOT_FINISHED`.

### `GET /api/v1/rooms/:code/answers/me` (auth, player only)

Response `200`:

```json
{
  "review": {
    "code": "K7M2QX",
    "quizTitle": "Space Trivia",
    "finishedAt": "2026-12-20T10:15:00.000Z",
    "score": 1840,
    "rank": 1,
    "questions": [
      {
        "questionId": "6660a1b2c3d4e5f6a7b8c9d1",
        "index": 0,
        "text": "Which planet is largest?",
        "options": ["Mars", "Jupiter", "Venus"],
        "correctIndex": 1,
        "selectedIndex": 1,
        "isCorrect": true,
        "pointsAwarded": 968,
        "responseTimeMs": 640
      }
    ]
  }
}
```

Unanswered questions have `selectedIndex: null`, `isCorrect: false`,
`pointsAwarded: 0`, `responseTimeMs: null`. The host is not a player and gets
`403 NOT_A_PARTICIPANT` here.

### `GET /api/v1/rooms/:code/answers` (auth, host only)

Response `200`:

```json
{
  "answers": {
    "code": "K7M2QX",
    "quizTitle": "Space Trivia",
    "finishedAt": "2026-12-20T10:15:00.000Z",
    "questions": [
      {
        "questionId": "6660a1b2c3d4e5f6a7b8c9d1",
        "index": 0,
        "text": "Which planet is largest?",
        "options": ["Mars", "Jupiter", "Venus"],
        "correctIndex": 1,
        "answers": [
          {
            "userId": "665e...",
            "username": "bob",
            "selectedIndex": 1,
            "isCorrect": true,
            "pointsAwarded": 968,
            "responseTimeMs": 640
          }
        ]
      }
    ]
  }
}
```

Errors: `401`, `403 NOT_HOST`, `404 ROOM_NOT_FOUND`, `409 GAME_NOT_FINISHED`.

---

## 8. Socket.io integration

### 8.1 Connect

Send the access token in `handshake.auth.token`:

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000', {
  auth: { token: accessToken },
  transports: ['websocket'],
});

socket.on('connect_error', (err) => {
  // err.message: 'Authentication required' | 'Access token has expired' | 'Invalid access token'
  // err.data?.code: 'AUTH_MISSING' | 'AUTH_EXPIRED' | 'AUTH_INVALID'
});
```

Invalid or missing tokens are refused at the handshake. Tokens expire after
`ACCESS_TOKEN_TTL_MIN` (15 minutes by default): refresh over REST and reconnect
with the new token.

### 8.2 Acknowledgements

Every client-to-server event takes a payload object and an ack callback. The
server always replies through the callback, even on errors, and the connection
stays open.

```js
socket.emit('room:join', { code: 'K7M2QX', token }, (res) => {
  if (res.ok) {
    console.log(res.data);
  } else {
    console.error(res.error.code, res.error.message, res.error.details);
  }
});
```

Success: `{ ok: true, data: { ... } }`
Failure: `{ ok: false, error: { code, message, details? } }`

Payloads are strict: unknown keys (for example `responseTimeMs` or
`clientTime` on `answer:submit`) are rejected with `VALIDATION_ERROR`.

### 8.3 Client → server events

| Event           | Payload                         | Who                    | Throttle |
| --------------- | ------------------------------- | ---------------------- | -------- |
| `room:join`     | `{ code, token? }`              | Any authenticated user | 5 / 10 s |
| `room:leave`    | `{}`                            | In-room socket         | 5 / 10 s |
| `game:start`    | `{}`                            | Host, lobby only       | 3 / 10 s |
| `answer:submit` | `{ questionId, selectedIndex }` | Player, active game    | 10 / 5 s |

#### `room:join`

Payload: `{ "code": "K7M2QX", "token": "<optional invite token>" }`

- `token` is the `t` query value from the invite link. It is optional in open
  mode while the room is in the lobby; if supplied it must be valid and
  unexpired.
- The host joins as an observer: the host is never added to `players` and never
  appears on the leaderboard, but receives all room events.
- An existing player re-joining is restored (`restored: true`) without taking a
  new slot; this is how reconnects work during a game.
- New players can join only in `lobby`, below `maxPlayers`, with a valid invite
  when a token is supplied.

Success ack data: `{ "code": "K7M2QX", "restored": false, "asHost": false, "observer": false }`

After success the socket joins the room channel and receives `room:state`; other
sockets in the room receive `room:updated`.

Errors: `ROOM_NOT_FOUND`, `ROOM_NOT_JOINABLE`, `ROOM_FULL`, `INVITE_EXPIRED`,
`INVITE_INVALID`, `VALIDATION_ERROR`, `RATE_LIMITED`.

#### `room:leave`

Payload: `{}`

- In the lobby, removes the player.
- In an active/finished game, marks the player disconnected and keeps their
  score.
- If the host leaves, host transfers immediately to the longest-connected
  remaining player, or the room is cancelled if it is still a lobby with nobody
  connected.

Success ack data: `{ "left": true }` or `{ "left": true, "closed": true }` when
the host leaving cancelled the room.

Errors: `VALIDATION_ERROR`, `RATE_LIMITED`.

#### `game:start`

Payload: `{}` — host only, lobby only, at least one player.

Snapshots the quiz questions into the room, sets status `active`, increments
the quiz's `timesPlayed`, emits `game:started` and starts the question loop.
Editing the quiz afterwards does not affect the running game.

Success ack data:

```json
{ "code": "K7M2QX", "totalQuestions": 3, "startedAt": "2026-12-20T10:10:00.000Z" }
```

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_NOT_STARTABLE`, `NOT_ENOUGH_PLAYERS`,
`QUIZ_UNAVAILABLE`, `RATE_LIMITED`.

#### `answer:submit`

Payload: `{ "questionId": "<question.id from question:start>", "selectedIndex": 0 }`

The server checks, in order: game active, question open, `questionId` matches
the current question, `selectedIndex` in range, caller is a player, and server
time `<= endsAt + 300 ms`. A duplicate answer returns `ALREADY_ANSWERED`; two
sockets racing still store one answer.

The ack never reveals correctness:

```json
{ "ok": true, "data": { "accepted": true } }
```

After acceptance the room receives `answer:count`. When every connected player
has answered, the server closes the question immediately instead of waiting for
the deadline.

Errors: `NOT_IN_ROOM`, `GAME_NOT_ACTIVE`, `QUESTION_CLOSED`, `QUESTION_MISMATCH`,
`INVALID_ANSWER`, `NOT_A_PARTICIPANT`, `ANSWER_TOO_LATE`, `ALREADY_ANSWERED`,
`VALIDATION_ERROR`, `RATE_LIMITED`.

### 8.4 Server → client events

#### `room:state` (to the joining/reconnecting socket only)

Full sync sent right after a successful `room:join` or reconnect.

```json
{
  "code": "K7M2QX",
  "status": "active",
  "quizTitle": "Space Trivia",
  "hostId": "665f0c2a1b2c3d4e5f6a7b8c",
  "settings": { "maxPlayers": 20, "interludeSec": 5 },
  "players": [
    {
      "userId": "665e...",
      "username": "bob",
      "score": 968,
      "connected": true,
      "joinedAt": "2026-12-20T10:06:00.000Z"
    }
  ],
  "leaderboard": [
    { "rank": 1, "userId": "665e...", "username": "bob", "score": 968, "connected": true }
  ],
  "you": {
    "id": "665e...",
    "username": "bob",
    "score": 968,
    "isHost": false,
    "answeredCurrent": true
  },
  "currentQuestion": {
    "id": "6660a1b2c3d4e5f6a7b8c9d1",
    "index": 0,
    "total": 3,
    "text": "Which planet is largest?",
    "options": ["Mars", "Jupiter", "Venus"],
    "timeLimitSec": 20,
    "points": 1000,
    "startedAt": "2026-12-20T10:10:00.000Z",
    "endsAt": "2026-12-20T10:10:20.000Z",
    "closed": false,
    "answered": true
  },
  "startedAt": "2026-12-20T10:10:00.000Z",
  "finishedAt": null,
  "serverNow": "2026-12-20T10:10:05.000Z"
}
```

- `currentQuestion` is `null` unless the room is `active` and a question is open.
- `correctIndex` is never included.
- For the host, `you.username` is `null`, `you.score` is `0` and `you.isHost` is
  `true`.
- On reconnect, render the countdown from `endsAt - serverNow`. If
  `you.answeredCurrent` is `true`, do not submit another answer.

#### `room:updated` (broadcast)

Sent when the player list or host changes (join, leave, disconnect, transfer).

```json
{
  "code": "K7M2QX",
  "status": "lobby",
  "quizTitle": "Space Trivia",
  "hostId": "665f0c2a1b2c3d4e5f6a7b8c",
  "settings": { "maxPlayers": 20, "interludeSec": 5 },
  "players": [
    {
      "userId": "665e...",
      "username": "bob",
      "score": 0,
      "connected": true,
      "joinedAt": "2026-12-20T10:06:00.000Z"
    }
  ],
  "startedAt": null,
  "finishedAt": null,
  "serverNow": "2026-12-20T10:06:05.000Z"
}
```

#### `host:changed` (broadcast)

```json
{ "code": "K7M2QX", "hostId": "665e...", "username": "bob" }
```

#### `game:started` (broadcast)

```json
{
  "code": "K7M2QX",
  "quizTitle": "Space Trivia",
  "totalQuestions": 3,
  "startedAt": "2026-12-20T10:10:00.000Z",
  "serverNow": "2026-12-20T10:10:00.010Z"
}
```

#### `question:start` (broadcast)

```json
{
  "index": 0,
  "total": 3,
  "question": {
    "id": "6660a1b2c3d4e5f6a7b8c9d1",
    "text": "Which planet is largest?",
    "options": ["Mars", "Jupiter", "Venus"],
    "timeLimitSec": 20,
    "points": 1000
  },
  "startedAt": "2026-12-20T10:10:00.000Z",
  "endsAt": "2026-12-20T10:10:20.000Z",
  "serverNow": "2026-12-20T10:10:00.005Z"
}
```

No `correctIndex`. Render the timer using `endsAt - serverNow`.

#### `answer:count` (broadcast)

```json
{ "questionId": "6660a1b2c3d4e5f6a7b8c9d1", "index": 0, "answered": 2, "total": 3 }
```

`total` is the number of currently connected players. It never says who
answered or what they chose.

#### `question:end` (broadcast, once per question)

First place the correct answer is revealed.

```json
{
  "index": 0,
  "total": 3,
  "correctIndex": 1,
  "correctOption": "Jupiter",
  "players": [
    {
      "userId": "665e...",
      "username": "bob",
      "score": 968,
      "answered": true,
      "selectedIndex": 1,
      "isCorrect": true,
      "pointsAwarded": 968,
      "responseTimeMs": 640
    },
    {
      "userId": "665d...",
      "username": "carol",
      "score": 0,
      "answered": false,
      "selectedIndex": null,
      "isCorrect": false,
      "pointsAwarded": 0,
      "responseTimeMs": null
    }
  ],
  "leaderboard": [
    { "rank": 1, "userId": "665e...", "username": "bob", "score": 968, "connected": true },
    { "rank": 2, "userId": "665d...", "username": "carol", "score": 0, "connected": true }
  ],
  "serverNow": "2026-12-20T10:10:20.300Z"
}
```

#### `game:finished` (broadcast)

Sent after the last question's interlude. Also applies user stats and quiz play
counts exactly once.

```json
{
  "code": "K7M2QX",
  "quizTitle": "Space Trivia",
  "finishedAt": "2026-12-20T10:15:00.000Z",
  "totalQuestions": 3,
  "leaderboard": [
    { "rank": 1, "userId": "665e...", "username": "bob", "score": 1840, "connected": true },
    { "rank": 2, "userId": "665d...", "username": "carol", "score": 1200, "connected": false }
  ],
  "winners": [
    { "rank": 1, "userId": "665e...", "username": "bob", "score": 1840, "connected": true }
  ],
  "serverNow": "2026-12-20T10:15:00.002Z"
}
```

Ties for the top score are all included in `winners` and all count as a win. If
everyone scored 0, `winners` is `[]`.

#### `room:closed` (broadcast)

```json
{ "code": "K7M2QX", "reason": "cancelled" }
```

`reason` is one of:

- `cancelled` — host called `DELETE /api/v1/rooms/:code`
- `host_left` — host grace period expired with no connected player left in the lobby
- `expired` — stale-lobby sweeper cancelled an abandoned lobby

Sockets are removed from the room channel but stay connected.

### 8.5 Scoring

For a correct answer:

```
points = round(basePoints * (1 - 0.5 * responseTimeMs / (timeLimitSec * 1000)))
```

clamped to `[basePoints / 2, basePoints]`. Incorrect or missing answers earn 0.
`responseTimeMs` is computed on the server from `startedAt`; client clocks are
ignored.

### 8.6 Disconnect and reconnect behavior

- **Player disconnects:** marked `connected: false`, score kept, `room:updated`
  broadcast. If the player has another tab open in the room, they stay
  connected until the last socket closes.
- **Reconnect:** emit `room:join` with the same code. The ack has
  `restored: true` and `room:state` includes the open question and whether the
  player already answered.
- **Host disconnects:** a grace timer starts (`HOST_GRACE_SEC`, default 30 s).
  If the host rejoins in time, the timer is cancelled. Otherwise host transfers
  to the longest-connected remaining player (`host:changed`), or the lobby is
  cancelled (`room:closed`, `reason: "host_left"`) if nobody is left.
- **Server restart:** active rooms resume from persisted `endsAt`; reconnect
  with `room:join` to resync.

---

## 9. End-to-end integration example

```js
import { io } from 'socket.io-client';

const BASE = 'http://localhost:3000';

async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${data.error.code}: ${data.error.message}`);
  return data;
}

function connect(token) {
  return io(BASE, { auth: { token }, transports: ['websocket'] });
}

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

// 1. Host account, quiz and room
const host = await api('POST', '/api/v1/auth/register', {
  body: { username: 'host_user', email: 'host@example.com', password: 'Password123!' },
});
const { quiz } = await api('POST', '/api/v1/quizzes', {
  token: host.accessToken,
  body: {
    title: 'Demo Quiz',
    visibility: 'public',
    questions: [
      {
        text: '2 + 2 = ?',
        options: ['3', '4', '5'],
        correctIndex: 1,
        timeLimitSec: 10,
        points: 1000,
      },
    ],
  },
});
const { room, invite } = await api('POST', '/api/v1/rooms', {
  token: host.accessToken,
  body: { quizId: quiz.id, maxPlayers: 5, interludeSec: 0 },
});
const inviteToken = new URL(invite.link).searchParams.get('t');

// 2. Player account and sockets
const player = await api('POST', '/api/v1/auth/register', {
  body: { username: 'player_one', email: 'player@example.com', password: 'Password123!' },
});
const hostSock = connect(host.accessToken);
const playerSock = connect(player.accessToken);

await new Promise((resolve) => hostSock.once('connect', resolve));
await new Promise((resolve) => playerSock.once('connect', resolve));

const hostState = new Promise((resolve) => hostSock.once('room:state', resolve));
const playerState = new Promise((resolve) => playerSock.once('room:state', resolve));
console.log(await emitAck(hostSock, 'room:join', { code: room.code }));
console.log(await emitAck(playerSock, 'room:join', { code: room.code, token: inviteToken }));
await Promise.all([hostState, playerState]);

// 3. Play the game
const finished = new Promise((resolve) => hostSock.once('game:finished', resolve));
const questionEnded = new Promise((resolve) => hostSock.once('question:end', resolve));

playerSock.on('question:start', async ({ question }) => {
  const ack = await emitAck(playerSock, 'answer:submit', {
    questionId: question.id,
    selectedIndex: 1,
  });
  console.log('answer ack:', ack); // { ok: true, data: { accepted: true } }
});

console.log(await emitAck(hostSock, 'game:start', {}));
console.log('question:end:', await questionEnded);
const final = await finished;
console.log('leaderboard:', final.leaderboard);

// 4. Post-game REST
const results = await api('GET', `/api/v1/rooms/${room.code}/results`, {
  token: player.accessToken,
});
const review = await api('GET', `/api/v1/rooms/${room.code}/answers/me`, {
  token: player.accessToken,
});
const history = await api('GET', '/api/v1/users/me/games', { token: player.accessToken });
console.log(results, review, history);

hostSock.disconnect();
playerSock.disconnect();
```

---

## 10. Error codes

| Code                       | HTTP         | Meaning                                                        |
| -------------------------- | ------------ | -------------------------------------------------------------- |
| `VALIDATION_ERROR`         | 400          | Invalid body, query, params or socket payload                  |
| `INVALID_JSON`             | 400          | Malformed JSON body                                            |
| `INVALID_ID`               | 400          | Path id is not a 24-hex ObjectId                               |
| `INVALID_INVITE_TTL`       | 400          | Invite TTL outside configured bounds                           |
| `PAYLOAD_TOO_LARGE`        | 413          | Body larger than 100 kb                                        |
| `NOT_FOUND`                | 404          | Unknown route                                                  |
| `CORS_FORBIDDEN`           | 403          | Origin not in `CORS_ORIGINS`                                   |
| `INTERNAL_ERROR`           | 500          | Unexpected server error                                        |
| `AUTH_MISSING`             | 401          | No `Authorization` header / token                              |
| `AUTH_MALFORMED`           | 401          | Malformed Bearer header                                        |
| `AUTH_EXPIRED`             | 401          | Access token expired                                           |
| `AUTH_INVALID`             | 401          | Access token invalid                                           |
| `AUTH_USER_NOT_FOUND`      | 401          | Token refers to a deleted user                                 |
| `INVALID_CREDENTIALS`      | 401          | Wrong email or password                                        |
| `EMAIL_TAKEN`              | 409          | Email already registered                                       |
| `USERNAME_TAKEN`           | 409          | Username already taken                                         |
| `REFRESH_INVALID`          | 401          | Unknown refresh token                                          |
| `REFRESH_EXPIRED`          | 401          | Refresh token expired                                          |
| `REFRESH_REUSED`           | 401          | Refresh token reuse detected; all sessions revoked             |
| `USER_NOT_FOUND`           | 404          | Public profile not found                                       |
| `QUIZ_NOT_FOUND`           | 404          | Quiz missing or private and not owned by caller                |
| `QUIZ_FORBIDDEN`           | 403          | Caller does not own the public quiz                            |
| `QUIZ_IN_USE`              | 409          | Quiz referenced by a lobby or active room                      |
| `ROOM_NOT_FOUND`           | 404          | Unknown room code                                              |
| `ROOM_NOT_JOINABLE`        | 409          | Room not accepting joins (not in lobby / finished / cancelled) |
| `ROOM_FULL`                | 409          | Room at `maxPlayers`                                           |
| `ROOM_NOT_CANCELLABLE`     | 409          | Room already finished or cancelled                             |
| `ROOM_CODE_UNAVAILABLE`    | 500          | Could not allocate a unique room code                          |
| `INVITE_EXPIRED`           | 403          | Supplied invite token expired                                  |
| `INVITE_INVALID`           | 403          | Supplied invite token does not match                           |
| `INVITE_NOT_FOUND`         | 404          | Room has no invite token                                       |
| `NOT_HOST`                 | 403          | Host-only operation                                            |
| `NOT_A_PARTICIPANT`        | 403          | Caller is not a player/participant in the room                 |
| `GAME_NOT_FINISHED`        | 409          | Results/reviews requested before the game finished             |
| `AUTH_RATE_LIMITED`        | 429          | Auth route rate limit exceeded                                 |
| `ROOM_RATE_LIMITED`        | 429          | Room creation rate limit exceeded                              |
| `ROOM_LOOKUP_RATE_LIMITED` | 429          | Room preview rate limit exceeded                               |
| `RATE_LIMITED`             | 429 / socket | General API or per-socket event throttle exceeded              |

Socket-only codes: `NOT_IN_ROOM` (emit `room:join` first), `ROOM_NOT_STARTABLE`,
`NOT_ENOUGH_PLAYERS`, `QUIZ_UNAVAILABLE`, `GAME_NOT_ACTIVE`, `QUESTION_CLOSED`,
`QUESTION_MISMATCH`, `INVALID_ANSWER`, `ANSWER_TOO_LATE`, `ALREADY_ANSWERED`,
`SERVER_SHUTTING_DOWN`.

429 responses include a `Retry-After` header in seconds.

---

## 11. Rate limits and throttles

REST (per process, in memory):

| Scope                           | Variable                | Default |
| ------------------------------- | ----------------------- | ------- |
| Auth routes per IP / 15 min     | `AUTH_RATE_MAX`         | 10      |
| Room creation per user / 1 min  | `ROOM_CREATE_RATE_MAX`  | 20      |
| Room preview per IP / 1 min     | `ROOM_PREVIEW_RATE_MAX` | 120     |
| Other API routes per IP / 1 min | `API_RATE_MAX`          | 600     |

Socket per connection (sliding window):

| Event           | Limit      |
| --------------- | ---------- |
| `room:join`     | 5 per 10 s |
| `room:leave`    | 5 per 10 s |
| `game:start`    | 3 per 10 s |
| `answer:submit` | 10 per 5 s |

---

## 12. Integration checklist

1. Register or log in; store `accessToken` and `refreshToken`.
2. Refresh the access token before it expires; replace the stored refresh token
   with the rotated one every time.
3. Create a quiz (`visibility: "public"` if other users should host it).
4. Host creates a room with `POST /api/v1/rooms`; share `invite.link` or the
   room code.
5. Both host and players connect Socket.io with the access token and emit
   `room:join` (players pass the invite token when joining from the link).
6. Host emits `game:start`; everyone listens for `question:start`,
   `answer:count`, `question:end`, `game:finished` and `room:closed`.
7. Players submit `answer:submit` with the current `question.id` and selected
   option index; never send timestamps.
8. After `game:finished`, use the REST results/review/history endpoints for
   final screens.
9. Handle disconnects by reconnecting and emitting `room:join` again; use the
   returned `room:state` to resync score, question and remaining time.
