import { Room } from '../models/room.js';
import { User } from '../models/user.js';
import { Message } from '../models/message.js';
import { ApiError } from '../utils/ApiError.js';
import { expireRoomIfNeeded } from '../game/roomExpiry.js';
import { serializeMessage } from '../serializers/message.js';
import { emitToRoom } from '../sockets/emitter.js';
import { joinError } from './roomService.js';

function normalizeCode(code) {
  return String(code).toUpperCase();
}

function isParticipant(room, userId) {
  const id = String(userId);
  const isHost = room.host.toString() === id;
  const player = room.players.find((entry) => entry.user.toString() === id);
  return { isHost, player, allowed: isHost || Boolean(player) };
}

export async function sendMessage(roomId, user, { text }) {
  const room = await Room.findById(roomId).select(
    'code status host players persistent roomExpiresAt expiresAt',
  );
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');
  if (room.status === 'cancelled') throw joinError('ROOM_NOT_JOINABLE');

  if (await expireRoomIfNeeded(room)) {
    throw joinError('ROOM_TIME_EXPIRED');
  }

  const { isHost, player, allowed } = isParticipant(room, user.id);
  if (!allowed) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You are not in this room');
  }

  let username = player?.username ?? null;
  if (!username) {
    const account = await User.findById(user.id).select('username');
    if (!account) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');
    username = account.username;
  }

  const message = await Message.create({
    room: room._id,
    sender: user.id,
    username,
    isHost,
    text,
    expiresAt: room.persistent ? null : (room.expiresAt ?? null),
  });

  const serialized = serializeMessage(message, room.code);
  emitToRoom(room.code, 'chat:message', serialized);
  return serialized;
}

/**
 * Cursor-paginated chat history ordered oldest-to-newest within each page so
 * clients can render messages directly and prepend older pages with `before`.
 */
export async function getMessages(code, userId, { limit = 50, before } = {}) {
  const room = await Room.findOne({ code: normalizeCode(code) }).select('code host players');
  if (!room) throw ApiError.notFound('ROOM_NOT_FOUND', 'Room not found');

  const { allowed } = isParticipant(room, userId);
  if (!allowed) {
    throw ApiError.forbidden('NOT_A_PARTICIPANT', 'You are not in this room');
  }

  const filter = { room: room._id };
  if (before) {
    const anchor = await Message.findOne({ _id: before, room: room._id }).select('_id createdAt');
    if (!anchor) {
      throw ApiError.badRequest('INVALID_CURSOR', 'Cursor message not found in this room');
    }
    filter.$or = [
      { createdAt: { $lt: anchor.createdAt } },
      { createdAt: anchor.createdAt, _id: { $lt: anchor._id } },
    ];
  }

  const docs = await Message.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1);

  const hasMore = docs.length > limit;
  const slice = hasMore ? docs.slice(0, limit) : docs;
  const nextCursor = hasMore ? slice[slice.length - 1]._id.toString() : null;

  return {
    items: slice.reverse().map((doc) => serializeMessage(doc, room.code)),
    limit,
    hasMore,
    nextCursor,
  };
}

export async function deleteMessagesForRoom(roomId) {
  return Message.deleteMany({ room: roomId });
}
