import { asyncHandler } from '../utils/asyncHandler.js';
import * as quizService from '../services/quizService.js';

export const create = asyncHandler(async (req, res) => {
  res.status(201).json({ quiz: await quizService.createQuiz(req.user.id, req.body) });
});

export const list = asyncHandler(async (req, res) => {
  res.json(await quizService.listPublicQuizzes(req.query));
});

export const mine = asyncHandler(async (req, res) => {
  res.json(await quizService.listMyQuizzes(req.user.id, req.query));
});

export const get = asyncHandler(async (req, res) => {
  res.json({ quiz: await quizService.getQuiz(req.params.id, req.user?.id) });
});

export const update = asyncHandler(async (req, res) => {
  res.json({ quiz: await quizService.updateQuiz(req.params.id, req.user.id, req.body) });
});

export const remove = asyncHandler(async (req, res) => {
  await quizService.deleteQuiz(req.params.id, req.user.id);
  res.status(204).end();
});
