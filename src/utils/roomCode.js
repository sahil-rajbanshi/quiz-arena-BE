import crypto from 'node:crypto';
import { ApiError } from './ApiError.js';

/**
 * Room-code alphabet excludes 0/O and 1/I/L so a code read aloud cannot be
 * mistyped into a different valid code.
 */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

export function generateRoomCode(length = ROOM_CODE_LENGTH) {
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function isDuplicateCodeError(error) {
  if (error?.code !== 11000) return false;
  if (error.keyPattern) return Object.prototype.hasOwnProperty.call(error.keyPattern, 'code');
  if (error.keyValue) return Object.prototype.hasOwnProperty.call(error.keyValue, 'code');
  return /index:\s*code_1/.test(error.message ?? '');
}

/**
 * Insert a room with a fresh code, retrying when the unique index rejects a
 * collision. `insert` receives the generated code and must return the created
 * room. Exhausting the retries is a 503, not a silent failure.
 */
export async function createWithUniqueCode(
  insert,
  { generate = generateRoomCode, attempts = 5 } = {},
) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const code = generate();
    try {
      return await insert(code);
    } catch (error) {
      if (!isDuplicateCodeError(error)) throw error;
    }
  }

  throw ApiError.serviceUnavailable(
    'ROOM_CODE_UNAVAILABLE',
    'Could not allocate a unique room code, please retry',
  );
}

export default generateRoomCode;
