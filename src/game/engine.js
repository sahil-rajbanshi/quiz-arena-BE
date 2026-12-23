import { Room } from '../models/room.js';
import { Answer } from '../models/answer.js';
import { serializeLeaderboard } from '../serializers/room.js';
import { applyGameStats } from '../services/statsService.js';
import { emitToRoom } from '../sockets/emitter.js';
import { logger } from '../utils/logger.js';
import { ANSWER_GRACE_MS, ROOM_RETENTION_MS } from './constants.js';

/**
 * Drives one active room. All authoritative state lives in MongoDB; this
 * class holds only timers. A restart can therefore rebuild an engine from the
 * persisted currentQuestion and continue the game.
 */
export class GameEngine {
  constructor(roomId, onFinished) {
    this.roomId = String(roomId);
    this.onFinished = onFinished;
    this.endTimer = null;
    this.advanceTimer = null;
    this.totalQuestions = 0;
    this.disposed = false;
  }

  clearEndTimer() {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
  }

  clearAdvanceTimer() {
    if (this.advanceTimer) {
      clearTimeout(this.advanceTimer);
      this.advanceTimer = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.clearEndTimer();
    this.clearAdvanceTimer();
  }

  async start() {
    if (this.disposed) return;
    const room = await Room.findById(this.roomId).select('+questions');
    if (!room || room.status !== 'active') return;

    this.totalQuestions = room.questions?.length ?? 0;

    if ((room.currentQuestion?.index ?? -1) >= 0) {
      return this.resume(room);
    }
    return this.startQuestion(0);
  }

  async resume(room) {
    const index = room.currentQuestion?.index ?? -1;
    if (index < 0) return this.startQuestion(0);

    if (room.currentQuestion.closed) {
      return this.scheduleAdvance(room, index);
    }

    const endsAt = room.currentQuestion.endsAt ? new Date(room.currentQuestion.endsAt) : null;
    if (!endsAt) return this.endQuestion(index);

    if (endsAt.getTime() + ANSWER_GRACE_MS <= Date.now()) {
      return this.endQuestion(index);
    }

    this.armEnd(index, endsAt);
  }

  async startQuestion(index) {
    if (this.disposed) return;
    this.clearEndTimer();
    this.clearAdvanceTimer();

    const room = await Room.findById(this.roomId).select('+questions');
    if (!room || room.status !== 'active') return;

    this.totalQuestions = room.questions?.length ?? 0;
    if (!room.questions?.length || index >= room.questions.length) {
      return this.finish();
    }

    const question = room.questions[index];
    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + question.timeLimitSec * 1000);

    const result = await Room.updateOne(
      { _id: room._id, status: 'active' },
      { $set: { currentQuestion: { index, startedAt, endsAt, closed: false } } },
    );
    if (result.modifiedCount === 0) return;

    emitToRoom(room.code, 'question:start', {
      index,
      total: room.questions.length,
      question: {
        id: question._id.toString(),
        text: question.text,
        options: question.options,
        timeLimitSec: question.timeLimitSec,
        points: question.points,
      },
      startedAt,
      endsAt,
      serverNow: new Date(),
    });

    this.armEnd(index, endsAt);
  }

  armEnd(index, endsAt) {
    this.clearEndTimer();
    const delay = Math.max(0, new Date(endsAt).getTime() - Date.now() + ANSWER_GRACE_MS);

    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      this.endQuestion(index).catch((error) => {
        logger.error({ error, roomId: this.roomId, index }, 'endQuestion timer failed');
      });
    }, delay);
  }

  /**
   * Idempotent: the guarded update lets only one caller (timer, early close or
   * boot recovery) close the question and emit the result.
   */
  async endQuestion(index) {
    if (this.disposed) return;
    this.clearEndTimer();

    const claimed = await Room.findOneAndUpdate(
      {
        _id: this.roomId,
        status: 'active',
        'currentQuestion.index': index,
        'currentQuestion.closed': false,
      },
      { $set: { 'currentQuestion.closed': true } },
      { new: true },
    );

    if (!claimed) return;

    const room = await Room.findById(this.roomId).select('+questions');
    if (!room || room.status !== 'active') return;

    const question = room.questions?.[index];
    if (!question) return;

    const answers = await Answer.find({ room: this.roomId, questionIndex: index });
    const answerByUser = new Map(answers.map((answer) => [answer.user.toString(), answer]));

    const players = room.players.map((player) => {
      const answer = answerByUser.get(player.user.toString());
      return {
        userId: player.user.toString(),
        username: player.username,
        score: player.score,
        answered: Boolean(answer),
        selectedIndex: answer?.selectedIndex ?? null,
        isCorrect: answer?.isCorrect ?? false,
        pointsAwarded: answer?.pointsAwarded ?? 0,
        responseTimeMs: answer?.responseTimeMs ?? null,
      };
    });

    emitToRoom(room.code, 'question:end', {
      index,
      total: room.questions.length,
      correctIndex: question.correctIndex,
      correctOption: question.options[question.correctIndex],
      players,
      leaderboard: serializeLeaderboard(room.players),
      serverNow: new Date(),
    });

    this.scheduleAdvance(room, index);
  }

  scheduleAdvance(room, index) {
    this.clearAdvanceTimer();
    const delay = Math.max(0, room.settings?.interludeSec ?? 0) * 1000;

    this.advanceTimer = setTimeout(() => {
      this.advanceTimer = null;
      const next = index + 1;

      if (next < (room.questions?.length ?? 0)) {
        this.startQuestion(next).catch((error) => {
          logger.error({ error, roomId: this.roomId, next }, 'startQuestion failed');
        });
      } else {
        this.finish().catch((error) => {
          logger.error({ error, roomId: this.roomId }, 'finish failed');
        });
      }
    }, delay);
  }

  async finish() {
    if (this.disposed) return;
    this.clearEndTimer();
    this.clearAdvanceTimer();

    const now = new Date();
    const meta = await Room.findById(this.roomId).select('persistent roomExpiresAt');
    const expiresAt = meta?.persistent
      ? meta.roomExpiresAt
        ? new Date(new Date(meta.roomExpiresAt).getTime() + ROOM_RETENTION_MS)
        : null
      : new Date(now.getTime() + ROOM_RETENTION_MS);

    const room = await Room.findOneAndUpdate(
      { _id: this.roomId, status: 'active' },
      {
        $set: {
          status: 'finished',
          finishedAt: now,
          'currentQuestion.closed': true,
          expiresAt,
        },
      },
      { new: true },
    ).select('+questions');

    try {
      if (room) {
        const leaderboard = serializeLeaderboard(room.players);
        const topScore = leaderboard[0]?.score ?? 0;
        const winners = topScore > 0 ? leaderboard.filter((entry) => entry.score === topScore) : [];

        emitToRoom(room.code, 'game:finished', {
          code: room.code,
          quizTitle: room.quizTitle,
          finishedAt: room.finishedAt,
          totalQuestions: room.questions?.length ?? this.totalQuestions,
          leaderboard,
          winners,
          serverNow: new Date(),
        });

        try {
          await applyGameStats(room);
        } catch (error) {
          logger.error({ error, roomId: this.roomId }, 'failed to apply game stats');
        }
      }
    } finally {
      this.dispose();
      this.onFinished?.();
    }
  }
}

export default GameEngine;
