import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import {
  emptyPayloadSchema,
  extendRoomTimeSchema,
  hostPlaySchema,
  reopenRoomSchema,
  roomJoinSchema,
} from '../validation/socketSchemas.js';
import { serializeRoomUpdate } from '../serializers/room.js';
import { releaseEngine } from '../game/registry.js';
import { clearRoomExpiryTimers } from '../game/roomExpiry.js';
import * as roomService from '../services/roomService.js';
import { registerHandler } from './handler.js';
import { closeRoom, emitToRoom, getIO } from './emitter.js';

const hostGraceTimers = new Map();
const pendingCleanups = new Set();
let shuttingDown = false;

function keyOf(roomId) {
  return String(roomId);
}

/**
 * Called once before io.close(). During shutdown every socket disconnects at
 * the same time, but that is not the players leaving: active games are
 * recovered on the next boot, so we skip new presence cleanup and give any
 * cleanup that was already running a moment to finish before the DB closes.
 */
export function prepareSocketShutdown() {
  shuttingDown = true;
  clearHostGraceTimers();
  clearRoomExpiryTimers();
}

export async function drainSocketCleanup(timeoutMs = 3000) {
  if (pendingCleanups.size === 0) return;
  let timer;
  try {
    await Promise.race([
      Promise.allSettled([...pendingCleanups]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function cancelHostGrace(roomId) {
  const key = keyOf(roomId);
  const timer = hostGraceTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    hostGraceTimers.delete(key);
  }
}

export function clearHostGraceTimers() {
  for (const timer of hostGraceTimers.values()) clearTimeout(timer);
  hostGraceTimers.clear();
}

function scheduleHostGrace(roomId, roomCode, hostId) {
  cancelHostGrace(roomId);
  if (config.hostGraceSec <= 0) return;

  const timer = setTimeout(async () => {
    hostGraceTimers.delete(keyOf(roomId));

    try {
      // The host may have reconnected before this timer was even scheduled
      // (or while it was pending). A live socket in the room wins.
      const io = getIO();
      if (io) {
        const sockets = await io.in(roomCode).fetchSockets();
        if (sockets.some((entry) => entry.data.user?.id === String(hostId))) return;
      }

      const result = await roomService.transferHost(roomId, hostId);
      if (!result) return;

      if (result.cancelled) {
        closeRoom(roomCode, { code: roomCode, reason: 'host_left' });
        return;
      }

      if (result.newHost) {
        emitToRoom(roomCode, 'host:changed', {
          code: roomCode,
          hostId: result.room.host.toString(),
          username: result.newHost,
        });
        emitToRoom(roomCode, 'room:updated', serializeRoomUpdate(result.room));
      }
    } catch (error) {
      logger.error({ error, roomId: String(roomId) }, 'host grace transfer failed');
    }
  }, config.hostGraceSec * 1000);

  timer.unref?.();
  hostGraceTimers.set(keyOf(roomId), timer);
}

async function leaveCurrentRoom(socket) {
  const { roomId, roomCode, user } = socket.data;
  if (!roomId || !roomCode || !user) return { left: false };

  const room = await roomService.leaveRoom(roomId, user.id);
  socket.leave(roomCode);
  socket.data.roomCode = null;
  socket.data.roomId = null;
  socket.data.isHost = false;

  if (!room) return { left: true };

  emitToRoom(roomCode, 'room:updated', serializeRoomUpdate(room));

  if (!room.persistent && room.host.toString() === String(user.id)) {
    const result = await roomService.transferHost(roomId, user.id);
    if (result?.cancelled) {
      closeRoom(roomCode, { code: roomCode, reason: 'host_left' });
      return { left: true, closed: true };
    }
    if (result?.newHost) {
      emitToRoom(roomCode, 'host:changed', {
        code: roomCode,
        hostId: result.room.host.toString(),
        username: result.newHost,
      });
      emitToRoom(roomCode, 'room:updated', serializeRoomUpdate(result.room));
    }
  }

  return { left: true };
}

export function registerRoomHandlers(socket) {
  registerHandler(socket, 'room:join', {
    schema: roomJoinSchema,
    throttle: { limit: 5, windowMs: 10000 },
    handler: async (socket, data) => {
      const result = await roomService.joinRoom(data.code, socket.data.user, data.token, {
        asPlayer: data.asPlayer,
      });
      const roomId = result.room._id.toString();

      if (socket.data.roomId && socket.data.roomId !== roomId) {
        await leaveCurrentRoom(socket);
      }

      socket.join(result.room.code);
      socket.data.roomCode = result.room.code;
      socket.data.roomId = roomId;
      socket.data.isHost = result.asHost;

      if (result.asHost) cancelHostGrace(roomId);

      const state = await roomService.getRoomState(result.room.code, socket.data.user.id);
      socket.emit('room:state', state);
      socket.to(result.room.code).emit('room:updated', serializeRoomUpdate(result.room));

      return {
        code: result.room.code,
        restored: result.restored,
        asHost: result.asHost,
        observer: result.observer,
      };
    },
  });

  registerHandler(socket, 'room:leave', {
    schema: emptyPayloadSchema,
    throttle: { limit: 5, windowMs: 10000 },
    handler: async (socket) => leaveCurrentRoom(socket),
  });

  registerHandler(socket, 'host:play', {
    schema: hostPlaySchema,
    throttle: { limit: 5, windowMs: 10000 },
    handler: async (socket, data) => {
      const { roomId, roomCode, user } = socket.data;
      if (!roomId || !roomCode) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const result = await roomService.setHostPlayMode(roomId, user.id, data.playing);
      const state = await roomService.getRoomState(result.room.code, user.id);
      socket.emit('room:state', state);
      emitToRoom(result.room.code, 'room:updated', serializeRoomUpdate(result.room));

      return { playing: result.playing, observer: result.observer };
    },
  });

  registerHandler(socket, 'room:extend', {
    schema: extendRoomTimeSchema,
    throttle: { limit: 5, windowMs: 10000 },
    handler: async (socket, data) => {
      const { roomId, user } = socket.data;
      if (!roomId) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const { room, event } = await roomService.extendRoomTime(roomId, user.id, data, {
        byId: true,
      });
      emitToRoom(room.code, 'room:extended', event);
      emitToRoom(room.code, 'room:updated', serializeRoomUpdate(room));

      return event;
    },
  });

  registerHandler(socket, 'room:reopen', {
    schema: reopenRoomSchema,
    throttle: { limit: 3, windowMs: 10000 },
    handler: async (socket, data) => {
      const { roomId, user } = socket.data;
      if (!roomId) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const { room, event } = await roomService.reopenRoom(roomId, user.id, data, { byId: true });
      emitToRoom(room.code, 'room:reopened', event);
      emitToRoom(room.code, 'room:updated', serializeRoomUpdate(room));

      return event;
    },
  });

  registerHandler(socket, 'room:stop', {
    schema: emptyPayloadSchema,
    throttle: { limit: 3, windowMs: 10000 },
    handler: async (socket) => {
      const { roomCode, user } = socket.data;
      if (!roomCode) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const room = await roomService.cancelRoom(roomCode, user.id);
      releaseEngine(room._id);
      closeRoom(room.code, { code: room.code, reason: 'cancelled' });

      return { code: room.code, stopped: true };
    },
  });

  socket.on('disconnect', () => {
    if (shuttingDown) return;
    const { roomId, roomCode, user } = socket.data;
    if (!roomId || !roomCode || !user) return;

    const cleanup = (async () => {
      try {
        const sockets = await socket.nsp.in(roomCode).fetchSockets();
        const stillConnected = sockets.some((entry) => entry.data.user?.id === user.id);
        if (stillConnected) return;

        let room = await roomService.markDisconnected(roomId, user.id);
        if (!room) return;
        // A reconnect may have joined between the first socket check and the
        // database update. Reconcile presence after the update as well.
        const rejoined = await socket.nsp.in(roomCode).fetchSockets();
        if (rejoined.some((entry) => entry.data.user?.id === user.id)) {
          room = (await roomService.restoreConnected(roomId, user.id)) ?? room;
        }

        emitToRoom(roomCode, 'room:updated', serializeRoomUpdate(room));

        if (!room.persistent && room.host.toString() === String(user.id)) {
          scheduleHostGrace(roomId, roomCode, user.id);
        }
      } catch (error) {
        if (shuttingDown) return;
        logger.error({ error, roomId: String(roomId) }, 'socket disconnect cleanup failed');
      }
    })();

    pendingCleanups.add(cleanup);
    cleanup.finally(() => pendingCleanups.delete(cleanup));
  });
}
