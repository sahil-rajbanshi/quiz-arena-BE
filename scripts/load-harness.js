#!/usr/bin/env node
/**
 * Boot the real server (src/server.js) against an in-memory MongoDB replica
 * and run scripts/load-test.js against it. Useful for a local sanity check
 * without Docker or Atlas.
 *
 * The child server runs with NODE_ENV=production, low bcrypt cost and raised
 * rate limits so provisioning does not dominate the measurement.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.LOAD_PORT ?? 3100);
const mongo = await MongoMemoryServer.create({ instance: { dbName: 'quiz_load' } });

const env = {
  ...process.env,
  NODE_ENV: 'production',
  PORT: String(port),
  MONGO_URI: mongo.getUri('quiz_load'),
  JWT_SECRET: 'load-test-jwt-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'load-test-refresh-secret-0123456789abcdef',
  BCRYPT_ROUNDS: process.env.BCRYPT_ROUNDS ?? '6',
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
  CORS_ORIGINS: '*',
  APP_BASE_URL: 'http://localhost:5173',
  AUTH_RATE_MAX: '100000',
  ROOM_CREATE_RATE_MAX: '100000',
  ROOM_PREVIEW_RATE_MAX: '100000',
  API_RATE_MAX: '1000000',
};

const server = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (chunk) => process.stderr.write(chunk));
server.stderr.on('data', (chunk) => process.stderr.write(chunk));

const baseUrl = `http://127.0.0.1:${port}`;

async function waitForHealth() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('server did not become healthy in time');
}

try {
  await waitForHealth();

  const load = spawn(process.execPath, ['scripts/load-test.js'], {
    cwd: root,
    env: { ...env, BASE_URL: baseUrl },
    stdio: 'inherit',
  });
  const code = await new Promise((resolve) => load.on('exit', resolve));
  if (code !== 0) process.exitCode = code ?? 1;
} finally {
  server.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.kill('SIGKILL');
      resolve();
    }, 8000);
    server.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await mongo.stop();
}
