import { z } from 'zod';
import { limitSchema, objectIdSchema, pageSchema } from './common.js';

const questionInputSchema = z
  .object({
    text: z.string().trim().min(1).max(300),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(4),
    correctIndex: z.number().int().min(0),
    timeLimitSec: z.number().int().min(5).max(120).default(20),
    points: z.number().int().min(1).max(100000).default(1000),
  })
  .strict()
  .superRefine((question, ctx) => {
    if (question.correctIndex >= question.options.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['correctIndex'],
        message: 'correctIndex must point at one of the options',
      });
    }
  });

export const createQuizSchema = z
  .object({
    title: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).optional(),
    category: z.string().trim().max(50).optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
    visibility: z.enum(['public', 'private']).default('private'),
    questions: z.array(questionInputSchema).min(1).max(50),
  })
  .strict();

export const updateQuizSchema = z
  .object({
    title: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    category: z.string().trim().max(50).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
    visibility: z.enum(['public', 'private']).optional(),
    questions: z.array(questionInputSchema).min(1).max(50).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field is required',
  });

export const quizIdParams = z.object({ id: objectIdSchema }).strict();

export const listQuizzesQuery = z
  .object({
    page: pageSchema,
    limit: limitSchema,
    search: z.string().trim().min(1).max(100).optional(),
    category: z.string().trim().min(1).max(50).optional(),
  })
  .strict();
