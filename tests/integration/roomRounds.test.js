import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Room } from '../../src/models/room.js';
import { clearEngines } from '../../src/game/registry.js';
import { clearRoomExpiryTimers, scheduleRoomExpiry } from '../../src/game/roomExpiry.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { authHeader, createQuiz, createRoom, registerUser } from '../helpers/fixtures.js';
import { startTestServer } from '../helpers/server.js';
import { closeSockets, connectSocket, emitAck, waitForEvent } from '../helpers/socket.js';

let server;
const sockets = [];
const question = {
  text: 'Pick B',
  options: ['A', 'B'],
  correctIndex: 1,
  timeLimitSec: 5,
  points: 1000,
};
const wait = (socket, event, options) => {
  const p = waitForEvent(socket, event, options);
  p.catch(() => {});
  return p;
};
async function connect(user) {
  const socket = await connectSocket(server.url, user.accessToken);
  sockets.push(socket);
  return socket;
}
async function join(socket, code) {
  const state = wait(socket, 'room:state');
  expect((await emitAck(socket, 'room:join', { code })).ok).toBe(true);
  return state;
}
beforeAll(async () => {
  await connectTestDB();
  server = await startTestServer();
});
beforeEach(resetTestState);
afterEach(() => {
  closeSockets(...sockets);
  sockets.length = 0;
  clearEngines();
  clearRoomExpiryTimers();
});
afterAll(async () => {
  await server.close();
  await disconnectTestDB();
});

describe('reusable timed rooms', () => {
  it('switches quiz IDs in the same room and retains both round reviews and history', async () => {
    const host = await registerUser(request, server.app);
    const first = await createQuiz(request, server.app, host.accessToken, {
      title: 'First',
      questions: [question],
    });
    const second = await createQuiz(request, server.app, host.accessToken, {
      title: 'Second',
      questions: [{ ...question, text: 'Pick A', correctIndex: 0 }],
    });
    const { room } = await createRoom(request, server.app, host.accessToken, first.id, {
      persistent: true,
      roomTimeLimitMin: 30,
      hostPlays: true,
      interludeSec: 0,
    });
    const socket = await connect(host);
    await join(socket, room.code);
    async function play(index) {
      const start = wait(socket, 'question:start');
      const finished = wait(socket, 'game:finished');
      expect((await emitAck(socket, 'game:start')).ok).toBe(true);
      const q = await start;
      expect(q.question.correctIndex).toBeUndefined();
      expect(
        (
          await emitAck(socket, 'answer:submit', {
            questionId: q.question.id,
            selectedIndex: index,
          })
        ).ok,
      ).toBe(true);
      await finished;
    }
    await play(1);
    const firstHistory = await request(server.app)
      .get('/api/v1/users/me/games')
      .set(authHeader(host.accessToken));
    const roundId = firstHistory.body.items[0].roundId;
    const reopened = wait(socket, 'room:reopened');
    expect((await emitAck(socket, 'room:reopen', { quizId: second.id })).ok).toBe(true);
    expect(await reopened).toMatchObject({
      code: room.code,
      quizId: second.id,
      quizTitle: 'Second',
    });
    const archived = await request(server.app)
      .get('/api/v1/rooms/' + room.code + '/rounds/' + roundId + '/answers/me')
      .set(authHeader(host.accessToken));
    expect(archived.status).toBe(200);
    expect(archived.body.review.questions[0]).toMatchObject({
      text: 'Pick B',
      selectedIndex: 1,
      correctIndex: 1,
    });
    await play(0);
    const history = await request(server.app)
      .get('/api/v1/users/me/games')
      .set(authHeader(host.accessToken));
    expect(history.body.items.map((g) => g.quizTitle)).toEqual(['Second', 'First']);
    expect(new Set(history.body.items.map((g) => g.roundId)).size).toBe(2);
  });

  it('restores an answered player and reveals only after the question closes', async () => {
    const host = await registerUser(request, server.app);
    const player = await registerUser(request, server.app);
    const quiz = await createQuiz(request, server.app, host.accessToken, { questions: [question] });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      persistent: true,
      roomTimeLimitMin: 60,
      interludeSec: 3,
    });
    const h = await connect(host),
      p = await connect(player);
    await join(h, room.code);
    await join(p, room.code);
    const start = wait(h, 'question:start');
    await emitAck(h, 'game:start');
    const q = await start;
    const p2 = await connect(player);
    const open = await join(p2, room.code);
    expect(open.currentQuestion.correctIndex).toBeUndefined();
    const ended = wait(h, 'question:end');
    await emitAck(p2, 'answer:submit', { questionId: q.question.id, selectedIndex: 1 });
    await ended;
    p.disconnect();
    p2.disconnect();
    const p3 = await connect(player);
    const restored = await join(p3, room.code);
    expect(restored.currentQuestion).toMatchObject({
      closed: true,
      correctIndex: 1,
      correctOption: 'B',
      answered: true,
    });
    expect(restored.you.answeredCurrent).toBe(true);
    expect(restored.you.selectedIndex).toBe(1);
  });

  it('keeps the question open for a disconnected player who can still return', async () => {
    const host = await registerUser(request, server.app);
    const player = await registerUser(request, server.app);
    const quiz = await createQuiz(request, server.app, host.accessToken, { questions: [question] });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      hostPlays: true,
      persistent: true,
      roomTimeLimitMin: 30,
      interludeSec: 0,
    });
    const h = await connect(host),
      p = await connect(player);
    await join(h, room.code);
    await join(p, room.code);
    const start = wait(h, 'question:start');
    await emitAck(h, 'game:start');
    const q = await start;
    const disconnected = wait(h, 'room:updated', {
      predicate: (data) => data.players.some((p) => p.userId === player.user.id && !p.connected),
    });
    p.disconnect();
    await disconnected;
    expect(
      (await emitAck(h, 'answer:submit', { questionId: q.question.id, selectedIndex: 1 })).ok,
    ).toBe(true);
    const returning = await connect(player);
    const state = await join(returning, room.code);
    expect(state.currentQuestion).toMatchObject({ closed: false, answered: false });
    expect(state.currentQuestion.correctIndex).toBeUndefined();
    const ended = wait(h, 'question:end');
    expect(
      (await emitAck(returning, 'answer:submit', { questionId: q.question.id, selectedIndex: 1 }))
        .ok,
    ).toBe(true);
    expect(await ended).toMatchObject({ correctIndex: 1 });
  });

  it('warns three minutes before expiry and extends the same room by 30 minutes', async () => {
    const host = await registerUser(request, server.app);
    const quiz = await createQuiz(request, server.app, host.accessToken, { questions: [question] });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      persistent: true,
      roomTimeLimitMin: 30,
    });
    const h = await connect(host);
    await join(h, room.code);
    const expires = new Date(Date.now() + 179000);
    const doc = await Room.findOneAndUpdate(
      { code: room.code },
      { roomExpiresAt: expires },
      { new: true },
    );
    const warning = wait(h, 'room:time_warning');
    scheduleRoomExpiry(doc);
    expect(await warning).toMatchObject({ code: room.code, warningSeconds: 180 });
    const extension = await emitAck(h, 'room:extend', { addMinutes: 30 });
    expect(extension.ok).toBe(true);
    expect(new Date(extension.data.roomExpiresAt).getTime() - expires.getTime()).toBe(
      30 * 60 * 1000,
    );
  });
});
