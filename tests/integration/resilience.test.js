import { ObjectId } from 'mongodb';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Answer } from '../../src/models/answer.js';
import { Quiz } from '../../src/models/quiz.js';
import { Room } from '../../src/models/room.js';
import { Session } from '../../src/models/session.js';
import { User } from '../../src/models/user.js';
import { activeEngineCount, clearEngines } from '../../src/game/registry.js';
import {
  cleanupStaleLobbies,
  purgeCancelledAnswers,
  sweepStaleRooms,
} from '../../src/services/cleanupService.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { authHeader, createQuiz, createRoom, registerUser } from '../helpers/fixtures.js';
import { startTestServer } from '../helpers/server.js';
import {
  closeSockets,
  connectSocket,
  emitAck,
  sleep,
  waitFor,
  waitForEvent,
} from '../helpers/socket.js';

let server;
const openSockets = [];

beforeAll(async () => {
  await connectTestDB();
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
  await disconnectTestDB();
});

beforeEach(resetTestState);

afterEach(() => {
  clearEngines();
  closeSockets(...openSockets);
  openSockets.length = 0;
});

function keep(promise) {
  promise.catch(() => {});
  return promise;
}

async function connect(token) {
  const socket = await connectSocket(server.url, token);
  openSockets.push(socket);
  return socket;
}

async function join(socket, payload) {
  const statePromise = keep(waitForEvent(socket, 'room:state'));
  const ack = await emitAck(socket, 'room:join', payload);
  if (!ack?.ok) return { ack, state: null };
  return { ack, state: await statePromise };
}

async function ageRoom(code, minutesAgo = 60) {
  await Room.collection.updateOne(
    { code },
    { $set: { updatedAt: new Date(Date.now() - minutesAgo * 60 * 1000) } },
  );
}

async function insertAnswer(roomId, userId) {
  await Answer.create({
    room: roomId,
    user: userId,
    questionId: new ObjectId(),
    questionIndex: 0,
    selectedIndex: 0,
    isCorrect: false,
    responseTimeMs: 100,
    pointsAwarded: 0,
  });
}

async function setupRoom({ interludeSec = 0, questions } = {}) {
  const host = await registerUser(request, server.app, { prefix: 'host' });
  const quiz = await createQuiz(request, server.app, host.accessToken, {
    visibility: 'public',
    ...(questions ? { questions } : {}),
  });
  const created = await createRoom(request, server.app, host.accessToken, quiz.id, {
    interludeSec,
    maxPlayers: 5,
  });
  const hostSock = await connect(host.accessToken);
  await join(hostSock, { code: created.room.code });
  return { host, quiz, room: created.room, hostSock };
}

async function addPlayer(code, prefix = 'player') {
  const account = await registerUser(request, server.app, { prefix });
  const socket = await connect(account.accessToken);
  const joined = await join(socket, { code });
  expect(joined.ack).toMatchObject({ ok: true, data: { asHost: false } });
  return { account, socket };
}

describe('stale lobby cleanup', () => {
  it('cancels an abandoned lobby and deletes its answers', async () => {
    const host = await registerUser(request, server.app, { prefix: 'stalehost' });
    const quiz = await createQuiz(request, server.app, host.accessToken);
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id);
    const stored = await Room.findOne({ code: room.code });
    await insertAnswer(stored._id, host.user.id);
    await ageRoom(room.code);

    const result = await cleanupStaleLobbies({ staleMs: 60_000 });
    expect(result).toEqual({ scanned: 1, cancelled: 1, answersDeleted: 1 });

    const after = await Room.findOne({ code: room.code });
    expect(after.status).toBe('cancelled');
    expect(await Answer.countDocuments({ room: stored._id })).toBe(0);
  });

  it('leaves a fresh lobby and a lobby with a live socket alone', async () => {
    const { room, hostSock } = await setupRoom();
    const player = await addPlayer(room.code, 'live');

    // Fresh lobby: not old enough.
    expect(await cleanupStaleLobbies({ staleMs: 60_000 })).toMatchObject({ cancelled: 0 });

    // Old lobby with a connected player socket: still alive.
    await ageRoom(room.code);
    expect(await cleanupStaleLobbies({ staleMs: 60_000 })).toMatchObject({ cancelled: 0 });
    expect((await Room.findOne({ code: room.code })).status).toBe('lobby');

    // The host is an observer, not a player; their socket keeps the room alive too.
    player.socket.disconnect();
    await waitFor(async () => {
      const current = await Room.findOne({ code: room.code });
      return current.players[0].connected === false;
    });
    await ageRoom(room.code);
    expect(await cleanupStaleLobbies({ staleMs: 60_000 })).toMatchObject({ cancelled: 0 });

    hostSock.disconnect();
    await sleep(100);
    const result = await cleanupStaleLobbies({ staleMs: 60_000 });
    expect(result).toMatchObject({ scanned: 1, cancelled: 1 });
    expect((await Room.findOne({ code: room.code })).status).toBe('cancelled');
  });

  it('does not cancel active or finished rooms', async () => {
    const host = await registerUser(request, server.app, { prefix: 'status' });
    const quiz = await createQuiz(request, server.app, host.accessToken);
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id);

    for (const status of ['active', 'finished']) {
      await Room.updateOne({ code: room.code }, { $set: { status } });
      await ageRoom(room.code);
      expect(await cleanupStaleLobbies({ staleMs: 60_000 })).toMatchObject({ cancelled: 0 });
      expect((await Room.findOne({ code: room.code })).status).toBe(status);
    }
  });

  it('purges answers left behind on already-cancelled rooms', async () => {
    const host = await registerUser(request, server.app, { prefix: 'purge' });
    const quiz = await createQuiz(request, server.app, host.accessToken);
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id);
    const stored = await Room.findOne({ code: room.code });
    await Room.updateOne({ _id: stored._id }, { $set: { status: 'cancelled' } });
    await insertAnswer(stored._id, host.user.id);

    expect(await purgeCancelledAnswers()).toEqual({ answersDeleted: 1 });
    expect(await Answer.countDocuments({ room: stored._id })).toBe(0);
  });

  it('sweepStaleRooms combines both passes', async () => {
    const host = await registerUser(request, server.app, { prefix: 'sweep' });
    const quiz = await createQuiz(request, server.app, host.accessToken);

    const stale = await createRoom(request, server.app, host.accessToken, quiz.id);
    const staleDoc = await Room.findOne({ code: stale.room.code });
    await insertAnswer(staleDoc._id, host.user.id);
    await ageRoom(stale.room.code);

    const cancelled = await createRoom(request, server.app, host.accessToken, quiz.id);
    const cancelledDoc = await Room.findOne({ code: cancelled.room.code });
    await Room.updateOne({ _id: cancelledDoc._id }, { $set: { status: 'cancelled' } });
    await insertAnswer(cancelledDoc._id, host.user.id);

    const result = await sweepStaleRooms({ staleMs: 60_000 });
    expect(result).toEqual({ scanned: 1, cancelled: 1, answersDeleted: 2 });
    expect(await Answer.countDocuments({})).toBe(0);
  });
});

describe('indexes and TTL cleanup', () => {
  it('defines TTL indexes on rooms and sessions', async () => {
    const roomIndexes = await Room.collection.indexes();
    const roomTtl = roomIndexes.find((index) => index.key?.expiresAt === 1);
    expect(roomTtl).toMatchObject({ expireAfterSeconds: 0 });

    const sessionIndexes = await Session.collection.indexes();
    const sessionTtl = sessionIndexes.find((index) => index.key?.expiresAt === 1);
    expect(sessionTtl).toMatchObject({ expireAfterSeconds: 0 });

    const answerIndexes = await Answer.collection.indexes();
    const unique = answerIndexes.find(
      (index) =>
        index.unique &&
        index.key?.room === 1 &&
        index.key?.user === 1 &&
        index.key?.questionId === 1,
    );
    expect(unique).toBeDefined();

    const quizIndexes = await Quiz.collection.indexes();
    expect(quizIndexes.some((index) => Object.values(index.key ?? {}).includes('text'))).toBe(true);
    expect(quizIndexes.some((index) => index.key?.owner === 1 && index.key?.createdAt === -1)).toBe(
      true,
    );
    expect(
      quizIndexes.some((index) => index.key?.visibility === 1 && index.key?.createdAt === -1),
    ).toBe(true);
  });

  function stagesOf(explain) {
    const stages = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (typeof node.stage === 'string') stages.push(node.stage);
      for (const [key, value] of Object.entries(node)) {
        if (key === 'slotBasedPlan' || key === 'rejectedPlans') continue;
        if (value && typeof value === 'object') visit(value);
      }
    };
    visit(explain.queryPlanner.winningPlan);
    return stages;
  }

  function expectIndexScan(explain, { allowText = false } = {}) {
    const stages = stagesOf(explain);
    expect(stages).not.toContain('COLLSCAN');
    const scanned = stages.includes('IXSCAN') || (allowText && stages.includes('TEXT_MATCH'));
    expect(scanned, `expected an index scan, got ${stages.join(', ')}`).toBe(true);
  }

  it('uses indexes for quiz listing, room lookup, answers and game history', async () => {
    const publicList = await Quiz.find({ visibility: 'public' })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    expectIndexScan(publicList);

    const categoryList = await Quiz.find({ visibility: 'public', category: 'science' })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    expectIndexScan(categoryList);

    const myList = await Quiz.find({ owner: new ObjectId() })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    expectIndexScan(myList);

    const textSearch = await Quiz.find({ visibility: 'public', $text: { $search: 'space' } })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    expectIndexScan(textSearch, { allowText: true });

    const roomByCode = await Room.findOne({ code: 'ABC234' }).explain('executionStats');
    expectIndexScan(roomByCode);

    const answersByQuestion = await Answer.find({
      room: new ObjectId(),
      questionIndex: 0,
    }).explain('executionStats');
    expectIndexScan(answersByQuestion);

    const history = await Room.find({ status: 'finished', 'players.user': new ObjectId() })
      .sort({ finishedAt: -1, _id: -1 })
      .limit(20)
      .explain('executionStats');
    expectIndexScan(history);

    const quizInUse = await Room.find({
      quiz: new ObjectId(),
      status: { $in: ['lobby', 'active'] },
    }).explain('executionStats');
    expectIndexScan(quizInUse);
  });
});

describe('lobby edge cases', () => {
  it('hands the host role to the longest-connected player when the host leaves the lobby', async () => {
    const { room, hostSock } = await setupRoom();
    const first = await addPlayer(room.code, 'first');
    const second = await addPlayer(room.code, 'second');

    const changed = keep(waitForEvent(first.socket, 'host:changed'));
    const updated = keep(
      waitForEvent(first.socket, 'room:updated', {
        predicate: (p) => p.hostId === first.account.user.id,
      }),
    );
    const ack = await emitAck(hostSock, 'room:leave', {});
    expect(ack).toEqual({ ok: true, data: { left: true } });

    expect(await changed).toMatchObject({
      code: room.code,
      hostId: first.account.user.id,
      username: first.account.username,
    });
    await updated;

    const stored = await Room.findOne({ code: room.code });
    expect(stored.host.toString()).toBe(first.account.user.id);
    expect(stored.status).toBe('lobby');

    // The new host can start the game.
    const startAck = await emitAck(first.socket, 'game:start', {});
    expect(startAck.ok).toBe(true);
    expect(second.socket.connected).toBe(true);
  });

  it('cancels the lobby when the host leaves and no player is left', async () => {
    const { room, hostSock } = await setupRoom();
    const ack = await emitAck(hostSock, 'room:leave', {});
    expect(ack).toEqual({ ok: true, data: { left: true, closed: true } });

    await waitFor(async () => (await Room.findOne({ code: room.code })).status === 'cancelled');
  });
});

describe('game edge cases', () => {
  it('finishes a game on time even when every player has disconnected', async () => {
    const { hostSock, room } = await setupRoom({
      questions: [
        {
          text: 'Still running?',
          options: ['Yes', 'No'],
          correctIndex: 0,
          timeLimitSec: 5,
          points: 1000,
        },
      ],
    });
    const a = await addPlayer(room.code, 'gonea');
    const b = await addPlayer(room.code, 'goneb');

    const finishedPromise = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 12000 }));
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);

    const startA = keep(waitForEvent(a.socket, 'question:start'));
    await startA;
    a.socket.disconnect();
    b.socket.disconnect();

    const finished = await finishedPromise;
    expect(finished.leaderboard).toHaveLength(2);
    expect(finished.leaderboard.every((entry) => entry.score === 0)).toBe(true);
    expect(finished.winners).toEqual([]);

    const stored = await Room.findOne({ code: room.code });
    expect(stored.status).toBe('finished');

    await waitFor(async () => {
      const user = await User.findById(a.account.user.id);
      return user.stats.gamesPlayed === 1;
    });
  }, 15000);

  it('ignores client timing fields because the schema is strict', async () => {
    const { host, hostSock, room } = await setupRoom({
      questions: [
        {
          text: 'Server time only?',
          options: ['Yes', 'No'],
          correctIndex: 0,
          timeLimitSec: 5,
          points: 1000,
        },
      ],
    });
    const a = await addPlayer(room.code, 'clocka');
    await addPlayer(room.code, 'clockb'); // stays silent so the question does not close early

    const startPromise = keep(waitForEvent(a.socket, 'question:start'));
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);
    const question = await startPromise;

    const skewed = await emitAck(a.socket, 'answer:submit', {
      questionId: question.question.id,
      selectedIndex: 0,
      responseTimeMs: 0,
      clientTime: '1999-01-01T00:00:00.000Z',
    });
    expect(skewed).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(await Answer.countDocuments({})).toBe(0);

    const accepted = await emitAck(a.socket, 'answer:submit', {
      questionId: question.question.id,
      selectedIndex: 0,
    });
    expect(accepted).toEqual({ ok: true, data: { accepted: true } });

    const storedAnswer = await Answer.findOne({});
    expect(storedAnswer.responseTimeMs).toBeGreaterThanOrEqual(0);
    expect(storedAnswer.responseTimeMs).toBeLessThan(5000);

    // Leave cleanly so the engine does not outlive the test.
    const cancelled = await request(server.app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(cancelled.status).toBe(204);
    expect(activeEngineCount()).toBe(0);
  });
});

describe('cancelling an active game', () => {
  it('stops the engine, removes answers and never applies stats', async () => {
    const { host, room, hostSock } = await setupRoom({
      interludeSec: 1,
      questions: [
        { text: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 5, points: 1000 },
        { text: 'Q2', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 5, points: 1000 },
      ],
    });
    const player = await addPlayer(room.code, 'cancelled');

    const q1Start = keep(
      waitForEvent(player.socket, 'question:start', { predicate: (p) => p.index === 0 }),
    );
    const q1End = keep(
      waitForEvent(player.socket, 'question:end', { predicate: (p) => p.index === 0 }),
    );
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);
    const started = await q1Start;
    expect(
      await emitAck(player.socket, 'answer:submit', {
        questionId: started.question.id,
        selectedIndex: 0,
      }),
    ).toEqual({ ok: true, data: { accepted: true } });
    await q1End;

    let q2Started = false;
    let gameFinished = false;
    player.socket.on('question:start', (payload) => {
      if (payload.index === 1) q2Started = true;
    });
    player.socket.on('game:finished', () => {
      gameFinished = true;
    });

    const closed = waitForEvent(player.socket, 'room:closed');
    const cancelled = await request(server.app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(cancelled.status).toBe(204);
    expect(await closed).toMatchObject({ code: room.code, reason: 'cancelled' });

    expect(activeEngineCount()).toBe(0);
    expect(await Answer.countDocuments({})).toBe(0);

    await sleep(1500);
    expect(q2Started).toBe(false);
    expect(gameFinished).toBe(false);

    const stored = await Room.findOne({ code: room.code });
    expect(stored.status).toBe('cancelled');
    expect(stored.finishedAt).toBeNull();

    const playerDoc = await User.findById(player.account.user.id);
    expect(playerDoc.stats.gamesPlayed).toBe(0);
  }, 15000);
});
