import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { config } from '../../src/config/env.js';
import {
  buildInviteLink,
  compareInviteToken,
  generateInviteToken,
  inviteExpiry,
} from '../../src/utils/inviteToken.js';
import {
  ROOM_CODE_ALPHABET,
  createWithUniqueCode,
  generateRoomCode,
} from '../../src/utils/roomCode.js';
import {
  generateRefreshToken,
  hashPassword,
  hashRefreshToken,
  refreshTokenExpiry,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../../src/utils/authTokens.js';

describe('invite tokens', () => {
  it('generates 24 random bytes as base64url (32 characters)', () => {
    const token = generateInviteToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generateInviteToken()).not.toBe(token);
  });

  it('compares equal tokens as equal', () => {
    const token = generateInviteToken();
    expect(compareInviteToken(token, token)).toBe(true);
  });

  it('rejects unequal tokens of the same length', () => {
    const a = generateInviteToken();
    const b = generateInviteToken();
    expect(compareInviteToken(a, b)).toBe(false);
  });

  it('rejects different-length and non-string input without throwing', () => {
    const token = generateInviteToken();
    expect(compareInviteToken(token, token.slice(0, -1))).toBe(false);
    expect(compareInviteToken(token, 'short')).toBe(false);
    expect(compareInviteToken(token, undefined)).toBe(false);
    expect(compareInviteToken(undefined, token)).toBe(false);
  });

  it('builds the invite link from the frontend base URL', () => {
    expect(buildInviteLink('K7M2QX', 'abc_DEF-123', 'https://app.example.com/')).toBe(
      'https://app.example.com/join/K7M2QX?t=abc_DEF-123',
    );
  });

  it('adds the TTL in minutes to the given time', () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    expect(inviteExpiry(30, from).toISOString()).toBe('2026-01-01T00:30:00.000Z');
  });
});

describe('room codes', () => {
  it('uses an alphabet without ambiguous characters', () => {
    expect(ROOM_CODE_ALPHABET).not.toMatch(/[0O1IL]/);
  });

  it('generates 6-character codes from the safe alphabet', () => {
    for (let i = 0; i < 300; i += 1) {
      const code = generateRoomCode();
      expect(code).toMatch(/^[A-Z2-9]{6}$/);
      expect(code).not.toMatch(/[0O1IL]/);
    }
  });

  it('retries on a duplicate code and succeeds', async () => {
    const duplicate = () => {
      const error = new Error('duplicate');
      error.code = 11000;
      error.keyPattern = { code: 1 };
      return error;
    };

    const codes = ['AAAAAA', 'BBBBBB', 'CCCCCC'];
    let generated = 0;
    let inserts = 0;

    const result = await createWithUniqueCode(
      async (code) => {
        inserts += 1;
        if (inserts < 3) throw duplicate();
        return { code };
      },
      {
        generate: () => codes[generated++],
        attempts: 5,
      },
    );

    expect(result).toEqual({ code: 'CCCCCC' });
    expect(inserts).toBe(3);
  });

  it('throws a clear 503 error when retries are exhausted', async () => {
    const duplicate = () => {
      const error = new Error('duplicate');
      error.code = 11000;
      error.keyPattern = { code: 1 };
      return error;
    };

    await expect(
      createWithUniqueCode(
        async () => {
          throw duplicate();
        },
        { attempts: 3 },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: 'ROOM_CODE_UNAVAILABLE',
    });
  });

  it('rethrows unrelated errors immediately', async () => {
    let calls = 0;
    const failure = new Error('database unavailable');

    await expect(
      createWithUniqueCode(
        async () => {
          calls += 1;
          throw failure;
        },
        { attempts: 3 },
      ),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it('does not retry duplicate keys on other fields', async () => {
    let calls = 0;
    const duplicateEmail = () => {
      const error = new Error('duplicate');
      error.code = 11000;
      error.keyPattern = { email: 1 };
      return error;
    };

    await expect(
      createWithUniqueCode(
        async () => {
          calls += 1;
          throw duplicateEmail();
        },
        { attempts: 3 },
      ),
    ).rejects.toThrow('duplicate');
    expect(calls).toBe(1);
  });
});

describe('auth token utilities', () => {
  it('hashes and verifies passwords', async () => {
    const hash = await hashPassword('Password123!');
    expect(hash).not.toContain('Password123!');
    expect(await verifyPassword('Password123!', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword!', hash)).toBe(false);
    expect(await verifyPassword('Password123!', null)).toBe(false);
  });

  it('signs an access token that verifies and carries the user id', () => {
    const token = signAccessToken({ _id: '507f1f77bcf86cd799439011', username: 'alice' });
    const payload = verifyAccessToken(token);
    expect(payload.sub).toBe('507f1f77bcf86cd799439011');
    expect(payload.username).toBe('alice');
    expect(payload.type).toBe('access');
  });

  it('rejects a tampered token', () => {
    const token = signAccessToken({ _id: '507f1f77bcf86cd799439011', username: 'alice' });
    const [header, body, signature] = token.split('.');
    const flipped = `${header}.${body}.${signature.slice(0, -2)}${signature.endsWith('aa') ? 'bb' : 'aa'}`;
    expect(() => verifyAccessToken(flipped)).toThrow();
  });

  it('rejects a token signed with a different secret', () => {
    const foreign = jwt.sign(
      { sub: '507f1f77bcf86cd799439011', username: 'alice', type: 'access' },
      'a-completely-different-secret-value-32chars',
      { issuer: 'quiz-arena', expiresIn: '15m' },
    );
    expect(() => verifyAccessToken(foreign)).toThrow();
  });

  it('rejects an expired token with TokenExpiredError', () => {
    const expired = jwt.sign(
      { sub: '507f1f77bcf86cd799439011', username: 'alice', type: 'access' },
      config.jwtSecret,
      { issuer: 'quiz-arena', expiresIn: '-1s' },
    );
    expect(() => verifyAccessToken(expired)).toThrow(/expired/i);
  });

  it('rejects a token with the wrong type', () => {
    const wrongType = jwt.sign(
      { sub: '507f1f77bcf86cd799439011', username: 'alice', type: 'refresh' },
      config.jwtSecret,
      { issuer: 'quiz-arena', expiresIn: '15m' },
    );
    expect(() => verifyAccessToken(wrongType)).toThrow();
  });

  it('generates random refresh tokens and stores only a deterministic HMAC', () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashRefreshToken(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashRefreshToken(a)).toBe(hashRefreshToken(a));
    expect(hashRefreshToken(a)).not.toBe(hashRefreshToken(b));
  });

  it('computes refresh expiry from the configured days', () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const expiry = refreshTokenExpiry(from);
    expect(expiry.getTime() - from.getTime()).toBe(config.refreshTokenTtlDays * 86400000);
  });
});
