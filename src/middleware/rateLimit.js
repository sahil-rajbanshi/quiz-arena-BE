import rateLimit from 'express-rate-limit';
import { config } from '../config/env.js';

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const ONE_MINUTE = 60 * 1000;

export function createRateLimiter({
  windowMs,
  max,
  code = 'RATE_LIMITED',
  message = 'Too many requests',
  keyGenerator,
}) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    handler: (_req, res) => {
      res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
      res.status(429).json({ error: { code, message } });
    },
  });
}

export const authLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES,
  max: config.rateLimit.authMax,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many authentication attempts, try again later',
});

export const roomCreateLimiter = createRateLimiter({
  windowMs: ONE_MINUTE,
  max: config.rateLimit.roomCreateMax,
  code: 'ROOM_RATE_LIMITED',
  message: 'Too many rooms created, try again shortly',
  keyGenerator: (req) => req.user?.id ?? req.ip,
});

export const roomPreviewLimiter = createRateLimiter({
  windowMs: ONE_MINUTE,
  max: config.rateLimit.roomPreviewMax,
  code: 'ROOM_LOOKUP_RATE_LIMITED',
  message: 'Too many room lookups, try again shortly',
});

export const apiLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES,
  max: config.rateLimit.apiMax,
});
