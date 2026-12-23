import { z } from 'zod';
import { ROOM_TIME_LIMIT_MAX_MIN } from '../game/constants.js';
import { objectIdSchema, roomCodeSchema } from './common.js';

export const createRoomSchema = z
  .object({
    quizId: objectIdSchema,
    inviteTtlMin: z.number().int().min(5).max(1440).optional(),
    maxPlayers: z.number().int().min(1).max(100).optional(),
    interludeSec: z.number().int().min(0).max(60).optional(),
    hostPlays: z.boolean().optional(),
    persistent: z.boolean().optional(),
    roomTimeLimitMin: z.number().int().min(1).max(ROOM_TIME_LIMIT_MAX_MIN).nullable().optional(),
  })
  .strict();

export const roomCodeParams = z.object({ code: roomCodeSchema }).strict();

export const roomPreviewQuery = z
  .object({
    t: z.string().max(200).optional(),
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

export const chatMessagesQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    before: objectIdSchema.optional(),
  })
  .strict();

export const roundParams = z.object({ code: roomCodeSchema, roundId: objectIdSchema }).strict();
