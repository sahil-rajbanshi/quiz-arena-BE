import http from 'node:http';
import { Server } from 'socket.io';
import { createApp } from './app.js';
import { config } from './config/env.js';
import { connectDB, disconnectDB } from './config/db.js';
import { initSockets } from './sockets/index.js';
import { prepareSocketShutdown, drainSocketCleanup } from './sockets/roomHandlers.js';
import { drainSocketHandlers } from './sockets/handler.js';
import { recoverGames } from './services/gameService.js';
import { recoverRoomExpiryTimers } from './game/roomExpiry.js';
import { startCleanupScheduler, sweepStaleRooms } from './services/cleanupService.js';
import { startEventLoopMonitor, stopEventLoopMonitor } from './utils/metrics.js';
import { logger } from './utils/logger.js';

function isAllowedOrigin(origin) {
  return !origin || config.corsOrigins.includes('*') || config.corsOrigins.includes(origin);
}

const app = createApp();
const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) return callback(null, true);
      return callback(new Error('Origin not allowed'));
    },
    credentials: true,
  },
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 100 * 1024,
});

initSockets(io);

let shuttingDown = false;
let stopCleanup = null;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  stopCleanup?.();
  stopEventLoopMonitor();

  const forceExit = setTimeout(() => {
    logger.error('graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 10000);
  forceExit.unref();

  try {
    prepareSocketShutdown();
    await drainSocketHandlers(5000);
    await new Promise((resolve) => io.close(resolve));
    await drainSocketCleanup();
    await disconnectDB();
    clearTimeout(forceExit);
    logger.info('shutdown complete');
    process.exit(0);
  } catch (error) {
    logger.error({ error }, 'shutdown failed');
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {
  logger.error({ error }, 'unhandled promise rejection');
});

process.on('uncaughtException', (error) => {
  logger.fatal({ error }, 'uncaught exception');
  shutdown('uncaughtException');
});

async function main() {
  startEventLoopMonitor();
  await connectDB();

  const recovery = await recoverGames();
  logger.info(recovery, 'active game recovery complete');

  const expiryRecovery = await recoverRoomExpiryTimers();
  if (expiryRecovery.scanned > 0) {
    logger.info(expiryRecovery, 'persistent room expiry recovery complete');
  }

  const swept = await sweepStaleRooms();
  if (swept.cancelled > 0) logger.info(swept, 'stale lobbies cleaned on boot');
  stopCleanup = startCleanupScheduler();

  httpServer.listen(config.port, () => {
    logger.info(
      { port: config.port, env: config.nodeEnv, corsOrigins: config.corsOrigins },
      'quiz-arena listening',
    );
  });
}

main().catch((error) => {
  logger.fatal({ error }, 'failed to start server');
  process.exit(1);
});
