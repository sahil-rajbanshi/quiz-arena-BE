import { asyncHandler } from '../utils/asyncHandler.js';
import * as authService from '../services/authService.js';

function requestMeta(req) {
  return { userAgent: req.get('user-agent') };
}

export const register = asyncHandler(async (req, res) => {
  const result = await authService.register(req.body, requestMeta(req));
  res.status(201).json(result);
});

export const login = asyncHandler(async (req, res) => {
  const result = await authService.login(req.body, requestMeta(req));
  res.status(200).json(result);
});

export const refresh = asyncHandler(async (req, res) => {
  const result = await authService.refresh(req.body, requestMeta(req));
  res.status(200).json(result);
});

export const logout = asyncHandler(async (req, res) => {
  await authService.logout(req.body);
  res.status(204).end();
});
