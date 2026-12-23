import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Answer } from '../../src/models/answer.js';
import { Message } from '../../src/models/message.js';
import { Room } from '../../src/models/room.js';
import { User } from '../../src/models/user.js';
import { activeEngineCount, clearEngines } from '../../src/game/registry.js';
import {
  activeRoomExpiryCount,
  clearRoomExpiryTimers,
  expireRoom,
  recoverRoomExpiryTimers,
} from '../../src/game/roomExpiry.js';
import { cleanupStaleLobbies, expireTimedRooms } from '../../src/services/cleanupService.js';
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
  clearRoomExpiryTimers();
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

const oneQuestion = [
  {
    text: 'Host play question?',
    options: ['No', 'Yes'],
    correctIndex: 1,
    timeLimitSec: 5,
    points: 1000,
  },
];

describe('host playing in the room', () => {
  it('lets the host create a room with hostPlays: true and play solo through results and review', async () => {
    const host = await registerUser(request, server.app, { prefix: 'playhost' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });

    const created = await createRoom(request, server.app, host.accessToken, quiz.id, {
      hostPlays: true,
      maxPlayers: 1,
      interludeSec: 0,
    });
    expect(created.room.settings).toMatchObject({ hostPlays: true, maxPlayers: 1 });

    const hostSock = await connect(host.accessToken);
    const joined = await join(hostSock, { code: created.room.code });
    expect(joined.ack).toEqual({
      ok: true,
      data: { code: created.room.code, restored: true, asHost: true, observer: false },
    });
    expect(joined.state.you).toMatchObject({
      id: host.user.id,
      username: host.username,
      isHost: true,
      isPlaying: true,
      score: 0,
    });
    expect(joined.state.players).toHaveLength(1);
    expect(joined.state.players[0].connected).toBe(true);

    const q1Promise = keep(waitForEvent(hostSock, 'question:start'));
    const finishedPromise = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 10000 }));
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);

    const q1 = await q1Promise;
    expect(
      await emitAck(hostSock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 }),
    ).toEqual({ ok: true, data: { accepted: true } });

    const finished = await finishedPromise;
    expect(finished.leaderboard).toHaveLength(1);
    expect(finished.leaderboard[0].userId).toBe(host.user.id);
    expect(finished.leaderboard[0].score).toBeGreaterThanOrEqual(500);
    expect(finished.winners[0].userId).toBe(host.user.id);

    await waitFor(async () => {
      const doc = await User.findById(host.user.id);
      return doc.stats.gamesPlayed === 1;
    });

    const hostDoc = await User.findById(host.user.id);
    expect(hostDoc.stats.gamesWon).toBe(1);

    const myReview = await request(server.app)
      .get(`/api/v1/rooms/${created.room.code}/answers/me`)
      .set(authHeader(host.accessToken));
    expect(myReview.status).toBe(200);
    expect(myReview.body.review.questions[0].isCorrect).toBe(true);

    const allAnswers = await request(server.app)
      .get(`/api/v1/rooms/${created.room.code}/answers`)
      .set(authHeader(host.accessToken));
    expect(allAnswers.status).toBe(200);
    expect(allAnswers.body.answers.questions[0].answers).toHaveLength(1);
  });

  it('supports joining with asPlayer and toggling host:play in the lobby with capacity enforcement', async () => {
    const host = await registerUser(request, server.app, { prefix: 'togglehost' });
    const p1 = await registerUser(request, server.app, { prefix: 'togglep1' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      maxPlayers: 1,
      interludeSec: 0,
    });

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);

    const hostJoined = await join(hostSock, { code: room.code, asPlayer: true });
    expect(hostJoined.ack).toMatchObject({
      ok: true,
      data: { restored: false, asHost: true, observer: false },
    });
    expect(hostJoined.state.you.isPlaying).toBe(true);

    // Host took the only slot.
    const full = await emitAck(p1Sock, 'room:join', { code: room.code });
    expect(full).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });

    // Non-host cannot toggle host:play.
    const notHost = await emitAck(hostSock, 'host:play', { playing: false });
    expect(notHost).toEqual({ ok: true, data: { playing: false, observer: true } });

    const p1Join = await join(p1Sock, { code: room.code });
    expect(p1Join.ack.ok).toBe(true);

    expect(await emitAck(p1Sock, 'host:play', { playing: true })).toMatchObject({
      ok: false,
      error: { code: 'NOT_HOST' },
    });

    // Room is now full with p1, so host cannot switch back to playing.
    expect(await emitAck(hostSock, 'host:play', { playing: true })).toMatchObject({
      ok: false,
      error: { code: 'ROOM_FULL' },
    });

    // Once active, host:play is rejected.
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);
    expect(await emitAck(hostSock, 'host:play', { playing: true })).toMatchObject({
      ok: false,
      error: { code: 'ROOM_NOT_JOINABLE' },
    });
  });

  it('keeps host playing alongside another player and counts both in answer:count and early close', async () => {
    const host = await registerUser(request, server.app, { prefix: 'dualhost' });
    const p1 = await registerUser(request, server.app, { prefix: 'dualp1' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      hostPlays: true,
      maxPlayers: 4,
      interludeSec: 0,
    });

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    await join(hostSock, { code: room.code });
    await join(p1Sock, { code: room.code });

    const counts = [];
    hostSock.on('answer:count', (payload) => counts.push(payload));

    const q1Promise = keep(waitForEvent(hostSock, 'question:start'));
    const q1EndPromise = keep(waitForEvent(hostSock, 'question:end'));
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);

    const q1 = await q1Promise;
    const startedLocal = Date.now();
    await emitAck(hostSock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 });
    await emitAck(p1Sock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 0 });

    const q1End = await q1EndPromise;
    expect(Date.now() - startedLocal).toBeLessThan(4000);
    expect(counts.at(-1)).toMatchObject({ answered: 2, total: 2 });
    expect(q1End.players).toHaveLength(2);
    expect(q1End.leaderboard[0].userId).toBe(host.user.id);
  });
});

describe('persistent rooms, time limits, extend, reopen, and stop', () => {
  it('keeps an unlimited persistent room alive across stale sweeps, host disconnect, and finished rounds until host deletes it', async () => {
    const host = await registerUser(request, server.app, { prefix: 'permhost' });
    const p1 = await registerUser(request, server.app, { prefix: 'permp1' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });
    const quiz2 = await createQuiz(request, server.app, host.accessToken, {
      title: 'Round Two Quiz',
      questions: oneQuestion,
    });

    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      roomTimeLimitMin: null,
      hostPlays: true,
      interludeSec: 0,
    });
    expect(room.persistent).toBe(true);
    expect(room.roomExpiresAt).toBeNull();
    expect(room.settings.roomTimeLimitMin).toBeNull();

    const storedInitial = await Room.findOne({ code: room.code });
    expect(storedInitial.expiresAt).toBeNull();

    // Aging with zero connected sockets must not cancel a persistent room.
    await Room.collection.updateOne(
      { code: room.code },
      { $set: { updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } },
    );
    expect(await cleanupStaleLobbies({ staleMs: 60_000 })).toMatchObject({ cancelled: 0 });
    expect((await Room.findOne({ code: room.code })).status).toBe('lobby');

    // Host disconnects past grace period: room stays open and host stays owner.
    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    await join(hostSock, { code: room.code });
    await join(p1Sock, { code: room.code });

    hostSock.disconnect();
    await sleep(2400);
    const afterDisconnect = await Room.findOne({ code: room.code });
    expect(afterDisconnect.status).toBe('lobby');
    expect(afterDisconnect.host.toString()).toBe(host.user.id);

    // Reconnect host, finish round 1, chat, then reopen with a second quiz.
    const hostSock2 = await connect(host.accessToken);
    await join(hostSock2, { code: room.code });

    const chatBefore = await emitAck(hostSock2, 'chat:send', { text: 'Round 1 start!' });
    expect(chatBefore.ok).toBe(true);

    const q1Promise = keep(waitForEvent(hostSock2, 'question:start'));
    const finishedPromise = keep(waitForEvent(hostSock2, 'game:finished', { timeoutMs: 10000 }));
    expect((await emitAck(hostSock2, 'game:start', {})).ok).toBe(true);
    const q1 = await q1Promise;
    await emitAck(hostSock2, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 });
    await emitAck(p1Sock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 });
    await finishedPromise;

    const afterFinish = await Room.findOne({ code: room.code });
    expect(afterFinish.status).toBe('finished');
    expect(afterFinish.expiresAt).toBeNull();

    // Non-host cannot reopen.
    expect(await emitAck(p1Sock, 'room:reopen', {})).toMatchObject({
      ok: false,
      error: { code: 'NOT_HOST' },
    });

    const reopenedEvent = keep(waitForEvent(p1Sock, 'room:reopened'));
    const reopenRes = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/reopen`)
      .set(authHeader(host.accessToken))
      .send({ quizId: quiz2.id });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.room).toMatchObject({
      code: room.code,
      status: 'lobby',
      quizTitle: 'Round Two Quiz',
    });
    expect(reopenRes.body.room.players.every((p) => p.score === 0)).toBe(true);
    await reopenedEvent;

    // Chat history survives reopen; old round's answers were cleared.
    expect(await Answer.countDocuments({ room: afterFinish._id })).toBe(0);
    const history = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/messages`)
      .set(authHeader(p1.accessToken));
    expect(history.status).toBe(200);
    expect(history.body.items).toHaveLength(1);
    expect(history.body.items[0].text).toBe('Round 1 start!');

    // Host stops the room over socket (works even when finished/lobby).
    const closed = waitForEvent(p1Sock, 'room:closed');
    const stopAck = await emitAck(hostSock2, 'room:stop', {});
    expect(stopAck).toEqual({ ok: true, data: { code: room.code, stopped: true } });
    expect(await closed).toMatchObject({ code: room.code, reason: 'cancelled' });
    expect(await Message.countDocuments({ room: afterFinish._id })).toBe(0);
  }, 15000);

  it('expires timed rooms without deleting them and lets the host extend time both before and after expiry', async () => {
    const host = await registerUser(request, server.app, { prefix: 'timehost' });
    const p1 = await registerUser(request, server.app, { prefix: 'timep1' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });

    const { room, invite } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      roomTimeLimitMin: 10,
      interludeSec: 0,
    });
    expect(room.persistent).toBe(true);
    expect(room.settings.roomTimeLimitMin).toBe(10);
    expect(activeRoomExpiryCount()).toBe(1);

    const initialExpiryMs = new Date(room.roomExpiresAt).getTime();
    const initialInviteMs = new Date(invite.expiresAt).getTime();
    expect(initialInviteMs).toBe(initialExpiryMs);

    // Non-host cannot extend.
    const forbidden = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/extend`)
      .set(authHeader(p1.accessToken))
      .send({ addMinutes: 15 });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('NOT_HOST');

    // Extend before expiry adds onto current roomExpiresAt and bumps invite expiry.
    const extendedBefore = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/extend`)
      .set(authHeader(host.accessToken))
      .send({ addMinutes: 15 });
    expect(extendedBefore.status).toBe(200);
    expect(extendedBefore.body.extended).toMatchObject({
      code: room.code,
      addedMinutes: 15,
      status: 'lobby',
      restoredFromExpiry: false,
    });
    expect(new Date(extendedBefore.body.extended.roomExpiresAt).getTime() - initialExpiryMs).toBe(
      15 * 60 * 1000,
    );

    const afterBeforeExtend = await Room.findOne({ code: room.code });
    expect(afterBeforeExtend.invite.expiresAt.getTime()).toBe(
      new Date(extendedBefore.body.extended.roomExpiresAt).getTime(),
    );

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    await join(hostSock, { code: room.code });
    await join(p1Sock, { code: room.code });

    // Start an active game, then expire the room time limit.
    const q1Promise = keep(waitForEvent(hostSock, 'question:start'));
    expect((await emitAck(hostSock, 'game:start', {})).ok).toBe(true);
    const q1 = await q1Promise;

    const expiredEventPromise = keep(waitForEvent(p1Sock, 'room:time_expired'));
    await Room.updateOne(
      { code: room.code },
      { $set: { roomExpiresAt: new Date(Date.now() - 1000) } },
    );
    const expiredResult = await expireTimedRooms();
    expect(expiredResult).toEqual({ scanned: 1, expired: 1 });

    const expiredEvent = await expiredEventPromise;
    expect(expiredEvent).toMatchObject({
      code: room.code,
      previousStatus: 'active',
      canExtend: true,
    });
    expect(activeEngineCount()).toBe(0);

    // Expired room blocks quiz deletion, answers, chat, and new player joins.
    const delQuiz = await request(server.app)
      .delete(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(host.accessToken));
    expect(delQuiz.status).toBe(409);
    expect(delQuiz.body.error.code).toBe('QUIZ_IN_USE');

    expect(
      await emitAck(p1Sock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 }),
    ).toMatchObject({ ok: false, error: { code: 'ROOM_TIME_EXPIRED' } });
    expect(await emitAck(p1Sock, 'chat:send', { text: 'still here?' })).toMatchObject({
      ok: false,
      error: { code: 'ROOM_TIME_EXPIRED' },
    });

    const p2 = await registerUser(request, server.app, { prefix: 'timep2' });
    const p2Sock = await connect(p2.accessToken);
    expect(await emitAck(p2Sock, 'room:join', { code: room.code })).toMatchObject({
      ok: false,
      error: { code: 'ROOM_TIME_EXPIRED' },
    });

    const previewExpired = await request(server.app).get(`/api/v1/rooms/${room.code}`);
    expect(previewExpired.body.room).toMatchObject({
      status: 'expired',
      joinable: false,
      persistent: true,
      timeExpired: true,
    });

    // Host can still extend AFTER expiry over socket; interrupted active game resets cleanly to lobby.
    const extendedAfterPromise = keep(waitForEvent(p1Sock, 'room:extended'));
    const extendAck = await emitAck(hostSock, 'room:extend', { addMinutes: 20 });
    expect(extendAck.ok).toBe(true);
    expect(extendAck.data).toMatchObject({
      code: room.code,
      addedMinutes: 20,
      status: 'lobby',
      previousStatus: 'active',
      restoredFromExpiry: true,
    });
    const newExpiryMs = new Date(extendAck.data.roomExpiresAt).getTime();
    expect(newExpiryMs - Date.now()).toBeGreaterThan(19 * 60 * 1000);
    await extendedAfterPromise;

    // Now p2 can join and players can chat again.
    expect((await join(p2Sock, { code: room.code })).ack.ok).toBe(true);
    expect((await emitAck(p2Sock, 'chat:send', { text: 'Back online!' })).ok).toBe(true);

    // Host can also delete a finished persistent room via REST.
    await Room.updateOne({ code: room.code }, { $set: { status: 'finished' } });
    const deleted = await request(server.app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(deleted.status).toBe(204);

    // Cancelled rooms cannot be extended.
    const afterCancel = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/extend`)
      .set(authHeader(host.accessToken))
      .send({ addMinutes: 10 });
    expect(afterCancel.status).toBe(409);
    expect(afterCancel.body.error.code).toBe('ROOM_NOT_EXTENDABLE');
  });

  it('recovers expiry timers and expires overdue persistent rooms on boot', async () => {
    const host = await registerUser(request, server.app, { prefix: 'bootexp' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });

    const overdue = await createRoom(request, server.app, host.accessToken, quiz.id, {
      roomTimeLimitMin: 5,
    });
    const future = await createRoom(request, server.app, host.accessToken, quiz.id, {
      roomTimeLimitMin: 30,
    });

    clearRoomExpiryTimers();
    await Room.updateOne(
      { code: overdue.room.code },
      { $set: { roomExpiresAt: new Date(Date.now() - 5000) } },
    );

    const recovered = await recoverRoomExpiryTimers();
    expect(recovered).toEqual({ scanned: 2, expired: 1, scheduled: 1 });
    expect((await Room.findOne({ code: overdue.room.code })).status).toBe('expired');
    expect((await Room.findOne({ code: future.room.code })).status).toBe('lobby');
    expect(await expireRoom((await Room.findOne({ code: future.room.code }))._id)).toBeNull();
  });

  it('rejects invalid extend payloads and extending non-persistent finished rooms', async () => {
    const host = await registerUser(request, server.app, { prefix: 'extbad' });
    const quiz = await createQuiz(request, server.app, host.accessToken);
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id);

    const bad = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/extend`)
      .set(authHeader(host.accessToken))
      .send({ addMinutes: 0 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');

    await Room.updateOne({ code: room.code }, { $set: { status: 'finished' } });
    const legacyFinished = await request(server.app)
      .post(`/api/v1/rooms/${room.code}/extend`)
      .set(authHeader(host.accessToken))
      .send({ addMinutes: 10 });
    expect(legacyFinished.status).toBe(409);
    expect(legacyFinished.body.error.code).toBe('ROOM_NOT_EXTENDABLE');
  });
});

describe('room chat', () => {
  it('broadcasts messages, enforces participant access, validates payloads, paginates history, and throttles spam', async () => {
    const host = await registerUser(request, server.app, { prefix: 'chathost' });
    const player = await registerUser(request, server.app, { prefix: 'chatp1' });
    const outsider = await registerUser(request, server.app, { prefix: 'chatout' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      questions: oneQuestion,
    });
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id);

    const hostSock = await connect(host.accessToken);
    const playerSock = await connect(player.accessToken);
    const outsiderSock = await connect(outsider.accessToken);
    await join(hostSock, { code: room.code });
    await join(playerSock, { code: room.code });

    // Outsider cannot read history or send without joining.
    const forbiddenRest = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/messages`)
      .set(authHeader(outsider.accessToken));
    expect(forbiddenRest.status).toBe(403);
    expect(forbiddenRest.body.error.code).toBe('NOT_A_PARTICIPANT');

    expect(await emitAck(outsiderSock, 'chat:send', { text: 'hi' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_IN_ROOM' },
    });

    // Validation rejects empty, oversized, and extra keys.
    expect(await emitAck(playerSock, 'chat:send', { text: '   ' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(await emitAck(playerSock, 'chat:send', { text: 'a'.repeat(501) })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(await emitAck(playerSock, 'chat:send', { text: 'ok', username: 'spoof' })).toMatchObject(
      { ok: false, error: { code: 'VALIDATION_ERROR' } },
    );

    // Observer host can send messages with isHost: true and real username.
    const receivedByPlayer = keep(waitForEvent(playerSock, 'chat:message'));
    const hostAck = await emitAck(hostSock, 'chat:send', { text: '  Welcome everyone!  ' });
    expect(hostAck.ok).toBe(true);
    expect(hostAck.data.message).toMatchObject({
      code: room.code,
      senderId: host.user.id,
      username: host.username,
      isHost: true,
      text: 'Welcome everyone!',
    });
    expect(await receivedByPlayer).toEqual(hostAck.data.message);

    // Send 5 valid messages on a fresh player socket; the 6th hits the throttle.
    const playerSpamSock = await connect(player.accessToken);
    await join(playerSpamSock, { code: room.code });
    const playerAcks = [];
    for (let i = 1; i <= 6; i += 1) {
      playerAcks.push(await emitAck(playerSpamSock, 'chat:send', { text: `msg ${i}` }));
    }
    expect(playerAcks.slice(0, 5).every((ack) => ack.ok)).toBe(true);
    expect(playerAcks[5]).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });

    // Cursor pagination over REST and socket returns chronological slices.
    const page1 = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/messages?limit=3`)
      .set(authHeader(player.accessToken));
    expect(page1.status).toBe(200);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.items.map((m) => m.text)).toEqual(['msg 3', 'msg 4', 'msg 5']);

    const page2 = await emitAck(hostSock, 'chat:history', {
      limit: 3,
      before: page1.body.nextCursor,
    });
    expect(page2.ok).toBe(true);
    expect(page2.data.hasMore).toBe(false);
    expect(page2.data.nextCursor).toBeNull();
    expect(page2.data.items.map((m) => m.text)).toEqual(['Welcome everyone!', 'msg 1', 'msg 2']);

    // Invalid cursor returns 400.
    const badCursor = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/messages?before=507f1f77bcf86cd799439011`)
      .set(authHeader(player.accessToken));
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe('INVALID_CURSOR');
  });

  it('defines indexes for messages and persistent room expiry queries', async () => {
    const messageIndexes = await Message.collection.indexes();
    expect(
      messageIndexes.some((index) => index.key?.expiresAt === 1 && index.expireAfterSeconds === 0),
    ).toBe(true);
    expect(
      messageIndexes.some(
        (index) => index.key?.room === 1 && index.key?.createdAt === -1 && index.key?._id === -1,
      ),
    ).toBe(true);

    const roomIndexes = await Room.collection.indexes();
    expect(
      roomIndexes.some(
        (index) =>
          index.key?.persistent === 1 && index.key?.status === 1 && index.key?.roomExpiresAt === 1,
      ),
    ).toBe(true);

    const hasIxScan = (explain) => {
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
      return stages.includes('IXSCAN') && !stages.includes('COLLSCAN');
    };

    const host = await registerUser(request, server.app, { prefix: 'idx' });
    const quiz = await createQuiz(request, server.app, host.accessToken);
    const { room } = await createRoom(request, server.app, host.accessToken, quiz.id, {
      roomTimeLimitMin: 10,
    });
    const stored = await Room.findOne({ code: room.code });

    const messageExplain = await Message.find({ room: stored._id })
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .explain('executionStats');
    expect(hasIxScan(messageExplain)).toBe(true);

    const expiryExplain = await Room.find({
      persistent: true,
      status: { $in: ['lobby', 'active', 'finished'] },
      roomExpiresAt: { $lte: new Date() },
    }).explain('executionStats');
    expect(hasIxScan(expiryExplain)).toBe(true);
  });
});
