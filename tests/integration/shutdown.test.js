import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import { closeSockets, connectSocket, emitAck, waitForDisconnect } from '../helpers/socket.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not become healthy');
}

async function api(url, method, pathname, { body, token } = {}) {
  const response = await fetch(`${url}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${method} ${pathname} -> ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

const children = [];
const sockets = [];

beforeAll(async () => {
  await connectTestDB();
});

beforeEach(resetTestState);

afterAll(async () => {
  await disconnectTestDB();
});

afterEach(() => {
  closeSockets(...sockets.splice(0));
  for (const child of children.splice(0)) {
    if (!child.killed) child.kill('SIGKILL');
  }
});

describe('graceful shutdown', () => {
  it('exits cleanly on SIGTERM with connected sockets and in-flight events', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const logs = [];

    const child = spawn(process.execPath, ['src/server.js'], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        LOG_LEVEL: 'info',
        CORS_ORIGINS: '*',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
    child.stderr.on('data', (chunk) => logs.push(chunk.toString()));

    await waitForHealth(url);

    const host = await api(url, 'POST', '/api/v1/auth/register', {
      body: {
        username: 'shutdown_host',
        email: 'shutdown_host@example.com',
        password: 'Password123!',
      },
    });
    const player = await api(url, 'POST', '/api/v1/auth/register', {
      body: {
        username: 'shutdown_player',
        email: 'shutdown_player@example.com',
        password: 'Password123!',
      },
    });
    const { quiz } = await api(url, 'POST', '/api/v1/quizzes', {
      token: host.accessToken,
      body: {
        title: 'Shutdown quiz',
        visibility: 'public',
        questions: [
          {
            text: 'Still here?',
            options: ['Yes', 'No'],
            correctIndex: 0,
            timeLimitSec: 5,
            points: 1000,
          },
        ],
      },
    });
    const { room } = await api(url, 'POST', '/api/v1/rooms', {
      token: host.accessToken,
      body: { quizId: quiz.id, maxPlayers: 5 },
    });

    const hostSock = await connectSocket(url, host.accessToken);
    const playerSock = await connectSocket(url, player.accessToken);
    sockets.push(hostSock, playerSock);
    expect((await emitAck(hostSock, 'room:join', { code: room.code })).ok).toBe(true);
    expect((await emitAck(playerSock, 'room:join', { code: room.code })).ok).toBe(true);

    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );

    // Fire an event and SIGTERM together: whether the handler wins the race or
    // the shutdown gate rejects it, the process must exit cleanly.
    const ackPromise = emitAck(hostSock, 'game:start', {}, 5000).catch((error) => ({
      ok: false,
      error: { code: 'NO_ACK', message: error.message },
    }));
    child.kill('SIGTERM');

    const [exit, ack] = await Promise.all([exited, ackPromise]);
    expect(exit).toEqual({ code: 0, signal: null });
    expect(ack.ok || ack.error.code === 'SERVER_SHUTTING_DOWN' || ack.error.code === 'NO_ACK').toBe(
      true,
    );

    const output = logs.join('');
    expect(output).toContain('shutdown complete');
    expect(output).not.toMatch(/"level":(50|60)/);
    expect(hostSock.connected).toBe(false);
  });

  it('disconnects clients cleanly when the server stops', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['src/server.js'], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        LOG_LEVEL: 'silent',
        CORS_ORIGINS: '*',
      },
      stdio: 'ignore',
    });
    children.push(child);

    await waitForHealth(url);
    const user = await api(url, 'POST', '/api/v1/auth/register', {
      body: { username: 'stop_user', email: 'stop_user@example.com', password: 'Password123!' },
    });
    const socket = await connectSocket(url, user.accessToken);
    sockets.push(socket);

    const disconnected = waitForDisconnect(socket, 5000);
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    child.kill('SIGTERM');

    expect(await disconnected).toBeTruthy();
    expect(await exited).toBe(0);
  });
});
