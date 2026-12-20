import { Router } from 'express';
import { authenticate, optionalAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  createQuizSchema,
  listQuizzesQuery,
  quizIdParams,
  updateQuizSchema,
} from '../validation/quizSchemas.js';
import { create, get, list, mine, remove, update } from '../controllers/quizController.js';

const router = Router();

router.get('/', validate({ query: listQuizzesQuery }), list);
router.get('/mine', authenticate, validate({ query: listQuizzesQuery }), mine);
router.get('/:id', optionalAuth, validate({ params: quizIdParams }), get);
router.post('/', authenticate, validate({ body: createQuizSchema }), create);
router.patch(
  '/:id',
  authenticate,
  validate({ params: quizIdParams, body: updateQuizSchema }),
  update,
);
router.delete('/:id', authenticate, validate({ params: quizIdParams }), remove);

export default router;
