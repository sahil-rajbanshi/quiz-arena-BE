import request from 'supertest';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config/env.js';
import { Room } from '../../src/models/room.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { createQuiz, createRoom, registerUser } from '../helpers/fixtures.js';
import { startTestServer } from '../helpers/server.js';
import {
  closeSockets,
  connectSocket,
  emitAck,
  sleep,
  waitFor,
  waitForEvent,
} from '../helpers/socket.js';

let server;
const openSockets = [];

beforeAll(async () => {
  await connectTestDB();
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
  await disconnectTestDB();
});

beforeEach(resetTestState);

afterEach(() => {
  closeSockets(...openSockets);
  openSockets.length = 0;
});

async function connect(token) {
  const socket = await connectSocket(server.url, token);
  openSockets.push(socket);
  return socket;
}

function tokenFromLink(link) {
  return new URL(link).searchParams.get('t');
}

function keep(promise) {
  promise.catch(() => {});
  return promise;
}

async function join(socket, payload) {
  const statePromise = keep(waitForEvent(socket, 'room:state'));
  const ack = await emitAck(socket, 'room:join', payload);
  if (!ack?.ok) return { ack, state: null };
  const state = await statePromise;
  return { ack, state };
}

async function setupRoom({ maxPlayers = 5, interludeSec = 0, visibility = 'public' } = {}) {
  const host = await registerUser(request, server.app, { prefix: 'host' });
  const quiz = await createQuiz(request, server.app, host.accessToken, { visibility });
  const { room, invite } = await createRoom(request, server.app, host.accessToken, quiz.id, {
    maxPlayers,
    interludeSec,
  });
  return { host, quiz, room, invite, token: tokenFromLink(invite.link) };
}

describe('socket authentication', () => {
  it('refuses connections without a valid token and explains why', async () => {
    await expect(connectSocket(server.url)).rejects.toThrow(/Authentication required/);
    await expect(connectSocket(server.url, 'not-a-jwt')).rejects.toThrow(/Invalid access token/);

    const expired = jwt.sign(
      { sub: '507f1f77bcf86cd799439011', username: 'ghost', type: 'access' },
      config.jwtSecret,
      { issuer: 'quiz-arena', expiresIn: '-1s' },
    );
    await expect(connectSocket(server.url, expired)).rejects.toThrow(/expired/i);
  });
});

describe('room:join and the lobby', () => {
  it('lets players join with the code or invite link and keeps the host as an observer', async () => {
    const { host, room, token } = await setupRoom({ maxPlayers: 2 });
    const p1 = await registerUser(request, server.app, { prefix: 'player' });
    const p2 = await registerUser(request, server.app, { prefix: 'player' });

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    const p2Sock = await connect(p2.accessToken);

    const hostJoin = await join(hostSock, { code: room.code });
    expect(hostJoin.ack).toEqual({
      ok: true,
      data: { code: room.code, restored: true, asHost: true, observer: true },
    });
    expect(hostJoin.state.you).toMatchObject({ isHost: true, score: 0 });
    expect(hostJoin.state.players).toEqual([]);

    const hostUpdate1 = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) => update.players.length === 1,
      }),
    );
    const p1Join = await join(p1Sock, { code: room.code });
    expect(p1Join.ack).toMatchObject({
      ok: true,
      data: { restored: false, asHost: false, observer: false },
    });
    expect(p1Join.state.players).toHaveLength(1);
    expect(p1Join.state.players[0]).toMatchObject({
      userId: p1.user.id,
      username: p1.username,
      connected: true,
      score: 0,
    });
    expect((await hostUpdate1).players.map((player) => player.username)).toEqual([p1.username]);

    const hostUpdate2 = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) => update.players.length === 2,
      }),
    );
    const p1Update = keep(
      waitForEvent(p1Sock, 'room:updated', { predicate: (update) => update.players.length === 2 }),
    );
    const p2Join = await join(p2Sock, { code: room.code, token });
    expect(p2Join.ack.ok).toBe(true);
    expect(p2Join.state.players).toHaveLength(2);
    expect(JSON.stringify(p2Join.state)).not.toContain('correctIndex');
    expect(JSON.stringify(p2Join.state)).not.toContain(token);

    const updated = await hostUpdate2;
    expect(updated.players.map((player) => player.username).sort()).toEqual(
      [p1.username, p2.username].sort(),
    );
    await p1Update;

    // A second socket for an existing player restores them without taking a slot.
    const p1Reconnect = await connect(p1.accessToken);
    const hostUpdateReconnect = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) => update.players.length === 2,
      }),
    );
    const rejoin = await join(p1Reconnect, { code: room.code });
    expect(rejoin.ack).toMatchObject({ ok: true, data: { restored: true, asHost: false } });
    expect(rejoin.state.players).toHaveLength(2);
    await hostUpdateReconnect;

    const stored = await Room.findOne({ code: room.code });
    expect(stored.players).toHaveLength(2);
  });

  it('reports expired and invalid invites while bare-code joins keep working in open mode', async () => {
    const { room, token } = await setupRoom({ maxPlayers: 5 });
    const player = await registerUser(request, server.app, { prefix: 'invite' });
    const sock = await connect(player.accessToken);

    await Room.updateOne(
      { code: room.code },
      { $set: { 'invite.expiresAt': new Date(Date.now() - 1000) } },
    );

    const expired = await emitAck(sock, 'room:join', { code: room.code, token });
    expect(expired).toMatchObject({ ok: false, error: { code: 'INVITE_EXPIRED' } });

    const invalid = await emitAck(sock, 'room:join', { code: room.code, token: 'x'.repeat(32) });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'INVITE_INVALID' } });

    const codeOnly = await join(sock, { code: room.code });
    expect(codeOnly.ack.ok).toBe(true);
    expect(codeOnly.state.players).toHaveLength(1);
  });

  it('rejects unknown and non-lobby rooms', async () => {
    const { room } = await setupRoom();
    const player = await registerUser(request, server.app, { prefix: 'missing' });
    const sock = await connect(player.accessToken);

    const unknown = await emitAck(sock, 'room:join', { code: 'ZZZZZZ' });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'ROOM_NOT_FOUND' } });

    await Room.updateOne({ code: room.code }, { $set: { status: 'active' } });
    const active = await emitAck(sock, 'room:join', { code: room.code });
    expect(active).toMatchObject({ ok: false, error: { code: 'ROOM_NOT_JOINABLE' } });
  });

  it('lets exactly one of two simultaneous joins take the last slot', async () => {
    const { room } = await setupRoom({ maxPlayers: 1 });
    const a = await registerUser(request, server.app, { prefix: 'race' });
    const b = await registerUser(request, server.app, { prefix: 'race' });
    const aSock = await connect(a.accessToken);
    const bSock = await connect(b.accessToken);

    const [ackA, ackB] = await Promise.all([
      emitAck(aSock, 'room:join', { code: room.code }),
      emitAck(bSock, 'room:join', { code: room.code }),
    ]);

    const results = [ackA, ackB];
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const loser = results.find((result) => !result.ok);
    expect(loser).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });

    const stored = await Room.findOne({ code: room.code });
    expect(stored.players).toHaveLength(1);
  });

  it('returns an error ack for malformed payloads and keeps the connection alive', async () => {
    const { room } = await setupRoom();
    const player = await registerUser(request, server.app, { prefix: 'malformed' });
    const sock = await connect(player.accessToken);

    const badCode = await emitAck(sock, 'room:join', { code: 'bad' });
    expect(badCode.ok).toBe(false);
    expect(badCode.error.code).toBe('VALIDATION_ERROR');
    expect(badCode.error.details.length).toBeGreaterThan(0);

    const unknownKey = await emitAck(sock, 'room:join', { code: room.code, isAdmin: true });
    expect(unknownKey).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });

    expect(sock.connected).toBe(true);
    const good = await join(sock, { code: room.code });
    expect(good.ack.ok).toBe(true);
  });
});

describe('presence, leave and cancel', () => {
  it('keeps a player connected while another tab is still open, then marks them disconnected', async () => {
    const { host, room } = await setupRoom();
    const player = await registerUser(request, server.app, { prefix: 'tabs' });

    const hostSock = await connect(host.accessToken);
    const tabOne = await connect(player.accessToken);
    const tabTwo = await connect(player.accessToken);

    await join(hostSock, { code: room.code });
    await join(tabOne, { code: room.code });
    await join(tabTwo, { code: room.code });

    tabOne.disconnect();
    await sleep(300);

    let stored = await Room.findOne({ code: room.code });
    expect(stored.players).toHaveLength(1);
    expect(stored.players[0].connected).toBe(true);

    const disconnectedUpdate = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) =>
          update.players.some((entry) => entry.userId === player.user.id && !entry.connected),
      }),
    );
    tabTwo.disconnect();

    const update = await disconnectedUpdate;
    expect(update.players[0].connected).toBe(false);

    stored = await Room.findOne({ code: room.code });
    expect(stored.players[0].connected).toBe(false);
  });

  it('removes a player from the lobby on room:leave and tells everyone', async () => {
    const { host, room } = await setupRoom();
    const player = await registerUser(request, server.app, { prefix: 'leaver' });

    const hostSock = await connect(host.accessToken);
    const playerSock = await connect(player.accessToken);
    await join(hostSock, { code: room.code });
    await join(playerSock, { code: room.code });

    const hostUpdate = keep(
      waitForEvent(hostSock, 'room:updated', {
        predicate: (update) => update.players.length === 0,
      }),
    );
    const ack = await emitAck(playerSock, 'room:leave', {});
    expect(ack).toEqual({ ok: true, data: { left: true } });
    await hostUpdate;

    const stored = await Room.findOne({ code: room.code });
    expect(stored.players).toHaveLength(0);
  });

  it('broadcasts room:closed when the host cancels and removes sockets from the channel', async () => {
    const { host, room } = await setupRoom();
    const player = await registerUser(request, server.app, { prefix: 'cancel' });

    const hostSock = await connect(host.accessToken);
    const playerSock = await connect(player.accessToken);
    await join(hostSock, { code: room.code });
    await join(playerSock, { code: room.code });

    const closed = waitForEvent(playerSock, 'room:closed');
    const response = await request(server.app)
      .delete(`/api/v1/rooms/${room.code}`)
      .set('Authorization', `Bearer ${host.accessToken}`);

    expect(response.status).toBe(204);
    expect(await closed).toMatchObject({ code: room.code, reason: 'cancelled' });

    const remaining = await server.io.in(room.code).fetchSockets();
    expect(remaining).toHaveLength(0);
    expect(playerSock.connected).toBe(true);
  });

  it('throttles repeated room:join events per connection', async () => {
    const player = await registerUser(request, server.app, { prefix: 'throttle' });
    const sock = await connect(player.accessToken);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => emitAck(sock, 'room:join', { code: 'ZZZZZZ' })),
    );

    const limited = responses.filter((response) => response.error?.code === 'RATE_LIMITED');
    const notFound = responses.filter((response) => response.error?.code === 'ROOM_NOT_FOUND');
    expect(limited).toHaveLength(1);
    expect(notFound).toHaveLength(5);
  });
});

describe('host disconnect grace', () => {
  it('transfers host to the longest-connected player after the grace period', async () => {
    const { host, room } = await setupRoom();
    const p1 = await registerUser(request, server.app, { prefix: 'p1' });
    const p2 = await registerUser(request, server.app, { prefix: 'p2' });

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    const p2Sock = await connect(p2.accessToken);
    await join(hostSock, { code: room.code });
    await join(p1Sock, { code: room.code });
    await join(p2Sock, { code: room.code });

    const hostChanged = waitForEvent(p1Sock, 'host:changed', { timeoutMs: 6000 });
    const roomUpdated = waitForEvent(p1Sock, 'room:updated', {
      predicate: (update) => update.hostId === p1.user.id,
      timeoutMs: 6000,
    });

    hostSock.disconnect();

    expect(await hostChanged).toMatchObject({
      code: room.code,
      hostId: p1.user.id,
      username: p1.username,
    });
    await roomUpdated;

    const stored = await Room.findOne({ code: room.code });
    expect(stored.host.toString()).toBe(p1.user.id);
  });

  it('cancels the transfer when the host returns within the grace period', async () => {
    const { host, room } = await setupRoom();
    const p1 = await registerUser(request, server.app, { prefix: 'returning' });

    const hostSock = await connect(host.accessToken);
    const p1Sock = await connect(p1.accessToken);
    await join(hostSock, { code: room.code });
    await join(p1Sock, { code: room.code });

    let hostChanges = 0;
    p1Sock.on('host:changed', () => {
      hostChanges += 1;
    });

    hostSock.disconnect();
    await sleep(150);

    const hostAgain = await connect(host.accessToken);
    const rejoin = await join(hostAgain, { code: room.code });
    expect(rejoin.ack).toMatchObject({ ok: true, data: { asHost: true } });

    await sleep(2400);

    expect(hostChanges).toBe(0);
    const stored = await Room.findOne({ code: room.code });
    expect(stored.host.toString()).toBe(host.user.id);
    expect(stored.players[0].connected).toBe(true);
  });

  it('cancels an empty lobby when the host does not return', async () => {
    const { host, room } = await setupRoom();
    const hostSock = await connect(host.accessToken);
    await join(hostSock, { code: room.code });

    hostSock.disconnect();

    await waitFor(async () => {
      const stored = await Room.findOne({ code: room.code });
      return stored.status === 'cancelled';
    });
  });
});
