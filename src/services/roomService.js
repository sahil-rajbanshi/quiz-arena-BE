import { Room } from '../models/room.js';
import { User } from '../models/user.js';
import { Answer } from '../models/answer.js';
import { ApiError } from '../utils/ApiError.js';
import { config } from '../config/env.js';
import { createWithUniqueCode } from '../utils/roomCode.js';
import {
  buildInviteLink,
  compareInviteToken,
  generateInviteToken,
  inviteExpiry,
} from '../utils/inviteToken.js';
import {
  serializeLeaderboard,
  serializeRoomPreview,
  serializeRoomState,
  serializeResults,
} from '../serializers/room.js';
import { getQuizForRoom } from './quizService.js';
import { LOBBY_RETENTION_MS } from '../game/constants.js';

const DEFAULT_MAX_PLAYERS = 20;
const DEFAULT_INTERLUDE_SEC = 5;

function normalizeCode(code) {
  return String(code).toUpperCase();
}

const JOIN_ERRORS = {
  ROOM_NOT_FOUND: [404, 'Room not found'],
  ROOM_NOT_JOINABLE: [409, 'This room is no longer accepting players'],
  ROOM_FULL: [409, 'This room is full'],
  INVITE_EXPIRED: [403, 'This invite link has expired'],
  INVITE_INVALID: [403, 'This invite link is not valid'],
};

export function joinError(code) {
  const [status, message] = JOIN_ERRORS[code] ?? [400, 'Cannot join this room'];
  return new ApiError(status, code, message);
}

/**
 * Invite status for a room, from the caller's point of view.
 * `none` means no token was supplied, which is fine in open mode.
 */
export function checkInvite(room, token) {
  if (token === undefined || token === null) return 'none';
  if (!room.invite?.token || !room.invite?.expiresAt) return 'invalid';
  if (!compareInviteToken(room.invite.token, String(token))) return 'invalid';
  if (new Date(room.invite.expiresAt).getTime() <= Date.now()) return 'expired';
  return 'valid';
}

/**
 * Single join rule shared by the REST preview and the socket join. Returns a
 * typed result instead of throwing so the preview can report a status without
 * treating "full" as an error.
 */
export function checkJoin(room, token) {
  if (!room) return { ok: false, code: 'ROOM_NOT_FOUND' };
  if (room.status !== 'lobby') return { ok: false, code: 'ROOM_NOT_JOINABLE' };
  if ((room.players?.length ?? 0) >= (room.settings?.maxPlayers ?? 0)) {
    return { ok: false, code: 'ROOM_FULL' };
  }

  const invite = checkInvite(room, token);
  if (invite === 'invalid') return { ok: false, code: 'INVITE_INVALID' };
  if (invite === 'expired') return { ok: false, code: 'INVITE_EXPIRED' };
  return { ok: true };
}

export async function createRoom(userId, input) {
  const quiz = await getQuizForRoom(input.quizId, userId);

  const ttlMin = input.inviteTtlMin ?? config.inviteTtlMinDefault;
  if (ttlMin < 5 || ttlMin > config.inviteTtlMinMax) {
    throw ApiError.badRequest(
      'INVALID_INVITE_TTL',
      `inviteTtlMin must be between 5 and ${config.inviteTtlMinMax}`,
    );
  }

  const now = new Date();
  const token = generateInviteToken();
  const expiresAt = inviteExpiry(ttlMin, now);

  const room = await createWithUniqueCode(async (code) =>
    Room.create({
      code,
      host: userId,
      quiz: quiz._id,
      quizTitle: quiz.title,
      status: 'lobby',
      invite: { token, expiresAt, createdAt: now },
      settings: {
        maxPlayers: input.maxPlayers ?? DEFAULT_MAX_PLAYERS,
        interludeSec: input.interludeSec ?? DEFAULT_INTERLUDE_SEC,
        inviteTtlMin: ttlMin,
      },
      players: [],
      expiresAt: new Date(expiresAt.getTime() + LOBBY_RETENTION_MS),
    }),
  );

  return {
    room: {
      code: room.code,
      status: room.status,
      quizId: room.quiz.toString(),
      quizTitle: room.quizTitle,
      hostId: room.host.toString(),
      settings: {
        maxPlayers: room.settings.maxPlayers,
        interludeSec: room.settings.interludeSec,
        inviteTtlMin: room.settings.inviteTtlMin,
      },
    },
    invite: {
      link: buildInviteLink(room.code, token),
      expiresAt,
      ttlMin,
    },
  };
}

export async function getRoomPreview(code, token) {
  const room = await Room.findOne({ code: normalizeCode(code) })
    .select('+invite.token')
    .populate('host', 'username')
    .populate('quiz', 'title category');

  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  const inviteStatus = token === undefined ? 'none' : checkInvite(room, token);
  return serializeRoomPreview(room, inviteStatus);
}

export async function getInvite(code, userId) {
  const room = await Room.findOne({ code: normalizeCode(code) }).select('+invite.token');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can see the invite');
  }
  if (!room.invite?.token) {
    throw ApiError.notFound('INVITE_NOT_FOUND', 'This room has no invite');
  }

  const expired = !room.invite.expiresAt || new Date(room.invite.expiresAt) <= new Date();

  return {
    link: buildInviteLink(room.code, room.invite.token),
    expiresAt: room.invite.expiresAt,
    expired,
    joinable: room.status === 'lobby' && !expired,
    status: room.status,
  };
}

export async function renewInvite(code, userId) {
  const room = await Room.findOne({ code: normalizeCode(code) }).select('+invite.token');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can renew the invite');
  }
  if (room.status !== 'lobby') {
    throw ApiError.conflict('ROOM_NOT_JOINABLE', 'Invites can only be renewed in the lobby');
  }

  const now = new Date();
  const ttlMin = room.settings?.inviteTtlMin ?? config.inviteTtlMinDefault;
  const token = generateInviteToken();
  const expiresAt = inviteExpiry(ttlMin, now);

  room.invite = { token, expiresAt, createdAt: now };
  room.expiresAt = new Date(expiresAt.getTime() + LOBBY_RETENTION_MS);
  await room.save();

  return {
    link: buildInviteLink(room.code, token),
    expiresAt,
    ttlMin,
  };
}

export async function cancelRoom(code, userId) {
  const room = await Room.findOne({ code: normalizeCode(code) });
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can cancel the room');
  }
  if (room.status === 'finished' || room.status === 'cancelled') {
    throw ApiError.conflict('ROOM_NOT_CANCELLABLE', 'This room cannot be cancelled');
  }

  room.status = 'cancelled';
  await room.save();
  // A cancelled game is abandoned: its answers must not linger for reviews.
  await Answer.deleteMany({ room: room._id });
  return room;
}

async function loadRoomWithSecrets(code) {
  return Room.findOne({ code: normalizeCode(code) }).select('+invite.token +questions');
}

/**
 * Join the realtime channel. Existing players are restored without consuming
 * a slot; the host may join as an observer to receive game events without
 * appearing on the leaderboard.
 */
export async function joinRoom(code, user, token) {
  const account = await User.findById(user.id).select('username');
  if (!account) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');

  const room = await loadRoomWithSecrets(code);
  if (!room) throw joinError('ROOM_NOT_FOUND');
  if (room.status === 'cancelled') throw joinError('ROOM_NOT_JOINABLE');

  const isHost = room.host.toString() === String(user.id);
  const existing = room.players.find((player) => player.user.toString() === String(user.id));

  if (existing) {
    if (room.status === 'finished') throw joinError('ROOM_NOT_JOINABLE');
    if (!existing.connected) {
      await Room.updateOne(
        { _id: room._id, 'players.user': user.id },
        { $set: { 'players.$.connected': true } },
      );
    }
    return { room, restored: true, asHost: isHost, observer: false };
  }

  if (isHost) {
    if (room.status === 'finished') throw joinError('ROOM_NOT_JOINABLE');
    return { room, restored: true, asHost: true, observer: true };
  }

  const check = checkJoin(room, token);
  if (!check.ok) throw joinError(check.code);

  const result = await Room.updateOne(
    {
      _id: room._id,
      status: 'lobby',
      'players.user': { $ne: account._id },
      $expr: { $lt: [{ $size: '$players' }, '$settings.maxPlayers'] },
    },
    {
      $push: {
        players: {
          user: account._id,
          username: account.username,
          score: 0,
          connected: true,
          joinedAt: new Date(),
        },
      },
    },
  );

  if (result.modifiedCount === 0) {
    const current = await loadRoomWithSecrets(code);
    if (!current) throw joinError('ROOM_NOT_FOUND');

    const racedPlayer = current.players.find(
      (player) => player.user.toString() === String(user.id),
    );
    if (racedPlayer) {
      await Room.updateOne(
        { _id: current._id, 'players.user': user.id },
        { $set: { 'players.$.connected': true } },
      );
      return { room: current, restored: true, asHost: false, observer: false };
    }
    if (current.status !== 'lobby') throw joinError('ROOM_NOT_JOINABLE');
    throw joinError('ROOM_FULL');
  }

  const fresh = await Room.findById(room._id).select('+questions');
  return { room: fresh, restored: false, asHost: false, observer: false };
}

export async function getRoomState(code, userId) {
  const room = await loadRoomWithSecrets(code);
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  const isHost = room.host.toString() === String(userId);
  const isPlayer = room.players.some((player) => player.user.toString() === String(userId));
  if (!isHost && !isPlayer) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You are not in this room');
  }

  let answeredCurrent = false;
  if (room.status === 'active' && (room.currentQuestion?.index ?? -1) >= 0) {
    answeredCurrent = Boolean(
      await Answer.exists({
        room: room._id,
        user: userId,
        questionIndex: room.currentQuestion.index,
      }),
    );
  }

  return serializeRoomState(room, {
    userId,
    answeredCurrent,
    isHost,
  });
}

export async function leaveRoom(roomId, userId) {
  const room = await Room.findById(roomId);
  if (!room) return null;

  const index = room.players.findIndex((player) => player.user.toString() === String(userId));
  if (index >= 0) {
    if (room.status === 'lobby') {
      room.players.splice(index, 1);
    } else {
      room.players[index].connected = false;
    }
    await room.save();
  }

  return room;
}

export async function markDisconnected(roomId, userId) {
  const room = await Room.findById(roomId);
  if (!room) return null;

  const player = room.players.find((entry) => entry.user.toString() === String(userId));
  if (player && player.connected) {
    player.connected = false;
    await room.save();
  }

  return room;
}

/**
 * Move host to the longest-connected remaining player. In the lobby, a host
 * with nobody left to hand over to cancels the room instead.
 */
export async function transferHost(roomId, departingHostId) {
  const room = await Room.findById(roomId);
  if (!room) return null;
  if (room.host.toString() !== String(departingHostId)) return null;

  const candidate = room.players
    .filter(
      (player) => player.user.toString() !== String(departingHostId) && player.connected === true,
    )
    .sort((a, b) => new Date(a.joinedAt).getTime() - new Date(b.joinedAt).getTime())[0];

  if (candidate) {
    room.host = candidate.user;
    await room.save();
    return { room, newHost: candidate.username, cancelled: false };
  }

  if (room.status === 'lobby') {
    room.status = 'cancelled';
    await room.save();
    return { room, newHost: null, cancelled: true };
  }

  return { room, newHost: null, cancelled: false };
}

async function loadFinishedRoomWithQuestions(code) {
  const room = await Room.findOne({ code: normalizeCode(code) }).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');
  if (room.status !== 'finished') {
    throw ApiError.conflict('GAME_NOT_FINISHED', 'Results are available after the game finishes');
  }
  return room;
}

export async function getResults(code, userId) {
  const room = await loadFinishedRoomWithQuestions(code);

  const isHost = room.host.toString() === String(userId);
  const isPlayer = room.players.some((player) => player.user.toString() === String(userId));
  if (!isHost && !isPlayer) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You did not take part in this game');
  }

  return serializeResults(room);
}

export async function getMyAnswers(code, userId) {
  const room = await loadFinishedRoomWithQuestions(code);

  const player = room.players.find((entry) => entry.user.toString() === String(userId));
  if (!player) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You did not play in this game');
  }

  const answers = await Answer.find({ room: room._id, user: userId }).sort({ questionIndex: 1 });
  const answerByIndex = new Map(answers.map((answer) => [answer.questionIndex, answer]));
  const leaderboard = serializeLeaderboard(room.players);
  const me = leaderboard.find((entry) => entry.userId === String(userId));

  return {
    code: room.code,
    quizTitle: room.quizTitle,
    finishedAt: room.finishedAt,
    score: player.score,
    rank: me?.rank ?? null,
    questions: (room.questions ?? []).map((question, index) => {
      const answer = answerByIndex.get(index);
      return {
        questionId: question._id.toString(),
        index,
        text: question.text,
        options: question.options,
        correctIndex: question.correctIndex,
        selectedIndex: answer?.selectedIndex ?? null,
        isCorrect: answer?.isCorrect ?? false,
        pointsAwarded: answer?.pointsAwarded ?? 0,
        responseTimeMs: answer?.responseTimeMs ?? null,
      };
    }),
  };
}

export async function getAllAnswers(code, userId) {
  const room = await loadFinishedRoomWithQuestions(code);

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can see every answer');
  }

  const answers = await Answer.find({ room: room._id }).sort({ questionIndex: 1, createdAt: 1 });
  const usernameById = new Map(
    room.players.map((player) => [player.user.toString(), player.username]),
  );

  return {
    code: room.code,
    quizTitle: room.quizTitle,
    finishedAt: room.finishedAt,
    questions: (room.questions ?? []).map((question, index) => ({
      questionId: question._id.toString(),
      index,
      text: question.text,
      options: question.options,
      correctIndex: question.correctIndex,
      answers: answers
        .filter((answer) => answer.questionIndex === index)
        .map((answer) => ({
          userId: answer.user.toString(),
          username: usernameById.get(answer.user.toString()) ?? null,
          selectedIndex: answer.selectedIndex,
          isCorrect: answer.isCorrect,
          pointsAwarded: answer.pointsAwarded,
          responseTimeMs: answer.responseTimeMs,
        })),
    })),
  };
}

export { DEFAULT_MAX_PLAYERS, DEFAULT_INTERLUDE_SEC };
