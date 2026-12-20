import { z } from 'zod';
import { limitSchema, objectIdSchema, pageSchema, usernameSchema } from './common.js';

export const updateMeSchema = z
  .object({
    username: usernameSchema.optional(),
    avatarUrl: z.string().trim().url('Must be a valid URL').max(500).nullable().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field is required',
  });

export const userIdParams = z.object({ id: objectIdSchema }).strict();

export const listGamesQuery = z
  .object({
    page: pageSchema,
    limit: limitSchema,
  })
  .strict();
