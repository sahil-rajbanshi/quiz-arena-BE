import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { listGamesQuery, updateMeSchema, userIdParams } from '../validation/userSchemas.js';
import { me, myGames, publicUser, updateMe } from '../controllers/userController.js';

const router = Router();

router.get('/me', authenticate, me);
router.get('/me/games', authenticate, validate({ query: listGamesQuery }), myGames);
router.patch('/me', authenticate, validate({ body: updateMeSchema }), updateMe);
router.get('/:id', validate({ params: userIdParams }), publicUser);

export default router;
