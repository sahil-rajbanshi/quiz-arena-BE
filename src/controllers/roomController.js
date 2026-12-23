import { asyncHandler } from '../utils/asyncHandler.js';
import * as roomService from '../services/roomService.js';
import * as chatService from '../services/chatService.js';
import { serializeRoomUpdate } from '../serializers/room.js';
import { releaseEngine } from '../game/registry.js';
import { closeRoom, emitToRoom } from '../sockets/emitter.js';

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

export const extendTime = asyncHandler(async (req, res) => {
  const { room, event } = await roomService.extendRoomTime(req.params.code, req.user.id, req.body);
  emitToRoom(room.code, 'room:extended', event);
  emitToRoom(room.code, 'room:updated', serializeRoomUpdate(room));
  res.json({ room: serializeRoomUpdate(room), extended: event });
});

export const reopen = asyncHandler(async (req, res) => {
  const { room, event } = await roomService.reopenRoom(req.params.code, req.user.id, req.body);
  emitToRoom(room.code, 'room:reopened', event);
  emitToRoom(room.code, 'room:updated', serializeRoomUpdate(room));
  res.json({ room: serializeRoomUpdate(room) });
});

export const messages = asyncHandler(async (req, res) => {
  res.json(await chatService.getMessages(req.params.code, req.user.id, req.query));
});

export const results = asyncHandler(async (req, res) => {
  res.json({ results: await roomService.getResults(req.params.code, req.user.id, req.params.roundId) });
});

export const myAnswers = asyncHandler(async (req, res) => {
  res.json({ review: await roomService.getMyAnswers(req.params.code, req.user.id, req.params.roundId) });
});

export const allAnswers = asyncHandler(async (req, res) => {
  res.json({ answers: await roomService.getAllAnswers(req.params.code, req.user.id, req.params.roundId) });
});
