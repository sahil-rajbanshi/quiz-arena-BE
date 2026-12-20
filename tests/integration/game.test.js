import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Answer } from '../../src/models/answer.js';
import { Quiz } from '../../src/models/quiz.js';
import { Room } from '../../src/models/room.js';
import { User } from '../../src/models/user.js';
import { clearEngines } from '../../src/game/registry.js';
import { calculatePoints } from '../../src/game/scoring.js';
import { recoverGames } from '../../src/services/gameService.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { authHeader, createQuiz, createRoom, registerUser } from '../helpers/fixtures.js';
import { startTestServer } from '../helpers/server.js';
import { closeSockets, connectSocket, emitAck, waitFor, waitForEvent } from '../helpers/socket.js';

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

const gameQuestions = [
  {
    text: 'Q1: What is 2 + 2?',
    options: ['3', '4', '5', '6'],
    correctIndex: 1,
    timeLimitSec: 5,
    points: 1000,
  },
  {
    text: 'Q2: Capital of France?',
    options: ['Berlin', 'Madrid', 'Paris'],
    correctIndex: 2,
    timeLimitSec: 5,
    points: 1000,
  },
  {
    text: 'Q3: Largest planet?',
    options: ['Mars', 'Jupiter', 'Venus'],
    correctIndex: 1,
    timeLimitSec: 5,
    points: 1000,
  },
];

async function createGameFixture({ questions = gameQuestions, players = 3 } = {}) {
  const host = await registerUser(request, server.app, { prefix: 'host' });
  const quiz = await createQuiz(request, server.app, host.accessToken, {
    title: 'Live Quiz',
    visibility: 'public',
    questions,
  });
  const created = await createRoom(request, server.app, host.accessToken, quiz.id, {
    maxPlayers: 5,
    interludeSec: 0,
  });

  const hostSock = await connect(host.accessToken);
  const hostJoin = await join(hostSock, { code: created.room.code });
  expect(hostJoin.ack).toMatchObject({ ok: true, data: { asHost: true, observer: true } });

  const playerAccounts = [];
  const playerSockets = [];
  for (let i = 0; i < players; i += 1) {
    const account = await registerUser(request, server.app, { prefix: `player${i}` });
    const socket = await connect(account.accessToken);
    const joined = await join(socket, { code: created.room.code });
    expect(joined.ack).toMatchObject({ ok: true, data: { asHost: false } });
    playerAccounts.push(account);
    playerSockets.push(socket);
  }

  return {
    host,
    quiz,
    room: created.room,
    hostSock,
    players: playerAccounts,
    playerSockets,
  };
}

describe('a full game with three players', () => {
  it('runs three questions to the final leaderboard with correct scoring, stats and reviews', async () => {
    const { host, quiz, room, hostSock, players, playerSockets } = await createGameFixture();
    const [a, b, c] = players;
    const [aSock, bSock, cSock] = playerSockets;

    // A non-host cannot start.
    const notHost = await emitAck(aSock, 'game:start', {});
    expect(notHost).toMatchObject({ ok: false, error: { code: 'NOT_HOST' } });

    const questionStarts = [0, 1, 2].map((index) =>
      keep(
        waitForEvent(hostSock, 'question:start', {
          predicate: (p) => p.index === index,
          timeoutMs: 20000,
        }),
      ),
    );
    const questionEnds = [0, 1, 2].map((index) =>
      keep(
        waitForEvent(hostSock, 'question:end', {
          predicate: (p) => p.index === index,
          timeoutMs: 20000,
        }),
      ),
    );
    const finishedPromise = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 25000 }));
    const gameStartedPromise = keep(waitForEvent(hostSock, 'game:started'));
    const playerQuestionStart = keep(
      waitForEvent(aSock, 'question:start', { predicate: (p) => p.index === 0 }),
    );

    const counts = [];
    hostSock.on('answer:count', (payload) => counts.push(payload));

    const startAck = await emitAck(hostSock, 'game:start', {});
    expect(startAck).toMatchObject({ ok: true, data: { code: room.code, totalQuestions: 3 } });

    const gameStarted = await gameStartedPromise;
    expect(gameStarted).toMatchObject({
      code: room.code,
      quizTitle: 'Live Quiz',
      totalQuestions: 3,
    });
    expect(JSON.stringify(gameStarted)).not.toContain('correctIndex');

    // ---- Question 1: everybody answers correctly, so it closes early ----
    const q1Start = await questionStarts[0];
    const q1StartLocal = Date.now();
    expect(await playerQuestionStart).toEqual(q1Start);

    expect(q1Start).toMatchObject({
      index: 0,
      total: 3,
      question: {
        text: 'Q1: What is 2 + 2?',
        options: ['3', '4', '5', '6'],
        timeLimitSec: 5,
        points: 1000,
      },
    });
    expect(q1Start.question.id).toMatch(/^[a-f0-9]{24}$/);
    expect(q1Start.question).not.toHaveProperty('correctIndex');
    expect(JSON.stringify(q1Start)).not.toContain('correctIndex');
    expect(new Date(q1Start.endsAt).getTime() - new Date(q1Start.startedAt).getTime()).toBe(5000);

    // Editing the quiz after the start must not touch the live game.
    const edited = await request(server.app)
      .patch(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(host.accessToken))
      .send({
        title: 'Edited after start',
        questions: [{ text: 'Edited question?', options: ['A', 'B'], correctIndex: 0 }],
      });
    expect(edited.status).toBe(200);

    const q1Answers = await Promise.all(
      [aSock, bSock, cSock].map((socket) =>
        emitAck(socket, 'answer:submit', { questionId: q1Start.question.id, selectedIndex: 1 }),
      ),
    );
    for (const ack of q1Answers) {
      expect(ack).toEqual({ ok: true, data: { accepted: true } });
      expect(JSON.stringify(ack)).not.toContain('isCorrect');
    }

    const q1End = await questionEnds[0];
    expect(Date.now() - q1StartLocal).toBeLessThan(4000); // early close, not the 5s deadline
    expect(q1End).toMatchObject({ index: 0, total: 3, correctIndex: 1, correctOption: '4' });
    expect(q1End.players).toHaveLength(3);
    for (const player of q1End.players) {
      expect(player).toMatchObject({ answered: true, isCorrect: true, selectedIndex: 1 });
      expect(player.pointsAwarded).toBeGreaterThanOrEqual(500);
      expect(player.pointsAwarded).toBeLessThanOrEqual(1000);
    }
    const q1Counts = counts.filter((entry) => entry.index === 0);
    expect(q1Counts.length).toBeGreaterThan(0);
    expect(q1Counts.at(-1)).toMatchObject({ answered: 3, total: 3 });

    // ---- Question 2: A correct, B wrong, C times out ----
    const q2Start = await questionStarts[1];
    const q2StartLocal = Date.now();
    expect(q2Start.question.text).toBe('Q2: Capital of France?'); // snapshot survived the edit
    expect(q2Start.index).toBe(1);

    const aFirst = await emitAck(aSock, 'answer:submit', {
      questionId: q2Start.question.id,
      selectedIndex: 2,
    });
    expect(aFirst).toEqual({ ok: true, data: { accepted: true } });

    const aDuplicate = await emitAck(aSock, 'answer:submit', {
      questionId: q2Start.question.id,
      selectedIndex: 2,
    });
    expect(aDuplicate).toMatchObject({ ok: false, error: { code: 'ALREADY_ANSWERED' } });

    const bOutOfRange = await emitAck(bSock, 'answer:submit', {
      questionId: q2Start.question.id,
      selectedIndex: 3,
    });
    expect(bOutOfRange).toMatchObject({ ok: false, error: { code: 'INVALID_ANSWER' } });

    const bWrong = await emitAck(bSock, 'answer:submit', {
      questionId: q2Start.question.id,
      selectedIndex: 0,
    });
    expect(bWrong).toEqual({ ok: true, data: { accepted: true } });

    const q2End = await questionEnds[1];
    expect(Date.now() - q2StartLocal).toBeGreaterThanOrEqual(4900);
    expect(q2End).toMatchObject({ index: 1, correctIndex: 2, correctOption: 'Paris' });

    const q2ByUser = new Map(q2End.players.map((player) => [player.userId, player]));
    expect(q2ByUser.get(a.user.id)).toMatchObject({
      answered: true,
      isCorrect: true,
      selectedIndex: 2,
    });
    expect(q2ByUser.get(a.user.id).pointsAwarded).toBeGreaterThanOrEqual(500);
    expect(q2ByUser.get(b.user.id)).toMatchObject({
      answered: true,
      isCorrect: false,
      selectedIndex: 0,
      pointsAwarded: 0,
    });
    expect(q2ByUser.get(c.user.id)).toMatchObject({
      answered: false,
      isCorrect: false,
      selectedIndex: null,
      pointsAwarded: 0,
    });

    // C's late answer to Q2 is rejected once the question is over.
    const cLate = await emitAck(cSock, 'answer:submit', {
      questionId: q2Start.question.id,
      selectedIndex: 2,
    });
    expect(cLate.ok).toBe(false);
    expect(['QUESTION_CLOSED', 'QUESTION_MISMATCH']).toContain(cLate.error.code);

    // ---- Question 3: everybody answers correctly again ----
    const q3Start = await questionStarts[2];
    expect(q3Start.question.text).toBe('Q3: Largest planet?');

    const q3Answers = await Promise.all(
      [aSock, bSock, cSock].map((socket) =>
        emitAck(socket, 'answer:submit', { questionId: q3Start.question.id, selectedIndex: 1 }),
      ),
    );
    for (const ack of q3Answers) expect(ack.ok).toBe(true);

    const q3End = await questionEnds[2];
    expect(q3End).toMatchObject({ index: 2, correctIndex: 1, correctOption: 'Jupiter' });

    const finished = await finishedPromise;
    expect(finished).toMatchObject({
      code: room.code,
      quizTitle: 'Live Quiz',
      totalQuestions: 3,
    });
    expect(finished.leaderboard).toHaveLength(3);

    // A answered all three correctly and must finish first.
    expect(finished.leaderboard[0].userId).toBe(a.user.id);
    expect(finished.leaderboard[0].rank).toBe(1);
    expect(finished.winners).toHaveLength(1);
    expect(finished.winners[0].userId).toBe(a.user.id);

    // Scores are exactly the sum of the stored, server-timed answers.
    const roomDoc = await Room.findOne({ code: room.code }).select('+questions');
    expect(roomDoc.status).toBe('finished');
    expect(roomDoc.questions).toHaveLength(3);
    expect(roomDoc.questions[1].text).toBe('Q2: Capital of France?');

    const storedAnswers = await Answer.find({ room: roomDoc._id });
    expect(storedAnswers).toHaveLength(8); // 3 + 2 + 3

    const sums = new Map();
    for (const answer of storedAnswers) {
      const question = gameQuestions[answer.questionIndex];
      const expectedIsCorrect = answer.selectedIndex === question.correctIndex;
      expect(answer.isCorrect).toBe(expectedIsCorrect);
      expect(answer.pointsAwarded).toBe(
        calculatePoints({
          isCorrect: expectedIsCorrect,
          base: question.points,
          responseTimeMs: answer.responseTimeMs,
          timeLimitSec: question.timeLimitSec,
        }),
      );
      expect(answer.responseTimeMs).toBeGreaterThanOrEqual(0);
      sums.set(
        answer.user.toString(),
        (sums.get(answer.user.toString()) ?? 0) + answer.pointsAwarded,
      );
    }

    for (const entry of finished.leaderboard) {
      expect(entry.score).toBe(sums.get(entry.userId) ?? 0);
    }
    for (let i = 1; i < finished.leaderboard.length; i += 1) {
      expect(finished.leaderboard[i - 1].score).toBeGreaterThanOrEqual(
        finished.leaderboard[i].score,
      );
    }

    const scoreOf = (userId) => finished.leaderboard.find((entry) => entry.userId === userId).score;

    // Quiz play counter and user stats, applied exactly once.
    await waitFor(async () => {
      const refreshed = await Room.findOne({ code: room.code });
      return Boolean(refreshed.statsAppliedAt);
    });

    const quizAfter = await Quiz.findById(quiz.id);
    expect(quizAfter.timesPlayed).toBe(1);

    const [aDoc, bDoc, cDoc, hostDoc] = await Promise.all([
      User.findById(a.user.id),
      User.findById(b.user.id),
      User.findById(c.user.id),
      User.findById(host.user.id),
    ]);
    expect(aDoc.stats).toMatchObject({
      gamesPlayed: 1,
      gamesWon: 1,
      totalScore: scoreOf(a.user.id),
    });
    expect(bDoc.stats).toMatchObject({
      gamesPlayed: 1,
      gamesWon: 0,
      totalScore: scoreOf(b.user.id),
    });
    expect(cDoc.stats).toMatchObject({
      gamesPlayed: 1,
      gamesWon: 0,
      totalScore: scoreOf(c.user.id),
    });
    expect(hostDoc.stats.gamesPlayed).toBe(0);

    // ---- Results and review endpoints ----
    const resultsResponse = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/results`)
      .set(authHeader(a.accessToken));
    expect(resultsResponse.status).toBe(200);
    expect(resultsResponse.body.results.leaderboard).toEqual(finished.leaderboard);
    expect(resultsResponse.body.results.totalQuestions).toBe(3);

    const outsider = await registerUser(request, server.app, { prefix: 'outsider' });
    const forbiddenResults = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/results`)
      .set(authHeader(outsider.accessToken));
    expect(forbiddenResults.status).toBe(403);
    expect(forbiddenResults.body.error.code).toBe('NOT_A_PARTICIPANT');

    const bReview = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/answers/me`)
      .set(authHeader(b.accessToken));
    expect(bReview.status).toBe(200);
    expect(bReview.body.review).toMatchObject({ code: room.code, score: scoreOf(b.user.id) });
    expect(bReview.body.review.questions).toHaveLength(3);
    expect(bReview.body.review.questions[1]).toMatchObject({
      text: 'Q2: Capital of France?',
      correctIndex: 2,
      selectedIndex: 0,
      isCorrect: false,
      pointsAwarded: 0,
    });
    expect(bReview.body.review.questions[0].isCorrect).toBe(true);

    const cReview = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/answers/me`)
      .set(authHeader(c.accessToken));
    expect(cReview.status).toBe(200);
    expect(cReview.body.review.questions[1]).toMatchObject({
      selectedIndex: null,
      isCorrect: false,
      pointsAwarded: 0,
      responseTimeMs: null,
    });

    const hostReview = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/answers/me`)
      .set(authHeader(host.accessToken));
    expect(hostReview.status).toBe(403);
    expect(hostReview.body.error.code).toBe('NOT_A_PARTICIPANT');

    const allAnswers = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/answers`)
      .set(authHeader(host.accessToken));
    expect(allAnswers.status).toBe(200);
    expect(allAnswers.body.answers.questions[1].answers).toHaveLength(2);
    expect(
      allAnswers.body.answers.questions[1].answers.map((entry) => entry.username).sort(),
    ).toEqual([a.username, b.username].sort());

    const notHostAnswers = await request(server.app)
      .get(`/api/v1/rooms/${room.code}/answers`)
      .set(authHeader(a.accessToken));
    expect(notHostAnswers.status).toBe(403);
    expect(notHostAnswers.body.error.code).toBe('NOT_HOST');

    // ---- Game history ----
    const history = await request(server.app)
      .get('/api/v1/users/me/games')
      .set(authHeader(a.accessToken));
    expect(history.status).toBe(200);
    expect(history.body.total).toBe(1);
    expect(history.body.items[0]).toMatchObject({
      code: room.code,
      quizTitle: 'Live Quiz',
      rank: 1,
      score: scoreOf(a.user.id),
      totalPlayers: 3,
    });
  }, 30000);
});

describe('game integrity', () => {
  it('requires at least one player to start', async () => {
    const host = await registerUser(request, server.app, { prefix: 'solo' });
    const quiz = await createQuiz(request, server.app, host.accessToken, {
      visibility: 'public',
      questions: gameQuestions.slice(0, 1),
    });
    const created = await createRoom(request, server.app, host.accessToken, quiz.id, {
      interludeSec: 0,
    });

    const hostSock = await connect(host.accessToken);
    await join(hostSock, { code: created.room.code });

    const ack = await emitAck(hostSock, 'game:start', {});
    expect(ack).toMatchObject({ ok: false, error: { code: 'NOT_ENOUGH_PLAYERS' } });
  });

  it('rejects early review access and every invalid answer path', async () => {
    const quiz = [
      {
        text: 'Two options?',
        options: ['Yes', 'No'],
        correctIndex: 0,
        timeLimitSec: 5,
        points: 1000,
      },
    ];
    const { host, room, hostSock, players, playerSockets } = await createGameFixture({
      questions: quiz,
      players: 1,
    });
    const [player] = players;
    const [playerSock] = playerSockets;

    // A non-host cannot start.
    expect(await emitAck(playerSock, 'game:start', {})).toMatchObject({
      ok: false,
      error: { code: 'NOT_HOST' },
    });

    const startWaiter = keep(
      waitForEvent(hostSock, 'question:start', { predicate: (p) => p.index === 0 }),
    );
    const startAck = await emitAck(hostSock, 'game:start', {});
    expect(startAck.ok).toBe(true);
    const q1 = await startWaiter;

    // Review endpoints stay closed while the game is active.
    for (const [path, token] of [
      [`/api/v1/rooms/${room.code}/results`, player.accessToken],
      [`/api/v1/rooms/${room.code}/answers/me`, player.accessToken],
      [`/api/v1/rooms/${room.code}/answers`, host.accessToken],
    ]) {
      const response = await request(server.app).get(path).set(authHeader(token));
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('GAME_NOT_FINISHED');
    }

    const wrongQuestion = await emitAck(playerSock, 'answer:submit', {
      questionId: '507f1f77bcf86cd799439011',
      selectedIndex: 0,
    });
    expect(wrongQuestion).toMatchObject({ ok: false, error: { code: 'QUESTION_MISMATCH' } });

    const outOfRange = await emitAck(playerSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 3,
    });
    expect(outOfRange).toMatchObject({ ok: false, error: { code: 'INVALID_ANSWER' } });

    const malformed = await emitAck(playerSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 'first',
    });
    expect(malformed).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });

    // The host is an observer, not a player.
    const hostAnswer = await emitAck(hostSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 0,
    });
    expect(hostAnswer).toMatchObject({ ok: false, error: { code: 'NOT_A_PARTICIPANT' } });

    // Deadline passed: reject with ANSWER_TOO_LATE.
    await Room.updateOne(
      { code: room.code },
      { $set: { 'currentQuestion.endsAt': new Date(Date.now() - 2000) } },
    );
    const tooLate = await emitAck(playerSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 0,
    });
    expect(tooLate).toMatchObject({ ok: false, error: { code: 'ANSWER_TOO_LATE' } });

    // Closed question: reject with QUESTION_CLOSED.
    await Room.updateOne(
      { code: room.code },
      {
        $set: {
          'currentQuestion.closed': true,
          'currentQuestion.endsAt': new Date(Date.now() + 5000),
        },
      },
    );
    const closed = await emitAck(playerSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 0,
    });
    expect(closed).toMatchObject({ ok: false, error: { code: 'QUESTION_CLOSED' } });

    const stored = await Answer.countDocuments({
      room: (await Room.findOne({ code: room.code }))._id,
    });
    expect(stored).toBe(0);
  });
});

describe('reconnect during a game', () => {
  it('restores the player with the open question and lets them answer in time', async () => {
    const questions = [
      {
        text: 'Reconnect question?',
        options: ['A', 'B', 'C'],
        correctIndex: 1,
        timeLimitSec: 5,
        points: 1000,
      },
    ];
    const { room, hostSock, players, playerSockets } = await createGameFixture({
      questions,
      players: 2,
    });
    const [a, b] = players;
    const [aSock, bSock] = playerSockets;

    const q1Waiter = keep(
      waitForEvent(hostSock, 'question:start', { predicate: (p) => p.index === 0 }),
    );
    await emitAck(hostSock, 'game:start', {});
    const q1 = await q1Waiter;

    // A answers, then reconnects and must not see the question as open.
    expect(
      await emitAck(aSock, 'answer:submit', { questionId: q1.question.id, selectedIndex: 1 }),
    ).toEqual({ ok: true, data: { accepted: true } });

    const aAgain = await connect(a.accessToken);
    const aRejoin = await join(aAgain, { code: room.code });
    expect(aRejoin.ack).toMatchObject({ ok: true, data: { restored: true } });
    expect(aRejoin.state.status).toBe('active');
    expect(aRejoin.state.currentQuestion).toMatchObject({
      id: q1.question.id,
      index: 0,
      answered: true,
    });
    expect(aRejoin.state.you.answeredCurrent).toBe(true);
    expect(JSON.stringify(aRejoin.state)).not.toContain('correctIndex');

    const aRepeat = await emitAck(aAgain, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 1,
    });
    expect(aRepeat).toMatchObject({ ok: false, error: { code: 'ALREADY_ANSWERED' } });

    // B drops and reconnects while the question is still open.
    const bDisconnected = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) =>
          update.players.some((entry) => entry.userId === b.user.id && entry.connected === false),
      }),
    );
    bSock.disconnect();
    await bDisconnected;

    const bAgain = await connect(b.accessToken);
    const bRejoin = await join(bAgain, { code: room.code });
    expect(bRejoin.ack).toMatchObject({ ok: true, data: { restored: true } });
    expect(bRejoin.state.status).toBe('active');
    expect(bRejoin.state.currentQuestion).toMatchObject({
      id: q1.question.id,
      text: 'Reconnect question?',
      options: ['A', 'B', 'C'],
      index: 0,
      closed: false,
      answered: false,
    });
    expect(bRejoin.state.you.answeredCurrent).toBe(false);
    expect(JSON.stringify(bRejoin.state)).not.toContain('correctIndex');

    const remainingMs = new Date(bRejoin.state.currentQuestion.endsAt).getTime() - Date.now();
    expect(remainingMs).toBeGreaterThan(0);

    const finishedWaiter = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 10000 }));
    const bAnswer = await emitAck(bAgain, 'answer:submit', {
      questionId: bRejoin.state.currentQuestion.id,
      selectedIndex: 1,
    });
    expect(bAnswer).toEqual({ ok: true, data: { accepted: true } });

    const finished = await finishedWaiter;
    expect(finished.leaderboard).toHaveLength(2);
    const bEntry = finished.leaderboard.find((entry) => entry.userId === b.user.id);
    expect(bEntry.score).toBeGreaterThanOrEqual(500);

    const roomDoc = await Room.findOne({ code: room.code });
    expect(roomDoc.status).toBe('finished');
    expect(await Answer.countDocuments({ room: roomDoc._id })).toBe(2);
  });
});

describe('boot-time recovery', () => {
  it('re-arms an open question after a simulated restart', async () => {
    const questions = [
      {
        text: 'Recovered?',
        options: ['Yes', 'No'],
        correctIndex: 0,
        timeLimitSec: 5,
        points: 1000,
      },
    ];
    const { hostSock, players, playerSockets } = await createGameFixture({
      questions,
      players: 1,
    });
    const [player] = players;
    const [playerSock] = playerSockets;

    const q1Waiter = keep(
      waitForEvent(hostSock, 'question:start', { predicate: (p) => p.index === 0 }),
    );
    await emitAck(hostSock, 'game:start', {});
    const q1 = await q1Waiter;

    // Simulate the process dying: all in-memory timers disappear.
    clearEngines();
    const recovery = await recoverGames();
    expect(recovery.activeRooms).toBe(1);
    expect(recovery.resumed).toBe(1);

    const finishedWaiter = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 10000 }));
    const ack = await emitAck(playerSock, 'answer:submit', {
      questionId: q1.question.id,
      selectedIndex: 0,
    });
    expect(ack).toEqual({ ok: true, data: { accepted: true } });

    const finished = await finishedWaiter;
    expect(finished.leaderboard[0].score).toBeGreaterThanOrEqual(500);
    expect(finished.winners[0].userId).toBe(player.user.id);
  });

  it('closes an overdue question on boot and finishes the game', async () => {
    const questions = [
      { text: 'Overdue?', options: ['Yes', 'No'], correctIndex: 1, timeLimitSec: 5, points: 1000 },
    ];
    const { room, hostSock, players } = await createGameFixture({ questions, players: 1 });
    const [player] = players;

    const q1Waiter = keep(
      waitForEvent(hostSock, 'question:start', { predicate: (p) => p.index === 0 }),
    );
    await emitAck(hostSock, 'game:start', {});
    await q1Waiter;

    await Room.updateOne(
      { code: room.code },
      {
        $set: {
          'currentQuestion.startedAt': new Date(Date.now() - 7000),
          'currentQuestion.endsAt': new Date(Date.now() - 2000),
        },
      },
    );

    clearEngines();

    const endWaiter = keep(
      waitForEvent(hostSock, 'question:end', { predicate: (p) => p.index === 0, timeoutMs: 10000 }),
    );
    const finishedWaiter = keep(waitForEvent(hostSock, 'game:finished', { timeoutMs: 10000 }));

    const recovery = await recoverGames();
    expect(recovery.activeRooms).toBe(1);

    const questionEnd = await endWaiter;
    expect(questionEnd).toMatchObject({ index: 0, correctIndex: 1, correctOption: 'No' });

    const finished = await finishedWaiter;
    expect(finished.leaderboard).toHaveLength(1);
    expect(finished.leaderboard[0].score).toBe(0);
    expect(finished.winners).toEqual([]);

    await waitFor(async () => {
      const user = await User.findById(player.user.id);
      return user.stats.gamesPlayed === 1;
    });
    const user = await User.findById(player.user.id);
    expect(user.stats).toMatchObject({ gamesPlayed: 1, gamesWon: 0, totalScore: 0 });
  });
});
