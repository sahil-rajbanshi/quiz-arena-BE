import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { answerSubmitSchema, emptyPayloadSchema } from '../validation/socketSchemas.js';
import * as gameService from '../services/gameService.js';
import { getEngine } from '../game/registry.js';
import { registerHandler } from './handler.js';

export function registerGameHandlers(socket) {
  registerHandler(socket, 'game:start', {
    schema: emptyPayloadSchema,
    throttle: { limit: 3, windowMs: 10000 },
    handler: async (socket) => {
      const { roomId, user } = socket.data;
      if (!roomId) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');
      return gameService.startGame(roomId, user);
    },
  });

  registerHandler(socket, 'answer:submit', {
    schema: answerSubmitSchema,
    throttle: { limit: 10, windowMs: 5000 },
    handler: async (socket, data) => {
      const { roomId, user } = socket.data;
      if (!roomId) throw ApiError.forbidden('NOT_IN_ROOM', 'Join a room first');

      const result = await gameService.submitAnswer(roomId, user, data);

      // Let the acknowledgement leave before the final question:end broadcast.
      if (result.earlyClose) {
        setImmediate(() => {
          getEngine(roomId)
            .endQuestion(result.questionIndex)
            .catch((error) => {
              logger.error(
                { error, roomId: String(roomId), index: result.questionIndex },
                'early close failed',
              );
            });
        });
      }

      return { accepted: true };
    },
  });
}

export default registerGameHandlers;
