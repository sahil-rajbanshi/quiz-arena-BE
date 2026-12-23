# Load Sanity Test (P7.6)

## How to run

Against a running server:

```bash
BASE_URL=http://localhost:3000 ROOMS=20 PLAYERS=20 QUESTIONS=3 \
  TIME_LIMIT_SEC=10 INTERLUDE_SEC=0 node scripts/load-test.js
```

Self-contained (boots `src/server.js` against an in-memory MongoDB replica on
port 3100 with low bcrypt cost and raised rate limits, runs the load test, then
sends SIGTERM):

```bash
npm run load-test:local
```

The load test:

1. Registers one host and `PLAYERS` players per room.
2. Creates a public quiz with `QUESTIONS` questions and opens a room with
   `maxPlayers = PLAYERS` and `interludeSec = 0`.
3. Connects every host and player over WebSocket and joins the room.
4. Starts every room at the same time and has every player answer every
   question as soon as `question:start` arrives (alternating correct and
   incorrect answers so early close fires).
5. Samples `GET /health` every 250 ms during the burst for connected sockets,
   active games, event-loop lag, RSS/heap and DB ping time.

The script exits non-zero if any ack fails, a room fails to finish, or the
leaderboard size is wrong.

## Recorded result

Run date: 2026-12-20. Local machine, single Node process, MongoDB from
`mongodb-memory-server` on the same host, bcrypt rounds 6, `LOG_LEVEL=warn`,
no TLS/reverse proxy, no artificial network latency.

Config: 20 rooms × 20 players × 3 questions, 10 s limit, 0 s interlude,
420 sockets total.

| Metric                                                          | Value                          |
| --------------------------------------------------------------- | ------------------------------ |
| Rooms finished                                                  | 20 / 20                        |
| Sockets connected / peak                                        | 420 / 420                      |
| Answers accepted                                                | 1200 / 1200                    |
| Failures                                                        | 0                              |
| Provisioning wall time (420 accounts + quizzes + rooms + joins) | ~7.0 s                         |
| Game burst wall time (3 questions, all rooms in parallel)       | ~2.8 s                         |
| Room game duration min / avg / max                              | 2720 / 2766 / 2796 ms          |
| Answer ack latency avg / p50 / p95 / p99 / max                  | 591 / 585 / 812 / 854 / 886 ms |
| Peak active games                                               | 20                             |
| Event loop lag (current / max)                                  | 47 / 47 ms                     |
| Peak RSS / heap used                                            | 277 MB / 159 MB                |
| DB ping avg / p95 / max                                         | 118 / 196 / 196 ms             |

Note: answer ack latency is measured while all 400 answers of a question arrive
in the same instant. Each answer performs several Mongo operations (room read,
answer insert with unique index, score `$inc`, count query), so the p50 near
580 ms reflects queueing behind that burst rather than per-answer processing
time. There were no dropped acks and no errors in the server log.

## Where the single instance breaks down

This test does not find a hard ceiling; it shows the shape of the cost:

- **Write burst per question is the bottleneck**, not socket count. 400
  simultaneous `answer:submit` events (~1200 answers over three questions in
  2.8 s, roughly 430 answers/s) pushed p95 ack latency to ~0.8 s and kept the
  event loop around 50 ms behind.
- **Memory** is modest at ~280 MB RSS for 420 sockets and 20 active engines.
  The engine keeps only timers; state is in MongoDB.
- **Extrapolation:** the single instance is comfortable at a few dozen
  concurrent rooms (hundreds of sockets). Expect noticeable ack latency once a
  question's answer burst exceeds roughly 1,000–1,500 simultaneous submissions,
  or when sustained throughput passes ~1,000 answers/s on comparable hardware
  and MongoDB. At that point add `@socket.io/redis-adapter` with sticky
  sessions, run multiple instances, and move rate-limit state to a shared
  store. These numbers are from an in-memory local MongoDB; re-run against the
  production Atlas cluster and proxy before sizing capacity.

## Reproducing

```bash
npm run load-test:local 2>/tmp/load.log | tee /tmp/load-summary.txt
```

The summary JSON is printed at the end; server logs go to stderr. The harness
kills the server with SIGTERM and waits for a clean shutdown.
