import { asyncHandler } from '../utils/asyncHandler.js';
import * as userService from '../services/userService.js';

export const me = asyncHandler(async (req, res) => {
  res.json({ user: await userService.getMe(req.user.id) });
});

export const updateMe = asyncHandler(async (req, res) => {
  res.json({ user: await userService.updateMe(req.user.id, req.body) });
});

export const publicUser = asyncHandler(async (req, res) => {
  res.json({ user: await userService.getPublicUser(req.params.id) });
});

export const myGames = asyncHandler(async (req, res) => {
  res.json(await userService.getGameHistory(req.user.id, req.query));
});
