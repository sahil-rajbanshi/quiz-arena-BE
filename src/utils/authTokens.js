import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';

const ISSUER = 'quiz-arena';
const ACCESS_TOKEN_TYPE = 'access';

export async function hashPassword(password) {
  return bcrypt.hash(password, config.bcryptRounds);
}

export async function verifyPassword(password, passwordHash) {
  if (!passwordHash) return false;
  return bcrypt.compare(password, passwordHash);
}

let dummyHash = null;

/**
 * Burn a bcrypt comparison when the email is unknown, so login timing does not
 * reveal which accounts exist.
 */
export async function verifyPasswordAgainstDummy(password) {
  dummyHash ??= await bcrypt.hash('quiz-arena-dummy-password', config.bcryptRounds);
  return bcrypt.compare(password, dummyHash);
}

export function signAccessToken(user) {
  return jwt.sign(
    {
      sub: user._id.toString(),
      username: user.username,
      type: ACCESS_TOKEN_TYPE,
    },
    config.jwtSecret,
    {
      expiresIn: `${config.accessTokenTtlMin}m`,
      issuer: ISSUER,
    },
  );
}

export function verifyAccessToken(token) {
  const payload = jwt.verify(token, config.jwtSecret, { issuer: ISSUER });
  if (payload.type !== ACCESS_TOKEN_TYPE || !payload.sub) {
    throw new jwt.JsonWebTokenError('Unexpected token type');
  }
  return payload;
}

export function generateRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Refresh tokens are high-entropy random strings. Only an HMAC of the token is
 * stored, so a database leak does not hand over usable sessions.
 */
export function hashRefreshToken(token) {
  return crypto.createHmac('sha256', config.jwtRefreshSecret).update(token).digest('hex');
}

export function accessTokenTtlSeconds() {
  return config.accessTokenTtlMin * 60;
}

export function refreshTokenExpiry(from = new Date()) {
  return new Date(from.getTime() + config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);
}
