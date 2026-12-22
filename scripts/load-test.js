#!/usr/bin/env node
/**
 * Load sanity test for Quiz Arena.
 *
 * Simulates N rooms with M players each, all answering every question, and
 * samples the server's /health endpoint during the game burst.
 *
 * Usage (against a server started with raised rate limits and a low bcrypt
 * cost so provisioning does not dominate):
 *
 *   BASE_URL=http://localhost:3000 ROOMS=20 PLAYERS=20 QUESTIONS=3 \
 *     node scripts/load-test.js
 *
 * Env:
 *   BASE_URL        default http://localhost:3000
 *   ROOMS           default 20
 *   PLAYERS         default 20  (maxPlayers per room, 1..100)
 *   QUESTIONS       default 3
 *   TIME_LIMIT_SEC  default 10
 *   INTERLUDE_SEC   default 0
 *   PROVISION_CONCURRENCY  default 16 (parallel HTTP setup calls)
 */

import { performance } from 'node:perf_hooks';
import { io as createClient } from 'socket.io-client';

const cfg = {
  baseUrl: (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, ''),
  rooms: Number.parseInt(process.env.ROOMS ?? '20', 10),
  players: Number.parseInt(process.env.PLAYERS ?? '20', 10),
  questions: Number.parseInt(process.env.QUESTIONS ?? '3', 10),
  timeLimitSec: Number.parseInt(process.env.TIME_LIMIT_SEC ?? '10', 10),
  interludeSec: Number.parseInt(process.env.INTERLUDE_SEC ?? '0', 10),
  provisionConcurrency: Number.parseInt(process.env.PROVISION_CONCURRENCY ?? '16', 10),
};

const runId = Date.now().toString(36).slice(-5);
const sockets = [];
const failures = [];

function log(...args) {
  console.log(...args);
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function api(method, path, { body, token } = {}) {
  const response = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 200)}`);
  }
  return data;
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const socket = createClient(cfg.baseUrl, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 20000,
    });
    const timer = setTimeout(() => reject(new Error('socket connect timeout')), 20000);
    socket.once('connect', () => {
      clearTimeout(timer);
      sockets.push(socket);
      resolve(socket);
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function emitAck(socket, event, payload = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout: ${event}`)), timeoutMs);
    socket.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function eventQueue(socket, event) {
  const buffered = [];
  const waiters = [];
  socket.on(event, (payload) => {
    const waiter = waiters.shift();
    if (waiter) waiter(payload);
    else buffered.push(payload);
  });
  return {
    next(timeoutMs = 30000) {
      if (buffered.length > 0) return Promise.resolve(buffered.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(onEvent);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timeout waiting for ${event}`));
        }, timeoutMs);
        function onEvent(payload) {
          clearTimeout(timer);
          resolve(payload);
        }
        waiters.push(onEvent);
      });
    },
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarizeLatency(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    avgMs: round(sum / Math.max(1, sorted.length), 2),
    p50Ms: round(percentile(sorted, 50), 2),
    p95Ms: round(percentile(sorted, 95), 2),
    p99Ms: round(percentile(sorted, 99), 2),
    maxMs: round(sorted.at(-1) ?? 0, 2),
  };
}

async function registerUser(username) {
  return api('POST', '/api/v1/auth/register', {
    body: { username, email: `${username}@load.test`, password: 'Password123!' },
  });
}

async function provisionRoom(roomIndex) {
  const host = await registerUser(`host_${runId}_${roomIndex}`);

  const questions = Array.from({ length: cfg.questions }, (_, index) => ({
    text: `Room ${roomIndex} question ${index + 1}`,
    options: ['Option A', 'Option B', 'Option C', 'Option D'],
    correctIndex: 0,
    timeLimitSec: cfg.timeLimitSec,
    points: 1000,
  }));

  const { quiz } = await api('POST', '/api/v1/quizzes', {
    token: host.accessToken,
    body: { title: `Load quiz ${runId}-${roomIndex}`, visibility: 'public', questions },
  });

  const { room } = await api('POST', '/api/v1/rooms', {
    token: host.accessToken,
    body: { quizId: quiz.id, maxPlayers: cfg.players, interludeSec: cfg.interludeSec },
  });

  const playerAccounts = await mapLimit(
    Array.from({ length: cfg.players }, (_, index) => index),
    cfg.provisionConcurrency,
    (playerIndex) => registerUser(`p${roomIndex}_${playerIndex}_${runId}`),
  );

  return { roomIndex, host, players: playerAccounts, code: room.code };
}

async function connectAndJoin(room, role, account, socketRef) {
  const socket = await connectSocket(account.accessToken);
  const ack = await emitAck(socket, 'room:join', { code: room.code });
  if (!ack?.ok) {
    throw new Error(`room:join failed (${role}): ${JSON.stringify(ack?.error)}`);
  }
  socketRef.socket = socket;
}

async function runGame(room) {
  const hostSocket = room.hostSocket;
  const starts = eventQueue(hostSocket, 'question:start');
  const finished = eventQueue(hostSocket, 'game:finished');
  const roomFailures = [];

  const startedAt = performance.now();
  const startAck = await emitAck(hostSocket, 'game:start', {});
  if (!startAck?.ok) {
    throw new Error(`game:start failed: ${JSON.stringify(startAck?.error)}`);
  }

  const answerLatencies = [];

  for (let index = 0; index < cfg.questions; index += 1) {
    const question = await starts.next();
    if (question.index !== index) {
      throw new Error(`expected question ${index}, got ${question.index}`);
    }

    const latencies = await Promise.all(
      room.playerSockets.map(async (socket, playerIndex) => {
        const selectedIndex = playerIndex % 2 === 0 ? 0 : 1;
        const sentAt = performance.now();
        const ack = await emitAck(socket, 'answer:submit', {
          questionId: question.question.id,
          selectedIndex,
        });
        const latency = performance.now() - sentAt;
        if (!ack?.ok) {
          roomFailures.push({ event: 'answer:submit', error: ack?.error ?? null });
        }
        return latency;
      }),
    );
    answerLatencies.push(...latencies);
  }

  const final = await finished.next(30000);
  const totalMs = performance.now() - startedAt;

  if (final.leaderboard.length !== cfg.players) {
    roomFailures.push({
      event: 'game:finished',
      error: `expected ${cfg.players} leaderboard entries, got ${final.leaderboard.length}`,
    });
  }

  return {
    code: room.code,
    totalMs,
    answerLatencies,
    leaderboardSize: final.leaderboard.length,
    winners: final.winners.length,
    failures: roomFailures,
  };
}

async function sampleHealth() {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${cfg.baseUrl}/health`);
    const data = await response.json();
    return {
      atMs: performance.now() - startedAt,
      status: response.status,
      connections: data.connections ?? 0,
      activeGames: data.activeGames ?? 0,
      lagCurrentMs: data.eventLoopLagMs?.currentMs ?? 0,
      lagMaxMs: data.eventLoopLagMs?.maxMs ?? 0,
      rssMb: data.memoryMb?.rss ?? 0,
      heapUsedMb: data.memoryMb?.heapUsed ?? 0,
      dbPingMs: data.dbPingMs,
    };
  } catch (error) {
    return { error: error.message };
  }
}

async function main() {
  log(
    `Quiz Arena load test: ${cfg.rooms} rooms x ${cfg.players} players x ${cfg.questions} questions -> ${cfg.baseUrl}`,
  );

  const initialHealth = await sampleHealth();
  if (initialHealth.status !== 200) {
    throw new Error(`/health is not healthy: ${JSON.stringify(initialHealth)}`);
  }

  // ---- Provisioning (not part of the measured game burst) ----
  const provisionStarted = performance.now();
  const roomIndexes = Array.from({ length: cfg.rooms }, (_, index) => index);
  const rooms = await mapLimit(roomIndexes, Math.max(1, Math.min(4, cfg.rooms)), provisionRoom);
  log(
    `provisioned ${rooms.length} rooms and ${rooms.length * (cfg.players + 1)} accounts in ${round(performance.now() - provisionStarted, 0)} ms`,
  );

  const connectStarted = performance.now();
  await Promise.all(
    rooms.map(async (room) => {
      room.hostRef = {};
      await connectAndJoin(room, 'host', room.host, room.hostRef);
      room.hostSocket = room.hostRef.socket;
      room.playerRefs = room.players.map(() => ({}));
      await mapLimit(room.players, 10, async (player, index) => {
        await connectAndJoin(room, 'player', player, room.playerRefs[index]);
      });
      room.playerSockets = room.playerRefs.map((ref) => ref.socket);
    }),
  );
  const connectedAt = performance.now();
  log(
    `connected and joined ${sockets.length} sockets in ${round(connectedAt - connectStarted, 0)} ms`,
  );

  // ---- Game burst ----
  const samples = [];
  const sampler = setInterval(async () => {
    samples.push(await sampleHealth());
  }, 250);
  const gameStarted = performance.now();

  const results = await Promise.all(
    rooms.map(async (room) => {
      try {
        return await runGame(room);
      } catch (error) {
        failures.push({ code: room.code, error: error.message });
        return {
          code: room.code,
          totalMs: 0,
          answerLatencies: [],
          leaderboardSize: 0,
          winners: 0,
          failures: [{ event: 'room', error: error.message }],
        };
      }
    }),
  );

  const gameMs = performance.now() - gameStarted;
  clearInterval(sampler);
  samples.push(await sampleHealth());

  for (const result of results) {
    for (const failure of result.failures) {
      failures.push({ code: result.code, ...failure });
    }
  }

  const allLatencies = results.flatMap((result) => result.answerLatencies);
  const allFailures = results.flatMap((result) => result.failures);
  const gameDurations = results.map((result) => result.totalMs).sort((a, b) => a - b);
  const validSamples = samples.filter((sample) => !sample.error);

  const summary = {
    config: cfg,
    wallTimeMs: {
      provisioning: round(connectedAt - provisionStarted, 0),
      gameBurst: round(gameMs, 0),
    },
    sockets: {
      total: sockets.length,
      peakConnected: Math.max(...validSamples.map((s) => s.connections), 0),
    },
    rooms: {
      total: rooms.length,
      finished: results.filter((result) => result.leaderboardSize === cfg.players).length,
      durationMs: {
        min: round(gameDurations[0] ?? 0, 0),
        avg: round(
          gameDurations.reduce((sum, value) => sum + value, 0) / Math.max(1, gameDurations.length),
          0,
        ),
        max: round(gameDurations.at(-1) ?? 0, 0),
      },
    },
    answers: {
      expected: cfg.rooms * cfg.players * cfg.questions,
      accepted: allLatencies.length - allFailures.filter((f) => f.event === 'answer:submit').length,
      ackLatency: summarizeLatency(allLatencies),
    },
    serverHealth: {
      samples: validSamples.length,
      peakActiveGames: Math.max(...validSamples.map((s) => s.activeGames), 0),
      eventLoopLagMs: {
        peakCurrent: Math.max(...validSamples.map((s) => s.lagCurrentMs), 0),
        peakMax: Math.max(...validSamples.map((s) => s.lagMaxMs), 0),
      },
      memoryMb: {
        peakRss: Math.max(...validSamples.map((s) => s.rssMb), 0),
        peakHeapUsed: Math.max(...validSamples.map((s) => s.heapUsedMb), 0),
      },
      dbPingMs: summarizeLatency(
        validSamples.map((s) => s.dbPingMs).filter((v) => typeof v === 'number'),
      ),
    },
    failures: {
      count: failures.length,
      sample: failures.slice(0, 5),
    },
  };

  log('\n=== Load test summary ===');
  log(JSON.stringify(summary, null, 2));

  for (const socket of sockets) socket.disconnect();
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('load test failed:', error);
  for (const socket of sockets) socket.disconnect();
  process.exit(1);
});
