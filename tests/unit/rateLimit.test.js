import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRateLimiter } from '../../src/middleware/rateLimit.js';

function makeApp() {
  const app = express();
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 2,
    code: 'TEST_LIMITED',
    message: 'Slow down',
  });
  app.get('/limited', limiter, (_req, res) => res.json({ ok: true }));
  return app;
}

describe('rate limiter', () => {
  it('allows requests up to the limit, then returns 429 with Retry-After and the error shape', async () => {
    const app = makeApp();

    expect((await request(app).get('/limited')).status).toBe(200);
    expect((await request(app).get('/limited')).status).toBe(200);

    const blocked = await request(app).get('/limited');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    expect(blocked.body).toEqual({
      error: { code: 'TEST_LIMITED', message: 'Slow down' },
    });
  });
});
