import crypto from 'node:crypto';
import { config } from '../config/env.js';

export const INVITE_TOKEN_BYTES = 24;

export function generateInviteToken() {
  return crypto.randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
}

/**
 * Constant-time comparison. Different-length input cannot be passed to
 * timingSafeEqual, so it is compared against itself once and rejected.
 */
export function compareInviteToken(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');

  if (expectedBuffer.length !== providedBuffer.length) {
    crypto.timingSafeEqual(expectedBuffer, expectedBuffer);
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

export function buildInviteLink(code, token, baseUrl = config.appBaseUrl) {
  const base = String(baseUrl).replace(/\/+$/, '');
  return `${base}/join/${encodeURIComponent(code)}?t=${encodeURIComponent(token)}`;
}

export function inviteExpiry(ttlMin, from = new Date()) {
  return new Date(from.getTime() + ttlMin * 60 * 1000);
}
