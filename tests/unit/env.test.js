import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const envModuleUrl = pathToFileURL(path.resolve(here, '../../src/config/env.js')).href;
const cwd = path.resolve(here, '../..');

const baseEnv = {
  PATH: process.env.PATH,
  DOTENV_CONFIG_PATH: '/nonexistent/quiz-arena.env',
  NODE_ENV: 'production',
  MONGO_URI: 'mongodb://127.0.0.1:27017/quiz_arena',
  JWT_SECRET: 'a-valid-production-secret-that-is-long-enough',
  JWT_REFRESH_SECRET: 'another-valid-production-secret-long-enough',
};

function loadEnv(overrides = {}) {
  const env = { ...baseEnv, ...overrides };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }

  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { config } = await import(${JSON.stringify(envModuleUrl)});
       console.log(JSON.stringify({ port: config.port, staleLobbyMs: config.staleLobbyMs, corsOrigins: config.corsOrigins }));`,
    ],
    { cwd, env, encoding: 'utf8' },
  );
}

describe('environment validation', () => {
  it('boots with a complete production configuration', () => {
    const result = loadEnv();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output.port).toBe(3000);
    expect(output.staleLobbyMs).toBe(600000);
  });

  it('names a missing required variable', () => {
    const result = loadEnv({ MONGO_URI: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MONGO_URI');
  });

  it('rejects short JWT secrets', () => {
    const result = loadEnv({ JWT_SECRET: 'too-short' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('JWT_SECRET');
  });

  it('refuses placeholder JWT secrets in production', () => {
    const result = loadEnv({ JWT_SECRET: 'replace-me-with-a-long-random-secret' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('placeholder');
  });

  it('rejects an invite default longer than the configured maximum', () => {
    const result = loadEnv({ INVITE_TTL_MIN_DEFAULT: '600', INVITE_TTL_MIN_MAX: '60' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('INVITE_TTL_MIN_DEFAULT');
  });
});
