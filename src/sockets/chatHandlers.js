import { ApiError } from '../utils/ApiError.js';
import { chatHistorySchema, chatSendSchema } from '../validation/socketSchemas.js';
import * as chatService from '../services/chatService.js';
import { registerHandler } from './handler.js';

export function registerChatHandlers(socket) {
  registerHandler(socket, 'chat:send', {
    schema: chatSendSchema,
    throttle: { limit: 5, windowMs: 5000 },
    handler: async (socket, data) => {
      const { roomId, user } = socket.data;
      if (!roomId) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const message = await chatService.sendMessage(roomId, user, data);
      return { message };
    },
  });

  registerHandler(socket, 'chat:history', {
    schema: chatHistorySchema,
    throttle: { limit: 10, windowMs: 10000 },
    handler: async (socket, data) => {
      const { roomCode, user } = socket.data;
      if (!roomCode) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      return chatService.getMessages(roomCode, user.id, data);
    },
  });
}

export default registerChatHandlers;
