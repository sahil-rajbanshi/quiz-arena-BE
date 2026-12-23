import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { roomCreateLimiter, roomPreviewLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import {
  chatMessagesQuery,
  createRoomSchema,
  extendRoomTimeSchema,
  reopenRoomSchema,
  roomCodeParams,
  roundParams,
  roomPreviewQuery,
} from '../validation/roomSchemas.js';
import {
  allAnswers,
  cancel,
  create,
  extendTime,
  getInvite,
  messages,
  myAnswers,
  preview,
  renewInvite,
  reopen,
  results,
} from '../controllers/roomController.js';

const router = Router();

router.post('/', authenticate, roomCreateLimiter, validate({ body: createRoomSchema }), create);

router.get(
  '/:code',
  roomPreviewLimiter,
  validate({ params: roomCodeParams, query: roomPreviewQuery }),
  preview,
);

router.get('/:code/invite', authenticate, validate({ params: roomCodeParams }), getInvite);
router.post('/:code/invite', authenticate, validate({ params: roomCodeParams }), renewInvite);
router.post(
  '/:code/extend',
  authenticate,
  validate({ params: roomCodeParams, body: extendRoomTimeSchema }),
  extendTime,
);
router.post(
  '/:code/reopen',
  authenticate,
  validate({ params: roomCodeParams, body: reopenRoomSchema }),
  reopen,
);
router.get(
  '/:code/messages',
  authenticate,
  validate({ params: roomCodeParams, query: chatMessagesQuery }),
  messages,
);
router.delete('/:code', authenticate, validate({ params: roomCodeParams }), cancel);
router.get('/:code/results', authenticate, validate({ params: roomCodeParams }), results);
router.get('/:code/answers/me', authenticate, validate({ params: roomCodeParams }), myAnswers);
router.get('/:code/answers', authenticate, validate({ params: roomCodeParams }), allAnswers);

router.get('/:code/rounds/:roundId/results', authenticate, validate({ params: roundParams }), results);
router.get('/:code/rounds/:roundId/answers/me', authenticate, validate({ params: roundParams }), myAnswers);
router.get('/:code/rounds/:roundId/answers', authenticate, validate({ params: roundParams }), allAnswers);

export default router;
