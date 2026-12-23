import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { Room } from '../../src/models/room.js';
import { checkJoin } from '../../src/services/roomService.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { authHeader, createQuiz, createRoom, registerUser } from '../helpers/fixtures.js';

const app = createApp();

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(resetTestState);

function tokenFromLink(link) {
  return new URL(link).searchParams.get('t');
}

describe('POST /api/v1/rooms', () => {
  it('creates a lobby with a safe 6-character code and an invite link', async () => {
    const host = await registerUser(request, app, { prefix: 'host' });
    const quiz = await createQuiz(request, app, host.accessToken, { visibility: 'public' });

    const response = await request(app)
      .post('/api/v1/rooms')
      .set(authHeader(host.accessToken))
      .send({ quizId: quiz.id });

    expect(response.status).toBe(201);
    const { room, invite } = response.body;
    expect(room.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(room.code).not.toMatch(/[0O1IL]/);
    expect(room.status).toBe('lobby');
    expect(room.quizTitle).toBe(quiz.title);
    expect(room.hostId).toBe(host.user.id);
    expect(room.settings).toEqual({ maxPlayers: 20, interludeSec: 5, inviteTtlMin: 30 });

    const token = tokenFromLink(invite.link);
    expect(invite.link).toBe(`http://localhost:3000/join/${room.code}?t=${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(invite.ttlMin).toBe(30);
    const minutes = (new Date(invite.expiresAt).getTime() - Date.now()) / 60000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30);

    const stored = await Room.findOne({ code: room.code });
    expect(stored.expiresAt.getTime()).toBeGreaterThan(stored.invite.expiresAt.getTime());
    expect(stored.invite.token).toBeUndefined();
  });

  it('accepts TTL and lobby settings overrides', async () => {
    const host = await registerUser(request, app, { prefix: 'host' });
    const quiz = await createQuiz(request, app, host.accessToken);

    const { room, invite } = await createRoom(request, app, host.accessToken, quiz.id, {
      inviteTtlMin: 5,
      maxPlayers: 2,
      interludeSec: 0,
    });

    expect(room.settings).toEqual({ maxPlayers: 2, interludeSec: 0, inviteTtlMin: 5 });
    const minutes = (new Date(invite.expiresAt).getTime() - Date.now()) / 60000;
    expect(minutes).toBeLessThanOrEqual(5);
    expect(minutes).toBeGreaterThan(4);
  });

  it('rejects TTLs outside 5..1440', async () => {
    const host = await registerUser(request, app, { prefix: 'host' });
    const quiz = await createQuiz(request, app, host.accessToken);

    for (const inviteTtlMin of [4, 1441, -1]) {
      const response = await request(app)
        .post('/api/v1/rooms')
        .set(authHeader(host.accessToken))
        .send({ quizId: quiz.id, inviteTtlMin });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('allows a public quiz owned by someone else but rejects a private one', async () => {
    const owner = await registerUser(request, app, { prefix: 'owner' });
    const host = await registerUser(request, app, { prefix: 'host' });
    const publicQuiz = await createQuiz(request, app, owner.accessToken, { visibility: 'public' });
    const privateQuiz = await createQuiz(request, app, owner.accessToken, {
      visibility: 'private',
    });

    const allowed = await request(app)
      .post('/api/v1/rooms')
      .set(authHeader(host.accessToken))
      .send({ quizId: publicQuiz.id });
    expect(allowed.status).toBe(201);

    const rejected = await request(app)
      .post('/api/v1/rooms')
      .set(authHeader(host.accessToken))
      .send({ quizId: privateQuiz.id });
    expect(rejected.status).toBe(403);
    expect(rejected.body.error.code).toBe('QUIZ_FORBIDDEN');
  });

  it('requires authentication and an existing quiz', async () => {
    const host = await registerUser(request, app, { prefix: 'host' });
    const quiz = await createQuiz(request, app, host.accessToken);

    const anonymous = await request(app).post('/api/v1/rooms').send({ quizId: quiz.id });
    expect(anonymous.status).toBe(401);

    const missing = await request(app)
      .post('/api/v1/rooms')
      .set(authHeader(host.accessToken))
      .send({ quizId: '507f1f77bcf86cd799439011' });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('QUIZ_NOT_FOUND');
  });
});

describe('GET /api/v1/rooms/:code (lobby preview)', () => {
  it('reports quiz, host, capacity and every invite status without leaking secrets', async () => {
    const host = await registerUser(request, app, { prefix: 'preview' });
    const quiz = await createQuiz(request, app, host.accessToken, {
      title: 'Preview Quiz',
      visibility: 'public',
    });
    const { room, invite } = await createRoom(request, app, host.accessToken, quiz.id, {
      maxPlayers: 4,
    });
    const token = tokenFromLink(invite.link);
    const code = room.code;

    const noToken = await request(app).get(`/api/v1/rooms/${code.toLowerCase()}`);
    expect(noToken.status).toBe(200);
    expect(noToken.body.room).toMatchObject({
      code,
      status: 'lobby',
      quiz: { id: quiz.id, title: 'Preview Quiz' },
      host: { id: host.user.id, username: host.username },
      players: { count: 0, max: 4 },
      joinable: true,
      inviteStatus: 'none',
    });
    expect(JSON.stringify(noToken.body)).not.toContain('correctIndex');
    expect(JSON.stringify(noToken.body)).not.toContain(token);

    const valid = await request(app).get(`/api/v1/rooms/${code}?t=${token}`);
    expect(valid.body.room.inviteStatus).toBe('valid');
    expect(JSON.stringify(valid.body)).not.toContain(token);
    expect(JSON.stringify(valid.body)).not.toContain('questions');

    const invalid = await request(app).get(`/api/v1/rooms/${code}?t=${'x'.repeat(32)}`);
    expect(invalid.body.room.inviteStatus).toBe('invalid');

    await Room.updateOne({ code }, { $set: { 'invite.expiresAt': new Date(Date.now() - 1000) } });
    const expired = await request(app).get(`/api/v1/rooms/${code}?t=${token}`);
    expect(expired.body.room.inviteStatus).toBe('expired');
  });

  it('returns 404 for an unknown room code', async () => {
    const response = await request(app).get('/api/v1/rooms/ZZZZZZ');
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('ROOM_NOT_FOUND');
  });
});

describe('invite endpoints', () => {
  it('shows the current invite to the host only', async () => {
    const host = await registerUser(request, app, { prefix: 'invitehost' });
    const other = await registerUser(request, app, { prefix: 'inviteother' });
    const quiz = await createQuiz(request, app, host.accessToken);
    const { room, invite } = await createRoom(request, app, host.accessToken, quiz.id);

    const asHost = await request(app)
      .get(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(host.accessToken));
    expect(asHost.status).toBe(200);
    expect(asHost.body.invite).toMatchObject({
      link: invite.link,
      expired: false,
      joinable: true,
      status: 'lobby',
    });

    const asOther = await request(app)
      .get(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(other.accessToken));
    expect(asOther.status).toBe(403);
    expect(asOther.body.error.code).toBe('NOT_HOST');
    expect(JSON.stringify(asOther.body)).not.toContain(tokenFromLink(invite.link));

    const anonymous = await request(app).get(`/api/v1/rooms/${room.code}/invite`);
    expect(anonymous.status).toBe(401);

    await Room.updateOne(
      { code: room.code },
      { $set: { 'invite.expiresAt': new Date(Date.now() - 1000) } },
    );
    const expired = await request(app)
      .get(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(host.accessToken));
    expect(expired.body.invite.expired).toBe(true);
    expect(expired.body.invite.joinable).toBe(false);
  });

  it('renews the invite: old token dies at once, code stays the same, lobby only', async () => {
    const host = await registerUser(request, app, { prefix: 'renew' });
    const other = await registerUser(request, app, { prefix: 'renewother' });
    const quiz = await createQuiz(request, app, host.accessToken);
    const { room, invite } = await createRoom(request, app, host.accessToken, quiz.id, {
      inviteTtlMin: 30,
    });
    const oldToken = tokenFromLink(invite.link);
    const before = await Room.findOne({ code: room.code });

    const renewed = await request(app)
      .post(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(host.accessToken));
    expect(renewed.status).toBe(200);
    const newToken = tokenFromLink(renewed.body.invite.link);
    expect(newToken).not.toBe(oldToken);
    expect(renewed.body.invite.link).toContain(`/join/${room.code}?t=`);

    const oldLookup = await request(app).get(`/api/v1/rooms/${room.code}?t=${oldToken}`);
    expect(oldLookup.body.room.inviteStatus).toBe('invalid');
    const newLookup = await request(app).get(`/api/v1/rooms/${room.code}?t=${newToken}`);
    expect(newLookup.body.room.inviteStatus).toBe('valid');

    const after = await Room.findOne({ code: room.code });
    expect(after.invite.expiresAt.getTime()).toBeGreaterThan(
      before.invite.expiresAt.getTime() - 1000,
    );
    expect(after.expiresAt.getTime()).toBeGreaterThan(after.invite.expiresAt.getTime());

    const asOther = await request(app)
      .post(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(other.accessToken));
    expect(asOther.status).toBe(403);

    await Room.updateOne({ code: room.code }, { $set: { status: 'active' } });
    const active = await request(app)
      .post(`/api/v1/rooms/${room.code}/invite`)
      .set(authHeader(host.accessToken));
    expect(active.status).toBe(409);
    expect(active.body.error.code).toBe('ROOM_NOT_JOINABLE');
  });
});

describe('DELETE /api/v1/rooms/:code', () => {
  it('lets the host cancel a live room, and only once', async () => {
    const host = await registerUser(request, app, { prefix: 'cancel' });
    const other = await registerUser(request, app, { prefix: 'cancelother' });
    const quiz = await createQuiz(request, app, host.accessToken);
    const { room } = await createRoom(request, app, host.accessToken, quiz.id);

    const asOther = await request(app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(other.accessToken));
    expect(asOther.status).toBe(403);

    const cancelled = await request(app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(cancelled.status).toBe(204);

    const preview = await request(app).get(`/api/v1/rooms/${room.code}`);
    expect(preview.body.room.status).toBe('cancelled');
    expect(preview.body.room.joinable).toBe(false);

    const again = await request(app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ROOM_NOT_CANCELLABLE');
  });

  it('refuses to cancel a finished room', async () => {
    const host = await registerUser(request, app, { prefix: 'finished' });
    const quiz = await createQuiz(request, app, host.accessToken);
    const { room } = await createRoom(request, app, host.accessToken, quiz.id);
    await Room.updateOne({ code: room.code }, { $set: { status: 'finished' } });

    const response = await request(app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set(authHeader(host.accessToken));
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ROOM_NOT_CANCELLABLE');
  });
});

describe('checkJoin (shared join rule)', () => {
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 60_000);
  const baseRoom = {
    status: 'lobby',
    players: [],
    settings: { maxPlayers: 2 },
    invite: { token: 'good-token', expiresAt: future },
  };

  it.each([
    ['missing room', null, undefined, 'ROOM_NOT_FOUND'],
    ['room not in lobby', { ...baseRoom, status: 'active' }, undefined, 'ROOM_NOT_JOINABLE'],
    ['finished room', { ...baseRoom, status: 'finished' }, undefined, 'ROOM_NOT_JOINABLE'],
    ['room full', { ...baseRoom, players: [{}, {}] }, undefined, 'ROOM_FULL'],
    ['wrong token', baseRoom, 'wrong-token', 'INVITE_INVALID'],
    ['token with no invite', { ...baseRoom, invite: {} }, 'good-token', 'INVITE_INVALID'],
    [
      'expired token',
      { ...baseRoom, invite: { token: 'good-token', expiresAt: past } },
      'good-token',
      'INVITE_EXPIRED',
    ],
  ])('%s -> %s', (_label, room, token, expectedCode) => {
    expect(checkJoin(room, token)).toEqual({ ok: false, code: expectedCode });
  });

  it('accepts a bare code in open mode and a valid token', () => {
    expect(checkJoin(baseRoom, undefined)).toEqual({ ok: true });
    expect(checkJoin(baseRoom, 'good-token')).toEqual({ ok: true });
    expect(checkJoin({ ...baseRoom, players: [{}] }, undefined)).toEqual({ ok: true });
  });
});
