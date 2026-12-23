import { Room } from '../models/room.js';
import mongoose from 'mongoose';
import { Quiz } from '../models/quiz.js';
import { Answer } from '../models/answer.js';
import { ApiError } from '../utils/ApiError.js';
import { calculatePoints } from '../game/scoring.js';
import { getEngine } from '../game/registry.js';
import { expireRoomIfNeeded } from '../game/roomExpiry.js';
import { ANSWER_GRACE_MS, ROOM_RETENTION_MS } from '../game/constants.js';
import { emitToRoom } from '../sockets/emitter.js';
import { joinError } from './roomService.js';
import { recoverPendingStats } from './statsService.js';
import { logger } from '../utils/logger.js';

/**
 * Host starts the game. The quiz questions are snapshotted into the room in
 * the same atomic update that flips the status, so editing the quiz afterwards
 * cannot change a live game.
 */
export async function startGame(roomId, user) {
  const room = await Room.findById(roomId).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(user.id)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can start the game');
  }
  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }
  if (room.status !== 'lobby') {
    throw ApiError.conflict('ROOM_NOT_STARTABLE', 'This room is not in the lobby');
  }
  if (room.players.length < 1) {
    throw ApiError.conflict('NOT_ENOUGH_PLAYERS', 'At least one player must join before starting');
  }

  const quiz = await Quiz.findById(room.quiz);
  if (!quiz) {
    throw ApiError.conflict('QUIZ_UNAVAILABLE', 'The quiz for this room no longer exists');
  }

  const questions = quiz.questions.map((question) => ({
    text: question.text,
    options: [...question.options],
    correctIndex: question.correctIndex,
    timeLimitSec: question.timeLimitSec,
    points: question.points,
  }));

  const now = new Date();
  const gameDurationMs =
    questions.reduce(
      (total, question) =>
        total + question.timeLimitSec * 1000 + (room.settings.interludeSec ?? 0) * 1000,
      0,
    ) +
    60 * 1000;

  const expiresAt = room.persistent
    ? room.roomExpiresAt
      ? new Date(new Date(room.roomExpiresAt).getTime() + ROOM_RETENTION_MS)
      : null
    : new Date(now.getTime() + gameDurationMs + ROOM_RETENTION_MS);

  const updated = await Room.findOneAndUpdate(
    { _id: room._id, status: 'lobby' },
    {
      $set: {
        status: 'active',
        currentRoundId: new mongoose.Types.ObjectId(),
        startedAt: now,
        finishedAt: null,
        questions,
        currentQuestion: { index: -1, closed: true },
        expiresAt,
      },
    },
    { new: true },
  ).select('+questions');

  if (!updated) {
    throw ApiError.conflict('ROOM_NOT_STARTABLE', 'This room is not in the lobby');
  }

  await Quiz.updateOne({ _id: quiz._id }, { $inc: { timesPlayed: 1 } });

  emitToRoom(updated.code, 'game:started', {
    code: updated.code,
    quizTitle: updated.quizTitle,
    totalQuestions: questions.length,
    startedAt: updated.startedAt,
    serverNow: new Date(),
  });

  await getEngine(updated._id).start();

  return {
    code: updated.code,
    totalQuestions: questions.length,
    startedAt: updated.startedAt,
  };
}

/**
 * The only way an answer enters the system. Everything is checked and timed on
 * the server; the acknowledgement never reveals correctness before
 * question:end.
 */
export async function submitAnswer(roomId, user, { questionId, selectedIndex }) {
  const room = await Room.findById(roomId).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }

  if (room.status !== 'active') {
    throw ApiError.conflict('GAME_NOT_ACTIVE', 'The game is not active');
  }

  const current = room.currentQuestion ?? {};
  if ((current.index ?? -1) < 0 || current.closed) {
    throw ApiError.conflict('QUESTION_CLOSED', 'This question is already closed');
  }

  const question = room.questions?.[current.index];
  if (!question) {
    throw ApiError.conflict('QUESTION_CLOSED', 'This question is already closed');
  }

  if (question._id.toString() !== String(questionId)) {
    throw ApiError.conflict('QUESTION_MISMATCH', 'That is not the current question');
  }

  if (
    !Number.isInteger(selectedIndex) ||
    selectedIndex < 0 ||
    selectedIndex >= question.options.length
  ) {
    throw ApiError.badRequest('INVALID_ANSWER', 'selectedIndex does not match an option');
  }

  const player = room.players.find((entry) => entry.user.toString() === String(user.id));
  if (!player) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You are not a player in this room');
  }

  const now = Date.now();
  if (!current.endsAt || now > new Date(current.endsAt).getTime() + ANSWER_GRACE_MS) {
    throw ApiError.conflict('ANSWER_TOO_LATE', 'The question has ended');
  }

  const responseTimeMs = Math.max(0, now - new Date(current.startedAt).getTime());
  const isCorrect = selectedIndex === question.correctIndex;
  const pointsAwarded = calculatePoints({
    isCorrect,
    base: question.points,
    responseTimeMs,
    timeLimitSec: question.timeLimitSec,
  });

  try {
    await Answer.create({
      room: room._id,
      user: user.id,
      questionId: question._id,
      questionIndex: current.index,
      selectedIndex,
      isCorrect,
      responseTimeMs,
      pointsAwarded,
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw ApiError.conflict('ALREADY_ANSWERED', 'You already answered this question');
    }
    throw error;
  }

  if (pointsAwarded > 0) {
    await Room.updateOne(
      { _id: room._id, 'players.user': user.id },
      { $inc: { 'players.$.score': pointsAwarded } },
    );
  }

  const [answered, answeredUsers] = await Promise.all([
    Answer.countDocuments({ room: room._id, questionIndex: current.index }),
    Answer.distinct('user', { room: room._id, questionIndex: current.index }),
  ]);

  // A disconnected player can still return before the deadline. Keep the
  // question open for every enrolled player, including those temporarily away.
  const playerIds = room.players.map((entry) => entry.user.toString());
  const answeredSet = new Set(answeredUsers.map((id) => id.toString()));
  const earlyClose = playerIds.length > 0 && playerIds.every((id) => answeredSet.has(id));

  emitToRoom(room.code, 'answer:count', {
    questionId: question._id.toString(),
    index: current.index,
    answered,
    total: playerIds.length,
  });

  return {
    accepted: true,
    earlyClose,
    questionIndex: current.index,
  };
}

/**
 * Rebuild timers for every active room on boot and apply any stats that a
 * crash interrupted. A restart does not kill a game.
 */
export async function recoverGames() {
  const rooms = await Room.find({ status: 'active' }).select('+questions');
  let resumed = 0;

  for (const room of rooms) {
    try {
      await getEngine(room._id).start();
      resumed += 1;
    } catch (error) {
      logger.error({ error, roomId: room._id.toString() }, 'failed to recover active game');
    }
  }

  const statsApplied = await recoverPendingStats();
  return { activeRooms: rooms.length, resumed, statsApplied };
}
