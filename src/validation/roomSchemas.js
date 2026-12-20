import { z } from 'zod';
import { objectIdSchema, roomCodeSchema } from './common.js';

export const createRoomSchema = z
  .object({
    quizId: objectIdSchema,
    inviteTtlMin: z.number().int().min(5).max(1440).optional(),
    maxPlayers: z.number().int().min(1).max(100).optional(),
    interludeSec: z.number().int().min(0).max(60).optional(),
  })
  .strict();

export const roomCodeParams = z.object({ code: roomCodeSchema }).strict();

export const roomPreviewQuery = z
  .object({
    t: z.string().max(200).optional(),
  })
  .strict();
