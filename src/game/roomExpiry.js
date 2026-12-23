import { Room } from '../models/room.js';
import { serializeRoomUpdate } from '../serializers/room.js';
import { emitToRoom } from '../sockets/emitter.js';
import { logger } from '../utils/logger.js';
import { ROOM_RETENTION_MS } from './constants.js';
import { releaseEngine } from './registry.js';

// Node.js clamps setTimeout delays above 2^31 - 1 ms (~24.8 days).
const MAX_TIMEOUT_MS = 2_147_483_647;

const expiryTimers = new Map();
const warningTimers = new Map();
const WARNING_MS = 3 * 60 * 1000;

function keyOf(roomId) {
  return String(roomId);
}

export function isRoomTimeExpired(room, now = Date.now()) {
  if (!room) return false;
  if (room.status === 'expired') return true;
  return Boolean(
    room.persistent && room.roomExpiresAt && new Date(room.roomExpiresAt).getTime() <= now,
  );
}

export function cancelRoomExpiry(roomId) {
  const key = keyOf(roomId);
  const warning = warningTimers.get(key);
  if (warning) {
    clearTimeout(warning);
    warningTimers.delete(key);
  }
  const timer = expiryTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    expiryTimers.delete(key);
  }
}

export function clearRoomExpiryTimers() {
  for (const timer of expiryTimers.values()) clearTimeout(timer);
  for (const timer of warningTimers.values()) clearTimeout(timer);
  expiryTimers.clear();
  warningTimers.clear();
}

export function activeRoomExpiryCount() {
  return expiryTimers.size;
}

/**
 * Transitions a persistent room whose roomExpiresAt has passed into `expired`
 * without cancelling or deleting it, so the host can still increase its time
 * limit and resume using the room.
 */
export async function expireRoom(roomId, now = new Date()) {
  const key = keyOf(roomId);
  cancelRoomExpiry(key);

  const current = await Room.findById(roomId).select('_id code persistent status roomExpiresAt');
  if (
    !current ||
    !current.persistent ||
    !current.roomExpiresAt ||
    current.status === 'cancelled' ||
    current.status === 'expired'
  ) {
    return null;
  }

  if (new Date(current.roomExpiresAt).getTime() > now.getTime()) {
    scheduleRoomExpiry(current);
    return null;
  }

  const previousStatus = current.status;
  const updated = await Room.findOneAndUpdate(
    {
      _id: current._id,
      persistent: true,
      status: previousStatus,
      roomExpiresAt: current.roomExpiresAt,
    },
    {
      $set: {
        status: 'expired',
        roomExpiredAt: now,
        expiredFromStatus: previousStatus,
        expiresAt: new Date(new Date(current.roomExpiresAt).getTime() + ROOM_RETENTION_MS),
      },
    },
    { new: true },
  );

  if (!updated) return null;

  releaseEngine(updated._id);

  emitToRoom(updated.code, 'room:time_expired', {
    code: updated.code,
    roomExpiresAt: updated.roomExpiresAt,
    expiredAt: now,
    previousStatus,
    canExtend: true,
    serverNow: now,
  });
  emitToRoom(updated.code, 'room:updated', serializeRoomUpdate(updated));

  logger.info({ roomCode: updated.code, previousStatus }, 'persistent room time limit reached');
  return updated;
}

/**
 * Lazily enforce roomExpiresAt before mutating room state so enforcement is
 * exact even if the periodic sweep has not fired yet.
 */
export async function expireRoomIfNeeded(room, now = new Date()) {
  if (!room) return false;
  if (room.status === 'expired') return true;
  if (!isRoomTimeExpired(room, now.getTime())) return false;

  const expired = await expireRoom(room._id, now);
  if (expired) return true;

  const fresh = await Room.findById(room._id).select('status');
  return fresh?.status === 'expired';
}

export function scheduleRoomExpiry(room) {
  if (!room?._id) return;
  const key = keyOf(room._id);
  cancelRoomExpiry(key);

  if (
    !room.persistent ||
    !room.roomExpiresAt ||
    room.status === 'cancelled' ||
    room.status === 'expired'
  ) {
    return;
  }

  const remainingMs = new Date(room.roomExpiresAt).getTime() - Date.now();
  const delay = remainingMs <= 0 ? 0 : Math.min(remainingMs, MAX_TIMEOUT_MS);

  if (remainingMs > 0 && remainingMs <= MAX_TIMEOUT_MS) {
    const warning = setTimeout(
      () => {
        warningTimers.delete(key);
        emitToRoom(room.code, 'room:time_warning', {
          code: room.code,
          roomExpiresAt: room.roomExpiresAt,
          serverNow: new Date(),
          warningSeconds: 180,
        });
      },
      Math.max(0, remainingMs - WARNING_MS),
    );
    warning.unref?.();
    warningTimers.set(key, warning);
  }

  const timer = setTimeout(() => {
    expiryTimers.delete(key);
    if (remainingMs > MAX_TIMEOUT_MS) {
      Room.findById(room._id)
        .select('_id code persistent status roomExpiresAt')
        .then((fresh) => {
          if (fresh) scheduleRoomExpiry(fresh);
        })
        .catch((error) => {
          logger.error({ error, roomId: key }, 'failed to reschedule room expiry timer');
        });
      return;
    }

    expireRoom(room._id).catch((error) => {
      logger.error({ error, roomId: key }, 'room expiry timer failed');
    });
  }, delay);

  timer.unref?.();
  expiryTimers.set(key, timer);
}

/**
 * Re-arm expiry timers on boot and immediately expire any persistent rooms
 * whose deadline passed while the server was down.
 */
export async function recoverRoomExpiryTimers(now = new Date()) {
  const rooms = await Room.find({
    persistent: true,
    status: { $in: ['lobby', 'active', 'finished'] },
    roomExpiresAt: { $ne: null },
  }).select('_id code persistent status roomExpiresAt');

  let expired = 0;
  let scheduled = 0;

  for (const room of rooms) {
    if (new Date(room.roomExpiresAt).getTime() <= now.getTime()) {
      if (await expireRoom(room._id, now)) expired += 1;
    } else {
      scheduleRoomExpiry(room);
      scheduled += 1;
    }
  }

  return { scanned: rooms.length, expired, scheduled };
}
