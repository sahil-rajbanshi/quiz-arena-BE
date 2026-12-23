import { logger } from '../utils/logger.js';
import { setIO } from './emitter.js';
import { socketAuth } from './auth.js';
import { registerRoomHandlers } from './roomHandlers.js';
import { registerGameHandlers } from './gameHandlers.js';
import { registerChatHandlers } from './chatHandlers.js';

export function initSockets(io) {
  setIO(io);
  io.use(socketAuth);

  io.on('connection', (socket) => {
    socket.data.throttle = {};

    logger.debug({ userId: socket.data.user?.id }, 'socket connected');

    registerRoomHandlers(socket);
    registerGameHandlers(socket);
    registerChatHandlers(socket);
  });

  return io;
}

export default initSockets;
