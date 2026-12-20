import { asyncHandler } from '../utils/asyncHandler.js';
import * as roomService from '../services/roomService.js';
import { releaseEngine } from '../game/registry.js';
import { closeRoom } from '../sockets/emitter.js';

export const create = asyncHandler(async (req, res) => {
  res.status(201).json(await roomService.createRoom(req.user.id, req.body));
});

export const preview = asyncHandler(async (req, res) => {
  res.json({ room: await roomService.getRoomPreview(req.params.code, req.query.t) });
});

export const getInvite = asyncHandler(async (req, res) => {
  res.json({ invite: await roomService.getInvite(req.params.code, req.user.id) });
});

export const renewInvite = asyncHandler(async (req, res) => {
  res.json({ invite: await roomService.renewInvite(req.params.code, req.user.id) });
});

export const cancel = asyncHandler(async (req, res) => {
  const room = await roomService.cancelRoom(req.params.code, req.user.id);
  // Stop any in-memory timers before telling clients the room is gone.
  releaseEngine(room._id);
  closeRoom(room.code, { code: room.code, reason: 'cancelled' });
  res.status(204).end();
});

export const results = asyncHandler(async (req, res) => {
  res.json({ results: await roomService.getResults(req.params.code, req.user.id) });
});

export const myAnswers = asyncHandler(async (req, res) => {
  res.json({ review: await roomService.getMyAnswers(req.params.code, req.user.id) });
});

export const allAnswers = asyncHandler(async (req, res) => {
  res.json({ answers: await roomService.getAllAnswers(req.params.code, req.user.id) });
});
