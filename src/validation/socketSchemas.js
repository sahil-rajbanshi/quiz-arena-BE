import { z } from 'zod';
import { objectIdSchema, roomCodeSchema } from './common.js';

export const roomJoinSchema = z
  .object({
    code: roomCodeSchema,
    token: z.string().min(1).max(200).optional(),
  })
  .strict();

export const answerSubmitSchema = z
  .object({
    questionId: objectIdSchema,
    selectedIndex: z.number().int().min(0).max(3),
  })
  .strict();

export const emptyPayloadSchema = z.object({}).strict();
