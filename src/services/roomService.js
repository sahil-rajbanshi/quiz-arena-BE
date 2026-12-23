import { Room } from '../models/room.js';
import { User } from '../models/user.js';
import { Answer } from '../models/answer.js';
import { RoundArchive } from '../models/roundArchive.js';
import { Message } from '../models/message.js';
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
import { applyGameStats } from './statsService.js';
import { releaseEngine } from '../game/registry.js';
import {
  cancelRoomExpiry,
  expireRoomIfNeeded,
  isRoomTimeExpired,
  scheduleRoomExpiry,
} from '../game/roomExpiry.js';
import {
  LOBBY_RETENTION_MS,
  ROOM_RETENTION_MS,
  ROOM_TIME_LIMIT_TOTAL_MAX_MIN,
} from '../game/constants.js';

const DEFAULT_MAX_PLAYERS = 20;
const DEFAULT_INTERLUDE_SEC = 5;

function normalizeCode(code) {
  return String(code).toUpperCase();
}

const JOIN_ERRORS = {
  ROOM_NOT_FOUND: [404, 'Room not found'],
  ROOM_NOT_JOINABLE: [409, 'This room is no longer accepting players'],
  ROOM_TIME_EXPIRED: [409, 'This room has reached its time limit'],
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
  if (isRoomTimeExpired(room)) return { ok: false, code: 'ROOM_TIME_EXPIRED' };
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

  const hostPlays = input.hostPlays === true;
  const hasTimeLimitField = input.roomTimeLimitMin !== undefined;
  const persistent = input.persistent === true || hasTimeLimitField;
  const roomTimeLimitMin = input.roomTimeLimitMin ?? null;

  let initialPlayers = [];
  if (hostPlays) {
    const account = await User.findById(userId).select('username');
    if (!account) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');
    initialPlayers = [
      {
        user: account._id,
        username: account.username,
        score: 0,
        connected: false,
        joinedAt: new Date(),
      },
    ];
  }

  const now = new Date();
  const token = generateInviteToken();
  const roomExpiresAt =
    persistent && roomTimeLimitMin !== null
      ? new Date(now.getTime() + roomTimeLimitMin * 60 * 1000)
      : null;
  const expiresAt =
    input.inviteTtlMin !== undefined
      ? inviteExpiry(ttlMin, now)
      : persistent && roomExpiresAt
        ? roomExpiresAt
        : inviteExpiry(ttlMin, now);
  const ttlExpiresAt = persistent
    ? roomExpiresAt
      ? new Date(roomExpiresAt.getTime() + ROOM_RETENTION_MS)
      : null
    : new Date(expiresAt.getTime() + LOBBY_RETENTION_MS);

  const room = await createWithUniqueCode(async (code) =>
    Room.create({
      code,
      host: userId,
      quiz: quiz._id,
      quizTitle: quiz.title,
      status: 'lobby',
      persistent,
      roomExpiresAt,
      invite: { token, expiresAt, createdAt: now },
      settings: {
        maxPlayers: input.maxPlayers ?? DEFAULT_MAX_PLAYERS,
        interludeSec: input.interludeSec ?? DEFAULT_INTERLUDE_SEC,
        inviteTtlMin: ttlMin,
        hostPlays,
        roomTimeLimitMin,
      },
      players: initialPlayers,
      expiresAt: ttlExpiresAt,
    }),
  );

  if (persistent && roomExpiresAt) {
    scheduleRoomExpiry(room);
  }

  const settings = {
    maxPlayers: room.settings.maxPlayers,
    interludeSec: room.settings.interludeSec,
    inviteTtlMin: room.settings.inviteTtlMin,
    ...(input.hostPlays !== undefined ? { hostPlays: room.settings.hostPlays } : {}),
    ...(hasTimeLimitField ? { roomTimeLimitMin: room.settings.roomTimeLimitMin } : {}),
  };

  return {
    room: {
      code: room.code,
      status: room.status,
      quizId: room.quiz.toString(),
      quizTitle: room.quizTitle,
      hostId: room.host.toString(),
      ...(persistent ? { persistent: true, roomExpiresAt: room.roomExpiresAt } : {}),
      settings,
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
  const timeExpired = isRoomTimeExpired(room);

  return {
    link: buildInviteLink(room.code, room.invite.token),
    expiresAt: room.invite.expiresAt,
    expired,
    joinable: room.status === 'lobby' && !expired && !timeExpired,
    status: room.status,
  };
}

export async function renewInvite(code, userId) {
  const room = await Room.findOne({ code: normalizeCode(code) }).select('+invite.token');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can renew the invite');
  }
  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }
  if (room.status !== 'lobby' && !(room.persistent && room.status === 'finished')) {
    throw ApiError.conflict('ROOM_NOT_JOINABLE', 'Invites can only be renewed in the lobby');
  }

  const now = new Date();
  const ttlMin = room.settings?.inviteTtlMin ?? config.inviteTtlMinDefault;
  const token = generateInviteToken();
  const expiresAt = inviteExpiry(ttlMin, now);

  room.invite = { token, expiresAt, createdAt: now };
  if (!room.persistent) {
    room.expiresAt = new Date(expiresAt.getTime() + LOBBY_RETENTION_MS);
  }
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
  if (room.status === 'cancelled' || (!room.persistent && room.status === 'finished')) {
    throw ApiError.conflict('ROOM_NOT_CANCELLABLE', 'This room cannot be cancelled');
  }

  cancelRoomExpiry(room._id);
  room.status = 'cancelled';
  if (!room.expiresAt) {
    room.expiresAt = new Date(Date.now() + ROOM_RETENTION_MS);
  }
  await room.save();
  // A cancelled game is abandoned: its answers and chat must not linger.
  await Promise.all([
    Answer.deleteMany({ room: room._id }),
    Message.deleteMany({ room: room._id }),
  ]);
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
export async function joinRoom(code, user, token, { asPlayer = false } = {}) {
  const account = await User.findById(user.id).select('username');
  if (!account) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');

  const room = await loadRoomWithSecrets(code);
  if (!room) throw joinError('ROOM_NOT_FOUND');
  if (room.status === 'cancelled') throw joinError('ROOM_NOT_JOINABLE');

  const isHost = room.host.toString() === String(user.id);
  const expired = await expireRoomIfNeeded(room);
  if (expired) {
    if (isHost) {
      const fresh = await Room.findById(room._id).select('+questions');
      const isPlayer = fresh.players.some((player) => player.user.toString() === String(user.id));
      return { room: fresh, restored: true, asHost: true, observer: !isPlayer };
    }
    throw joinError('ROOM_TIME_EXPIRED');
  }

  const existing = room.players.find((player) => player.user.toString() === String(user.id));

  if (existing) {
    if (room.status === 'finished' && !room.persistent) throw joinError('ROOM_NOT_JOINABLE');
    if (!existing.connected) {
      await Room.updateOne(
        { _id: room._id, 'players.user': user.id },
        { $set: { 'players.$.connected': true } },
      );
      existing.connected = true;
    }
    return { room, restored: true, asHost: isHost, observer: false };
  }

  if (isHost) {
    if (room.status === 'finished' && !room.persistent) throw joinError('ROOM_NOT_JOINABLE');
    if (asPlayer && room.status === 'lobby') {
      const added = await Room.findOneAndUpdate(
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
          $set: { 'settings.hostPlays': true },
        },
        { new: true },
      ).select('+questions');

      if (!added) {
        const current = await loadRoomWithSecrets(code);
        if (!current) throw joinError('ROOM_NOT_FOUND');
        if (current.players.some((player) => player.user.toString() === String(user.id))) {
          await Room.updateOne(
            { _id: current._id, 'players.user': user.id },
            { $set: { 'players.$.connected': true } },
          );
          const refreshed = await Room.findById(current._id).select('+questions');
          return { room: refreshed, restored: true, asHost: true, observer: false };
        }
        if (current.status !== 'lobby') throw joinError('ROOM_NOT_JOINABLE');
        throw joinError('ROOM_FULL');
      }

      return { room: added, restored: false, asHost: true, observer: false };
    }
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

  let currentAnswer = null;
  if (room.status === 'active' && (room.currentQuestion?.index ?? -1) >= 0) {
    currentAnswer = await Answer.findOne({
      room: room._id,
      user: userId,
      questionIndex: room.currentQuestion.index,
    }).select('selectedIndex');
  }

  return serializeRoomState(room, {
    userId,
    answeredCurrent: Boolean(currentAnswer),
    selectedIndex: currentAnswer?.selectedIndex ?? null,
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
  // Update only this player's presence so simultaneous answers keep their scores.
  const updated = await Room.findOneAndUpdate(
    { _id: roomId, players: { $elemMatch: { user: userId, connected: true } } },
    { $set: { 'players.$.connected': false } },
    { new: true },
  );
  return updated ?? Room.findById(roomId);
}

export async function restoreConnected(roomId, userId) {
  return Room.findOneAndUpdate(
    { _id: roomId, 'players.user': userId },
    { $set: { 'players.$.connected': true } },
    { new: true },
  );
}

/**
 * Move host to the longest-connected remaining player. In the lobby, a host
 * with nobody left to hand over to cancels the room instead.
 */
export async function transferHost(roomId, departingHostId) {
  const room = await Room.findById(roomId);
  if (!room) return null;
  if (room.persistent) return { room, newHost: null, cancelled: false };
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

async function loadReviewRound(code, roundId) {
  const normalized = normalizeCode(code);
  if (roundId) {
    const archive = await RoundArchive.findOne({ _id: roundId, code: normalized }).lean();
    if (archive) {
      return {
        room: {
          ...archive,
          status: 'finished',
          questions: archive.questions.map((q) => ({ ...q, _id: q.questionId })),
        },
        answers: archive.answers,
      };
    }
  }
  const room = await Room.findOne({ code: normalized }).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');
  if (
    room.status !== 'finished' ||
    (roundId && String(room.currentRoundId ?? room._id) !== String(roundId))
  ) {
    throw ApiError.conflict('GAME_NOT_FINISHED', 'Results are available after the game finishes');
  }
  return { room, answers: null };
}

function requireRoundParticipant(room, userId) {
  const isHost = String(room.host) === String(userId);
  const isPlayer = room.players.some((player) => String(player.user) === String(userId));
  if (!isHost && !isPlayer)
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You did not take part in this game');
  return { isHost, isPlayer };
}

export async function getResults(code, userId, roundId) {
  const { room } = await loadReviewRound(code, roundId);
  requireRoundParticipant(room, userId);
  return serializeResults(room);
}

export async function getMyAnswers(code, userId, roundId) {
  const loaded = await loadReviewRound(code, roundId);
  const room = loaded.room;
  const player = room.players.find((entry) => String(entry.user) === String(userId));
  if (!player) throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You did not play in this game');
  const answers =
    loaded.answers ??
    (await Answer.find({ room: room._id, user: userId }).sort({ questionIndex: 1 }));
  const answerByIndex = new Map(
    answers.filter((a) => String(a.user) === String(userId)).map((a) => [a.questionIndex, a]),
  );
  const me = serializeLeaderboard(room.players).find((entry) => entry.userId === String(userId));
  return {
    code: room.code,
    quizTitle: room.quizTitle,
    finishedAt: room.finishedAt,
    score: player.score,
    rank: me?.rank ?? null,
    questions: (room.questions ?? []).map((q, index) => {
      const answer = answerByIndex.get(index);
      return {
        questionId: String(q._id),
        index,
        text: q.text,
        options: q.options,
        correctIndex: q.correctIndex,
        selectedIndex: answer?.selectedIndex ?? null,
        isCorrect: answer?.isCorrect ?? false,
        pointsAwarded: answer?.pointsAwarded ?? 0,
        responseTimeMs: answer?.responseTimeMs ?? null,
      };
    }),
  };
}

export async function getAllAnswers(code, userId, roundId) {
  const loaded = await loadReviewRound(code, roundId);
  const room = loaded.room;
  if (String(room.host) !== String(userId))
    throw ApiError.forbidden('NOT_HOST', 'Only the host can see every answer');
  const answers =
    loaded.answers ??
    (await Answer.find({ room: room._id }).sort({ questionIndex: 1, createdAt: 1 }));
  const names = new Map(room.players.map((p) => [String(p.user), p.username]));
  return {
    code: room.code,
    quizTitle: room.quizTitle,
    finishedAt: room.finishedAt,
    questions: (room.questions ?? []).map((q, index) => ({
      questionId: String(q._id),
      index,
      text: q.text,
      options: q.options,
      correctIndex: q.correctIndex,
      answers: answers
        .filter((a) => a.questionIndex === index)
        .map((a) => ({
          userId: String(a.user),
          username: names.get(String(a.user)) ?? null,
          selectedIndex: a.selectedIndex,
          isCorrect: a.isCorrect,
          pointsAwarded: a.pointsAwarded,
          responseTimeMs: a.responseTimeMs,
        })),
    })),
  };
}

export async function setHostPlayMode(roomId, userId, playing) {
  const room = await Room.findById(roomId);
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');
  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can change host play mode');
  }
  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }
  if (room.status !== 'lobby') {
    throw ApiError.conflict('ROOM_NOT_JOINABLE', 'Host play mode can only be changed in the lobby');
  }

  if (playing) {
    const existing = room.players.find((player) => player.user.toString() === String(userId));
    if (existing) {
      if (!existing.connected || !room.settings?.hostPlays) {
        const refreshed = await Room.findOneAndUpdate(
          { _id: room._id, 'players.user': userId },
          { $set: { 'players.$.connected': true, 'settings.hostPlays': true } },
          { new: true },
        );
        return { room: refreshed ?? room, playing: true, observer: false };
      }
      return { room, playing: true, observer: false };
    }

    const account = await User.findById(userId).select('username');
    if (!account) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');

    const updated = await Room.findOneAndUpdate(
      {
        _id: room._id,
        host: userId,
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
        $set: { 'settings.hostPlays': true },
      },
      { new: true },
    );

    if (!updated) {
      const current = await Room.findById(room._id);
      if (!current) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');
      if (current.players.some((player) => player.user.toString() === String(userId))) {
        return { room: current, playing: true, observer: false };
      }
      if (current.status !== 'lobby') {
        throw ApiError.conflict(
          'ROOM_NOT_JOINABLE',
          'Host play mode can only be changed in the lobby',
        );
      }
      throw joinError('ROOM_FULL');
    }

    return { room: updated, playing: true, observer: false };
  }

  const updated = await Room.findOneAndUpdate(
    { _id: room._id, host: userId, status: 'lobby' },
    {
      $pull: { players: { user: userId } },
      $set: { 'settings.hostPlays': false },
    },
    { new: true },
  );
  if (!updated) {
    throw ApiError.conflict('ROOM_NOT_JOINABLE', 'Host play mode can only be changed in the lobby');
  }

  return { room: updated, playing: false, observer: true };
}

/**
 * Increase (or set) a room's time limit. Works both while the room is active
 * and after its time limit has been reached, restoring `expired` rooms so they
 * can be used again.
 */
export async function extendRoomTime(codeOrId, userId, { addMinutes }, { byId = false } = {}) {
  const room = byId
    ? await Room.findById(codeOrId).select('+questions')
    : await Room.findOne({ code: normalizeCode(codeOrId) }).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can extend the room time limit');
  }
  if (room.status === 'cancelled') {
    throw ApiError.conflict('ROOM_NOT_EXTENDABLE', 'A cancelled room cannot be extended');
  }
  if (!room.persistent && room.status === 'finished') {
    throw ApiError.conflict(
      'ROOM_NOT_EXTENDABLE',
      'Only persistent rooms can be extended after finishing',
    );
  }

  const now = new Date();
  const wasExpired = isRoomTimeExpired(room, now.getTime());
  const previousStatus =
    room.status === 'expired' ? (room.expiredFromStatus ?? 'lobby') : room.status;
  const currentLimitMs = room.roomExpiresAt
    ? new Date(room.roomExpiresAt).getTime()
    : now.getTime();
  const baseMs = Math.max(currentLimitMs, now.getTime());
  const newExpiresAt = new Date(baseMs + addMinutes * 60 * 1000);
  const nextStatus = wasExpired
    ? previousStatus === 'finished'
      ? 'finished'
      : 'lobby'
    : room.status;
  const newTimeLimitMin = Math.min(
    (room.settings?.roomTimeLimitMin ?? 0) + addMinutes,
    ROOM_TIME_LIMIT_TOTAL_MAX_MIN,
  );

  const $set = {
    persistent: true,
    roomExpiresAt: newExpiresAt,
    roomExpiredAt: null,
    expiredFromStatus: null,
    status: nextStatus,
    'settings.roomTimeLimitMin': newTimeLimitMin,
    expiresAt: new Date(newExpiresAt.getTime() + ROOM_RETENTION_MS),
  };

  if (
    room.invite?.expiresAt &&
    new Date(room.invite.expiresAt).getTime() < newExpiresAt.getTime()
  ) {
    $set['invite.expiresAt'] = newExpiresAt;
  }

  const resettingActiveRound = wasExpired && previousStatus === 'active';
  if (resettingActiveRound) {
    $set.currentQuestion = { index: -1, closed: true };
    $set.startedAt = null;
    $set.finishedAt = null;
    $set.statsAppliedAt = null;
    $set.questions = [];
    $set['players.$[].score'] = 0;
  }

  const updated = await Room.findOneAndUpdate(
    { _id: room._id, status: room.status, host: userId },
    { $set },
    { new: true },
  );
  if (!updated) {
    throw ApiError.conflict('ROOM_CONFLICT', 'Room state changed, please try again');
  }

  if (resettingActiveRound) {
    releaseEngine(updated._id);
    await Answer.deleteMany({ room: updated._id });
  }

  scheduleRoomExpiry(updated);

  return {
    room: updated,
    event: {
      code: updated.code,
      roomExpiresAt: updated.roomExpiresAt,
      addedMinutes: addMinutes,
      status: updated.status,
      previousStatus,
      restoredFromExpiry: wasExpired,
      serverNow: now,
    },
  };
}

/**
 * Reset a finished persistent room back to the lobby so the host can run
 * another round (optionally with a different quiz) without creating a new room.
 * Chat history is preserved across rounds.
 */
export async function reopenRoom(codeOrId, userId, { quizId } = {}, { byId = false } = {}) {
  const room = byId
    ? await Room.findById(codeOrId).select('+questions')
    : await Room.findOne({ code: normalizeCode(codeOrId) }).select('+questions');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  if (room.host.toString() !== String(userId)) {
    throw ApiError.forbidden('NOT_HOST', 'Only the host can reopen the room');
  }
  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }
  if (room.status !== 'finished') {
    throw ApiError.conflict('ROOM_NOT_REOPENABLE', 'Only a finished room can be reopened');
  }

  // Ensure end-of-round stats were recorded before resetting scores and answers.
  await applyGameStats(room);

  let nextQuizId = room.quiz;
  let nextQuizTitle = room.quizTitle;
  if (quizId) {
    const quiz = await getQuizForRoom(quizId, userId);
    nextQuizId = quiz._id;
    nextQuizTitle = quiz.title;
  }

  const keptPlayers = room.players
    .filter((player) => player.connected || player.user.toString() === String(userId))
    .map((player) => ({
      user: player.user,
      username: player.username,
      score: 0,
      connected: player.connected,
      joinedAt: player.joinedAt,
    }));

  // Preserve the completed round before resetting the room. The id is stable
  // across retries, so simultaneous reopen requests cannot duplicate archives.
  const roundId = room.currentRoundId ?? room._id;
  const answers = await Answer.find({ room: room._id });
  await RoundArchive.updateOne(
    { _id: roundId },
    {
      $setOnInsert: {
        room: room._id,
        code: room.code,
        host: room.host,
        quiz: room.quiz,
        quizTitle: room.quizTitle,
        players: room.players.map((p) => p.toObject()),
        questions: (room.questions ?? []).map((q) => ({
          questionId: q._id,
          text: q.text,
          options: q.options,
          correctIndex: q.correctIndex,
        })),
        answers: answers.map((a) => ({
          user: a.user,
          questionIndex: a.questionIndex,
          selectedIndex: a.selectedIndex,
          isCorrect: a.isCorrect,
          pointsAwarded: a.pointsAwarded,
          responseTimeMs: a.responseTimeMs,
        })),
        finishedAt: room.finishedAt ?? new Date(),
      },
    },
    { upsert: true },
  );

  const now = new Date();
  // Older untimed rooms become reusable for a 30-minute session.
  const roomExpiresAt = room.persistent
    ? room.roomExpiresAt
    : new Date(now.getTime() + 30 * 60 * 1000);
  const updated = await Room.findOneAndUpdate(
    { _id: room._id, status: 'finished', host: userId },
    {
      $set: {
        status: 'lobby',
        quiz: nextQuizId,
        quizTitle: nextQuizTitle,
        persistent: true,
        roomExpiresAt,
        expiresAt: roomExpiresAt ? new Date(roomExpiresAt.getTime() + ROOM_RETENTION_MS) : null,
        currentQuestion: { index: -1, closed: true },
        startedAt: null,
        finishedAt: null,
        statsAppliedAt: null,
        questions: [],
        players: keptPlayers,
      },
    },
    { new: true },
  );

  if (!updated) {
    throw ApiError.conflict('ROOM_CONFLICT', 'Room state changed, please try again');
  }

  // A new round can begin immediately after the update. Remove only the
  // previous round's questions so new answers are never removed.
  await Answer.deleteMany({
    room: updated._id,
    questionId: { $in: (room.questions ?? []).map((q) => q._id) },
  });
  if (roomExpiresAt) scheduleRoomExpiry(updated);

  return {
    room: updated,
    event: {
      code: updated.code,
      status: updated.status,
      quizId: updated.quiz.toString(),
      quizTitle: updated.quizTitle,
      serverNow: now,
    },
  };
}

export { DEFAULT_MAX_PLAYERS, DEFAULT_INTERLUDE_SEC };
