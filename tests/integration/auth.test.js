import request from 'supertest';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/env.js';
import { Session } from '../../src/models/session.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { authHeader, registerUser, uniqueUser } from '../helpers/fixtures.js';

const app = createApp();

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(resetTestState);

describe('POST /api/v1/auth/register', () => {
  it('registers a user and returns tokens without ever exposing passwordHash', async () => {
    const data = uniqueUser('alice');
    const response = await request(app).post('/api/v1/auth/register').send(data);

    expect(response.status).toBe(201);
    expect(response.body.user).toMatchObject({
      username: data.username,
      email: data.email,
      stats: { gamesPlayed: 0, gamesWon: 0, totalScore: 0 },
    });
    expect(response.body.user.id).toMatch(/^[a-f0-9]{24}$/);
    expect(response.body.accessToken).toEqual(expect.any(String));
    expect(response.body.refreshToken).toEqual(expect.any(String));
    expect(response.body.expiresIn).toBe(config.accessTokenTtlMin * 60);
    expect(JSON.stringify(response.body)).not.toContain('passwordHash');
    expect(response.body.user.passwordHash).toBeUndefined();
  });

  it('rejects weak or unknown input with field-level details', async () => {
    const response = await request(app).post('/api/v1/auth/register').send({
      username: 'ab',
      email: 'not-an-email',
      password: 'short',
      isAdmin: true,
    });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    const paths = response.body.error.details.map((detail) => detail.path);
    expect(paths).toEqual(expect.arrayContaining(['username', 'email', 'password']));
    expect(
      response.body.error.details.some((detail) => /Unrecognized key/.test(detail.message)),
    ).toBe(true);
  });

  it('rejects duplicate emails case-insensitively and duplicate usernames', async () => {
    const first = await registerUser(request, app, { prefix: 'dup' });

    const sameEmail = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...uniqueUser('other'), email: first.email.toUpperCase() });
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.error.code).toBe('EMAIL_TAKEN');

    const sameUsername = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...uniqueUser('other'), username: first.username });
    expect(sameUsername.status).toBe(409);
    expect(sameUsername.body.error.code).toBe('USERNAME_TAKEN');
  });

  it('rejects Mongo operator payloads', async () => {
    const response = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: { $gt: '' }, password: 'Password123!' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/v1/auth/login', () => {
  it('logs in with correct credentials, case-insensitive email', async () => {
    const user = await registerUser(request, app, { prefix: 'login' });

    const response = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email.toUpperCase(), password: user.password });

    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe(user.user.id);
    expect(response.body.accessToken).toEqual(expect.any(String));
  });

  it('returns an identical 401 body for unknown email and wrong password', async () => {
    const user = await registerUser(request, app, { prefix: 'enum' });

    const wrongPassword = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'WrongPassword123!' });
    const unknownEmail = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: `missing_${user.email}`, password: user.password });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual(unknownEmail.body);
    expect(wrongPassword.body).toEqual({
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });
  });
});

describe('refresh token rotation', () => {
  it('rotates tokens and rejects the old refresh token', async () => {
    const user = await registerUser(request, app, { prefix: 'rotate' });

    const first = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: user.refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.refreshToken).not.toBe(user.refreshToken);
    expect(first.body.accessToken).toEqual(expect.any(String));

    // The rotated token is valid on its own.
    const second = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: first.body.refreshToken });
    expect(second.status).toBe(200);

    // Reusing the very first token is detected and revokes the whole family.
    const reuse = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: user.refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_REUSED');

    const afterReuse = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: second.body.refreshToken });
    expect(afterReuse.status).toBe(401);
  });

  it('rejects an unknown refresh token', async () => {
    const response = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(43) });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('REFRESH_INVALID');
  });

  it('rejects an expired session', async () => {
    const user = await registerUser(request, app, { prefix: 'expired' });
    await Session.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const response = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: user.refreshToken });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('REFRESH_EXPIRED');
  });
});

describe('POST /api/v1/auth/logout', () => {
  it('deletes the session so the refresh token stops working', async () => {
    const user = await registerUser(request, app, { prefix: 'logout' });

    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .send({ refreshToken: user.refreshToken });
    expect(logout.status).toBe(204);

    const refresh = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: user.refreshToken });
    expect(refresh.status).toBe(401);
    expect(refresh.body.error.code).toBe('REFRESH_INVALID');
  });
});

describe('auth middleware', () => {
  it('returns distinct codes for missing, malformed, expired and invalid tokens', async () => {
    const missing = await request(app).get('/api/v1/users/me');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('AUTH_MISSING');

    const malformed = await request(app).get('/api/v1/users/me').set('Authorization', 'Token abc');
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe('AUTH_MALFORMED');

    const bareBearer = await request(app).get('/api/v1/users/me').set('Authorization', 'Bearer');
    expect(bareBearer.status).toBe(401);
    expect(bareBearer.body.error.code).toBe('AUTH_MALFORMED');

    const expiredToken = jwt.sign(
      { sub: '507f1f77bcf86cd799439011', username: 'ghost', type: 'access' },
      config.jwtSecret,
      { issuer: 'quiz-arena', expiresIn: '-1s' },
    );
    const expired = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('AUTH_EXPIRED');

    const invalid = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', 'Bearer not.a.token');
    expect(invalid.status).toBe(401);
    expect(invalid.body.error.code).toBe('AUTH_INVALID');
  });
});

describe('user endpoints', () => {
  it('returns and updates the current user', async () => {
    const user = await registerUser(request, app, { prefix: 'profile' });

    const me = await request(app).get('/api/v1/users/me').set(authHeader(user.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(user.email);

    const updated = await request(app)
      .patch('/api/v1/users/me')
      .set(authHeader(user.accessToken))
      .send({
        username: `renamed_${user.username}`.slice(0, 24),
        avatarUrl: 'https://example.com/a.png',
      });
    expect(updated.status).toBe(200);
    expect(updated.body.user.username).toMatch(/^renamed_/);
    expect(updated.body.user.avatarUrl).toBe('https://example.com/a.png');

    const empty = await request(app)
      .patch('/api/v1/users/me')
      .set(authHeader(user.accessToken))
      .send({});
    expect(empty.status).toBe(400);
  });

  it('rejects taking another user’s username', async () => {
    const first = await registerUser(request, app, { prefix: 'first' });
    const second = await registerUser(request, app, { prefix: 'second' });

    const response = await request(app)
      .patch('/api/v1/users/me')
      .set(authHeader(second.accessToken))
      .send({ username: first.username });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('USERNAME_TAKEN');
  });

  it('hides the email on the public profile and has no route to edit another user', async () => {
    const user = await registerUser(request, app, { prefix: 'public' });
    const other = await registerUser(request, app, { prefix: 'other' });

    const publicProfile = await request(app).get(`/api/v1/users/${user.user.id}`);
    expect(publicProfile.status).toBe(200);
    expect(publicProfile.body.user.username).toBe(user.username);
    expect(publicProfile.body.user.email).toBeUndefined();
    expect(JSON.stringify(publicProfile.body)).not.toContain(user.email);

    const attempt = await request(app)
      .patch(`/api/v1/users/${other.user.id}`)
      .set(authHeader(user.accessToken))
      .send({ username: 'hacked' });
    expect(attempt.status).toBe(404);
  });

  it('returns an empty paginated game history for a new user', async () => {
    const user = await registerUser(request, app, { prefix: 'history' });

    const response = await request(app)
      .get('/api/v1/users/me/games')
      .set(authHeader(user.accessToken));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ items: [], page: 1, limit: 20, total: 0, hasMore: false });
  });
});

describe('app-level behaviour', () => {
  it('serves /health and returns the standard error shape for unknown routes and bad JSON', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.db).toBe('connected');

    const unknown = await request(app).get('/api/v1/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route GET /api/v1/nope not found' },
    });

    const badJson = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects disallowed CORS origins', async () => {
    const response = await request(app).get('/health').set('Origin', 'https://evil.example.com');

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('CORS_FORBIDDEN');
  });

  it('rejects oversized JSON bodies', async () => {
    const big = { email: 'a@example.com', password: 'x'.repeat(120 * 1024) };
    const response = await request(app).post('/api/v1/auth/login').send(big);
    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
