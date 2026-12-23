import { z } from 'zod';
import { CHAT_MESSAGE_MAX_LENGTH, ROOM_TIME_LIMIT_MAX_MIN } from '../game/constants.js';
import { objectIdSchema, roomCodeSchema } from './common.js';

export const roomJoinSchema = z
  .object({
    code: roomCodeSchema,
    token: z.string().min(1).max(200).optional(),
    asPlayer: z.boolean().optional(),
  })
  .strict();

export const hostPlaySchema = z
  .object({
    playing: z.boolean(),
  })
  .strict();

export const extendRoomTimeSchema = z
  .object({
    addMinutes: z.number().int().min(1).max(ROOM_TIME_LIMIT_MAX_MIN),
  })
  .strict();

export const reopenRoomSchema = z
  .object({
    quizId: objectIdSchema.optional(),
  })
  .strict();

export const chatSendSchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, 'Message cannot be empty')
      .max(
        CHAT_MESSAGE_MAX_LENGTH,
        `Message must be at most ${CHAT_MESSAGE_MAX_LENGTH} characters`,
      ),
  })
  .strict();

export const chatHistorySchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    before: objectIdSchema.optional(),
  })
  .strict();

export const answerSubmitSchema = z
  .object({
    questionId: objectIdSchema,
    selectedIndex: z.number().int().min(0).max(3),
  })
  .strict();

export const emptyPayloadSchema = z.object({}).strict();
