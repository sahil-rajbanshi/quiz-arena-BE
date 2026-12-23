# Socket.io Event Reference

Realtime gameplay uses Socket.io v4 on the same origin and port as the REST API.
All REST rules still apply: access tokens, room codes and invite tokens come from
the REST endpoints described in `docs/openapi.yaml`.

## Connecting

Send the access token in `handshake.auth.token`:

```js
import { io } from 'socket.io-client';

const socket = io('https://api.example.com', {
  auth: { token: accessToken },
  transports: ['websocket'],
});
```

| Situation     | Result                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Missing token | Connection refused, `connect_error` message `Authentication required`, `error.data.code = 'AUTH_MISSING'` |
| Expired token | Refused, message `Access token has expired`, `AUTH_EXPIRED`                                               |
| Invalid token | Refused, message `Invalid access token`, `AUTH_INVALID`                                                   |

Access tokens are short-lived (15 minutes by default). Refresh over REST and
reconnect with the new token when needed. CORS is restricted to `CORS_ORIGINS`
for Socket.io as well as Express.

## Acknowledgements

Every client-to-server event takes a payload object and an acknowledgement
callback. The server always answers through the callback, including for
validation errors and unexpected failures. The connection stays open.

```js
// success
{ ok: true, data: { ... } }

// failure
{ ok: false, error: { code: 'ROOM_FULL', message: 'This room is full', details?: [...] } }
```

`details` is only present for `VALIDATION_ERROR`. Payloads are validated with
strict Zod schemas: unknown keys are rejected.

## Client to server

### `room:join`

Payload: `{ code: string, token?: string, asPlayer?: boolean }`

Joins the lobby (or restores a player into a running game). The room code is
case-insensitive; `token` is the `t` query parameter from the invite link. When
the host passes `asPlayer: true` in the lobby (or created the room with
`hostPlays: true`), the host is added to `players` and plays alongside everyone
else.

Rules, in order:

1. The room exists and is not `cancelled`.
2. A player already in the room is restored (`connected: true`) without taking a
   new slot, and may rejoin while the room is `active` or in the lobby.
3. The host may join as an observer in the lobby or during an active game. The
   host is never added to `players` and does not appear on the leaderboard.
4. New players may only join while the room is in the lobby, below
   `maxPlayers`, and (when a token is supplied) with a valid, unexpired token.
   In open mode a bare code works while the room is in the lobby.

Success ack data: `{ code, restored: boolean, asHost: boolean, observer: boolean }`

On success the socket joins the room channel, receives `room:state`, and the
other sockets in the room receive `room:updated`.

Errors: `ROOM_NOT_FOUND`, `ROOM_NOT_JOINABLE`, `ROOM_FULL`, `INVITE_EXPIRED`,
`INVITE_INVALID`, `VALIDATION_ERROR`, `RATE_LIMITED` (5 per 10 seconds per
connection).

### `room:leave`

Payload: `{}`

- In the lobby: removes the player from `players`.
- During an active or finished game: marks the player `connected: false` and
  keeps their score.
- If the leaving socket is the host: transfers host immediately to the
  longest-connected remaining player, or cancels the room if no connected player
  is left in the lobby.

Success ack data: `{ left: true, closed?: true }` (`closed` is present when the
room was cancelled by this leave). Broadcasts `room:updated`, plus
`host:changed` or `room:closed` when relevant.

Errors: `VALIDATION_ERROR`, `RATE_LIMITED` (5 per 10 seconds).

### `host:play`

Payload: `{ playing: boolean }` — host only, lobby only.

Toggles whether the host participates as a player (`playing: true`, respects
`maxPlayers`) or observes (`playing: false`). Emits `room:state` to the host and
`room:updated` to the room.

Success ack data: `{ playing: boolean, observer: boolean }`

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_TIME_EXPIRED`, `ROOM_NOT_JOINABLE`,
`ROOM_FULL`, `VALIDATION_ERROR`, `RATE_LIMITED` (5 per 10 seconds).

### `room:extend`

Payload: `{ addMinutes: number }` (integer `1..10080`) — host only.

Extends or sets the room's time limit. Works both before and after the room
reaches `expired` status (if already expired, adds minutes from `now` and
restores the room; an interrupted active game resets cleanly to `lobby`).
Broadcasts `room:extended` and `room:updated`.

Success ack data: `{ code, roomExpiresAt, addedMinutes, status, previousStatus, restoredFromExpiry, serverNow }`

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_NOT_EXTENDABLE`, `ROOM_CONFLICT`,
`VALIDATION_ERROR`, `RATE_LIMITED` (5 per 10 seconds).

### `room:reopen`

Payload: `{ quizId?: string }` — host only, finished rooms only.

Resets a finished room back to `lobby` for another round (optionally with a
different quiz). The completed round is archived for review, player scores are
reset, and connected players and chat history are kept. Broadcasts
`room:reopened` and `room:updated`.

Success ack data: `{ code, status, quizId, quizTitle, serverNow }`

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_TIME_EXPIRED`, `ROOM_NOT_REOPENABLE`,
`QUIZ_NOT_FOUND`, `QUIZ_FORBIDDEN`, `ROOM_CONFLICT`, `VALIDATION_ERROR`,
`RATE_LIMITED` (3 per 10 seconds).

### `room:stop`

Payload: `{}` — host only.

Stops and permanently cancels the room (works in `lobby`, `active`, `finished`,
and `expired` states for persistent rooms). Stops timers, removes answers and
chat messages, and broadcasts `room:closed` with `reason: "cancelled"`.

Success ack data: `{ code, stopped: true }`

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_NOT_CANCELLABLE`, `VALIDATION_ERROR`,
`RATE_LIMITED` (3 per 10 seconds).

### `chat:send`

Payload: `{ text: string }` (trimmed, 1..500 characters).

Available to the host (observer or player) and players while the room is in
`lobby`, `active`, or `finished` status. Persists the message and broadcasts
`chat:message` to the room.

Success ack data: `{ message: { id, code, senderId, username, isHost, text, createdAt } }`

Errors: `NOT_IN_ROOM`, `NOT_A_PARTICIPANT`, `ROOM_NOT_JOINABLE`,
`ROOM_TIME_EXPIRED`, `VALIDATION_ERROR`, `RATE_LIMITED` (5 per 5 seconds).

### `chat:history`

Payload: `{ limit?: number, before?: string }` (`limit` 1..100, default 50).

Returns cursor-paginated chat history ordered oldest-to-newest within the slice.

Success ack data: `{ items, limit, hasMore, nextCursor }`

Errors: `NOT_IN_ROOM`, `NOT_A_PARTICIPANT`, `INVALID_CURSOR`,
`VALIDATION_ERROR`, `RATE_LIMITED` (10 per 10 seconds).

### `game:start`

Payload: `{}` — host only, lobby only, at least one player.

Snapshots the quiz questions into the room, sets status to `active`, bumps
`timesPlayed`, emits `game:started`, and starts the question loop. Editing the
quiz afterwards does not affect the running game.

Success ack data: `{ code, totalQuestions, startedAt }`

Errors: `NOT_IN_ROOM`, `NOT_HOST`, `ROOM_NOT_STARTABLE`, `NOT_ENOUGH_PLAYERS`,
`QUIZ_UNAVAILABLE`, `RATE_LIMITED` (3 per 10 seconds).

### `answer:submit`

Payload: `{ questionId: string, selectedIndex: number }`

`questionId` is the `question.id` from `question:start` or from
`room:state.currentQuestion.id`. `selectedIndex` must be a valid option index for
the current question. Client timestamps are neither accepted nor trusted.

Checks, in order: room active (`GAME_NOT_ACTIVE`), question open
(`QUESTION_CLOSED`), `questionId` matches the current question
(`QUESTION_MISMATCH`), `selectedIndex` is in range (`INVALID_ANSWER`), caller is
a player (`NOT_A_PARTICIPANT`), and `now <= endsAt + 300 ms`
(`ANSWER_TOO_LATE`). A duplicate submit returns `ALREADY_ANSWERED`; two sockets
racing still record one answer because of the unique index.

The ack never reveals correctness: success ack data is always
`{ accepted: true }`. The server computes `responseTimeMs`, points, and the
score increment.

After an accepted answer the room receives `answer:count`. If every connected
player has now answered, the server closes the question immediately instead of
waiting for the deadline.

Errors: `NOT_IN_ROOM`, `GAME_NOT_ACTIVE`, `QUESTION_CLOSED`, `QUESTION_MISMATCH`,
`INVALID_ANSWER`, `NOT_A_PARTICIPANT`, `ANSWER_TOO_LATE`, `ALREADY_ANSWERED`,
`VALIDATION_ERROR`, `RATE_LIMITED` (10 per 5 seconds).

## Server to client

### `room:state`

Full sync sent to the joining socket only (after `room:join` or a reconnect).

```jsonc
{
  "code": "K7M2QX",
  "status": "lobby", // lobby | active | finished | cancelled
  "quizTitle": "Space Trivia",
  "hostId": "665f...",
  "settings": { "maxPlayers": 20, "interludeSec": 5 },
  "players": [
    { "userId": "665a...", "username": "alice", "score": 0, "connected": true, "joinedAt": "..." },
  ],
  "leaderboard": [
    { "rank": 1, "userId": "665a...", "username": "alice", "score": 0, "connected": true },
  ],
  "you": {
    "id": "665a...",
    "username": "alice",
    "score": 0,
    "isHost": false,
    "answeredCurrent": false,
  },
  "currentQuestion": {
    "id": "665b...",
    "index": 0,
    "total": 3,
    "text": "Which planet is largest?",
    "options": ["Mars", "Jupiter", "Venus"],
    "timeLimitSec": 20,
    "points": 1000,
    "startedAt": "...",
    "endsAt": "...",
    "closed": false,
    "answered": false,
  },
  "startedAt": null,
  "finishedAt": null,
  "serverNow": "...",
}
```

`currentQuestion` is `null` unless the room is `active` and a question has
started. `correctIndex` is never included. On reconnect the remaining time is
`endsAt - serverNow`; if the player already answered the current question,
`you.answeredCurrent` and `currentQuestion.answered` are `true` and they must not
answer again. `you` describes the caller: for the host `isHost` is `true`,
`username` is `null`, and `score` is `0`.

### `room:updated`

Broadcast whenever the player list or host changes (join, leave, disconnect,
host transfer).

```jsonc
{
  "code": "K7M2QX",
  "status": "lobby",
  "quizTitle": "Space Trivia",
  "hostId": "665f...",
  "settings": { "maxPlayers": 20, "interludeSec": 5 },
  "players": [/* same shape as room:state.players */],
  "startedAt": null,
  "finishedAt": null,
  "serverNow": "...",
}
```

### `host:changed`

Broadcast when host transfers to a player (after a host disconnect grace period,
or immediately when the host leaves).

```jsonc
{ "code": "K7M2QX", "hostId": "665a...", "username": "alice" }
```

### `game:started`

```jsonc
{
  "code": "K7M2QX",
  "quizTitle": "Space Trivia",
  "totalQuestions": 3,
  "startedAt": "...",
  "serverNow": "...",
}
```

### `question:start`

Broadcast to the room when a question opens. No `correctIndex`.

```jsonc
{
  "index": 0,
  "total": 3,
  "question": {
    "id": "665b...",
    "text": "Which planet is largest?",
    "options": ["Mars", "Jupiter", "Venus"],
    "timeLimitSec": 20,
    "points": 1000,
  },
  "startedAt": "...",
  "endsAt": "...",
  "serverNow": "...",
}
```

Render the countdown from `endsAt - serverNow` (or from `endsAt` against a
locally estimated server clock) rather than trusting the client's clock.

### `answer:count`

Broadcast after each accepted answer. Shows how many players answered, never who
or what they chose.

```jsonc
{ "questionId": "665b...", "index": 0, "answered": 2, "total": 5 }
```

`total` is the number of enrolled players, including temporarily disconnected players.

### `question:end`

Broadcast once per question when the deadline passes or every enrolled player
has answered. This is the first place the correct answer is revealed.

```jsonc
{
  "index": 0,
  "total": 3,
  "correctIndex": 1,
  "correctOption": "Jupiter",
  "players": [
    {
      "userId": "665a...",
      "username": "alice",
      "score": 937,
      "answered": true,
      "selectedIndex": 1,
      "isCorrect": true,
      "pointsAwarded": 937,
      "responseTimeMs": 1260,
    },
  ],
  "leaderboard": [/* rank, userId, username, score, connected */],
  "serverNow": "...",
}
```

Players who did not answer appear with `answered: false`, `selectedIndex: null`,
`isCorrect: false`, `pointsAwarded: 0`, `responseTimeMs: null`.

### `game:finished`

Broadcast after the last question's interlude. Also applies user stats and quiz
play counts exactly once.

```jsonc
{
  "code": "K7M2QX",
  "quizTitle": "Space Trivia",
  "finishedAt": "...",
  "totalQuestions": 3,
  "leaderboard": [/* rank, userId, username, score, connected */],
  "winners": [/* leaderboard entries tied for the top score above 0 */],
  "serverNow": "...",
}
```

Ties for the top score are all listed in `winners` and all count as a win. If
everyone scored 0, `winners` is empty.

### `room:closed`

Broadcast when the host cancels/stops the room, the host grace period expires with no
players left in the lobby, or the stale-lobby sweeper cancels an abandoned
lobby. Sockets are removed from the channel but stay connected.

```jsonc
{ "code": "K7M2QX", "reason": "cancelled" } // "cancelled" | "host_left" | "expired"
```

### `room:time_warning`

Broadcast three minutes before the room deadline. The host can use
`room:extend` to add 30 minutes. A reconnecting host can also derive the warning
from `roomExpiresAt` and `serverNow` in `room:state`.

The payload contains `code`, `roomExpiresAt`, `serverNow`, and `warningSeconds`.

### `room:time_expired`

Broadcast when a persistent room reaches `roomExpiresAt`. Active game timers are
stopped, but sockets remain in the channel and the room is kept so the host can
extend its time limit.

```jsonc
{
  "code": "K7M2QX",
  "roomExpiresAt": "...",
  "expiredAt": "...",
  "previousStatus": "active",
  "canExtend": true,
  "serverNow": "...",
}
```

### `room:extended`

Broadcast when the host increases or sets the room's time limit (including when
restoring an expired room).

```jsonc
{
  "code": "K7M2QX",
  "roomExpiresAt": "...",
  "addedMinutes": 20,
  "status": "lobby",
  "previousStatus": "active",
  "restoredFromExpiry": true,
  "serverNow": "...",
}
```

### `room:reopened`

Broadcast when the host reopens a finished room for another round.

```jsonc
{
  "code": "K7M2QX",
  "status": "lobby",
  "quizId": "665f...",
  "quizTitle": "Round Two Quiz",
  "serverNow": "...",
}
```

### `chat:message`

Broadcast to everyone in the room when a message is sent via `chat:send`.

```jsonc
{
  "id": "665e...",
  "code": "K7M2QX",
  "senderId": "665a...",
  "username": "alice",
  "isHost": false,
  "text": "Good luck everyone!",
  "createdAt": "...",
}
```

## Game flow

```
host                        server                         players
 |-- game:start ------------>|                               |
 |<-- ack -------------------|                               |
 |<-- game:started ----------|----------------------------->|
 |                           |-- question:start (index 0) ->|
 |                           |<-- answer:submit ------------|
 |                           |--- ack {accepted:true} ----->|
 |<-- answer:count ----------|----------------------------->|
 |   (repeat until deadline or every enrolled player answered)
 |                           |-- question:end -------------->|  (correctIndex revealed)
 |                           |   wait interludeSec            |
 |                           |-- question:start (index 1) ->|
 |                           |   ...                          |
 |                           |-- game:finished ------------>|  (final leaderboard)
```

The server owns every deadline. `endQuestion` is idempotent, so the timer, an
early close, and boot recovery can race without emitting `question:end` twice.

## Disconnects and recovery

- **Player drops:** the server marks `connected: false` and broadcasts
  `room:updated`. The score is kept. On reconnect, `room:join` restores the
  player and sends `room:state`, including the open question and remaining time.
  A player connected from two tabs stays `connected: true` until the last socket
  closes.
- **Host drops:** a grace timer starts (`HOST_GRACE_SEC`, default 30 seconds).
  If the host returns with `room:join` in time, the timer is cancelled.
  Otherwise host moves to the longest-connected remaining player
  (`host:changed`), or the room is cancelled (`room:closed`,
  `reason: "host_left"`) if the room is still in the lobby and nobody is left.
- **Server restarts:** on boot the server finds `active` rooms. Open questions
  re-arm their end timer; overdue questions close immediately and the game
  continues. Finished rooms whose stats were not applied are recovered once.
- **Disconnected players and early close:** enrolled players count toward early
  close even while disconnected. They can return and answer before the deadline.
  The deadline still ends the question if anyone has not answered.
- **Abandoned lobbies:** lobbies with no connected player and no live socket in
  the channel for `STALE_LOBBY_SEC` are cancelled by a periodic sweep
  (`room:closed`, `reason: "expired"`). MongoDB TTL indexes remove rooms and
  sessions after `expiresAt`.

## Event error codes

| Code                   | Meaning                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `VALIDATION_ERROR`     | Payload failed schema validation; `details` lists fields         |
| `RATE_LIMITED`         | Per-connection event throttle exceeded                           |
| `NOT_IN_ROOM`          | Emit `room:join` first                                           |
| `NOT_HOST`             | Host-only event                                                  |
| `NOT_A_PARTICIPANT`    | Caller is not a player in this room                              |
| `ROOM_NOT_FOUND`       | Unknown room code                                                |
| `ROOM_NOT_JOINABLE`    | Room is not accepting joins (not in lobby, finished, cancelled)  |
| `ROOM_TIME_EXPIRED`    | Persistent room reached its time limit until the host extends it |
| `ROOM_NOT_EXTENDABLE`  | Room is cancelled or a non-persistent finished room              |
| `ROOM_NOT_REOPENABLE`  | Only finished persistent rooms can be reopened                   |
| `ROOM_CONFLICT`        | Room state changed concurrently; retry                           |
| `INVALID_CURSOR`       | Chat pagination cursor was not found in this room                |
| `ROOM_FULL`            | `maxPlayers` reached                                             |
| `INVITE_EXPIRED`       | Supplied invite token has expired                                |
| `INVITE_INVALID`       | Supplied invite token does not match                             |
| `ROOM_NOT_STARTABLE`   | `game:start` outside the lobby                                   |
| `NOT_ENOUGH_PLAYERS`   | `game:start` with no players                                     |
| `QUIZ_UNAVAILABLE`     | The room's quiz was deleted                                      |
| `GAME_NOT_ACTIVE`      | `answer:submit` when the game is not active                      |
| `QUESTION_CLOSED`      | The current question is already closed                           |
| `QUESTION_MISMATCH`    | `questionId` is not the current question                         |
| `INVALID_ANSWER`       | `selectedIndex` is out of range for the current question         |
| `ANSWER_TOO_LATE`      | Past `endsAt` plus the 300 ms grace                              |
| `ALREADY_ANSWERED`     | This player already answered this question                       |
| `SERVER_SHUTTING_DOWN` | The server is draining for shutdown; reconnect and retry         |
| `INTERNAL_ERROR`       | Unexpected server error; details are logged, not returned        |

## Throttles

Per socket, sliding window:

| Event           | Limit             |
| --------------- | ----------------- |
| `room:join`     | 5 per 10 seconds  |
| `room:leave`    | 5 per 10 seconds  |
| `host:play`     | 5 per 10 seconds  |
| `room:extend`   | 5 per 10 seconds  |
| `room:reopen`   | 3 per 10 seconds  |
| `room:stop`     | 3 per 10 seconds  |
| `chat:send`     | 5 per 5 seconds   |
| `chat:history`  | 10 per 10 seconds |
| `game:start`    | 3 per 10 seconds  |
| `answer:submit` | 10 per 5 seconds  |
