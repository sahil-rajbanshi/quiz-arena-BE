import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import mongoose from 'mongoose';
import mongoSanitize from 'express-mongo-sanitize';
import pinoHttp from 'pino-http';
import { config } from './config/env.js';
import { dbState } from './config/db.js';
import { logger } from './utils/logger.js';
import { ApiError } from './utils/ApiError.js';
import { eventLoopLag, memoryUsageMb } from './utils/metrics.js';
import { activeEngineCount } from './game/registry.js';
import { getIO } from './sockets/emitter.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import routes from './routes/index.js';

function isAllowedOrigin(origin) {
  return !origin || config.corsOrigins.includes('*') || config.corsOrigins.includes(origin);
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (isAllowedOrigin(origin)) return callback(null, true);
        return callback(new ApiError(403, 'CORS_FORBIDDEN', 'Origin not allowed'));
      },
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '100kb' }));
  app.use(mongoSanitize({ replaceWith: '_' }));

  app.use(
    pinoHttp({
      logger,
      genReqId(req, res) {
        const headerId = Array.isArray(req.headers['x-request-id'])
          ? req.headers['x-request-id'][0]
          : req.headers['x-request-id'];
        const id = headerId || randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      autoLogging: {
        ignore: (req) => req.url === '/health',
      },
      customLogLevel: (_req, res, error) => {
        if (error || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    }),
  );

  app.get('/health', async (_req, res) => {
    const db = dbState();
    let dbPingMs = null;
    let pingOk = false;

    if (db === 'connected') {
      const startedAt = performance.now();
      try {
        await mongoose.connection.db.admin().ping();
        dbPingMs = Math.round(performance.now() - startedAt);
        pingOk = true;
      } catch (error) {
        logger.warn({ error }, 'health database ping failed');
      }
    }

    const healthy = db === 'connected' && pingOk;
    const io = getIO();

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      db,
      uptime: Math.round(process.uptime()),
      connections: io?.engine?.clientsCount ?? 0,
      activeGames: activeEngineCount(),
      eventLoopLagMs: eventLoopLag(),
      memoryMb: memoryUsageMb(),
      dbPingMs,
    });
  });

  app.use('/api/v1', apiLimiter, routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;
