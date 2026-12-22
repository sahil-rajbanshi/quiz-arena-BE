import { ZodError } from 'zod';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { formatZodIssues } from '../middleware/validate.js';
import { isThrottled } from './throttle.js';

const inFlight = new Set();
let draining = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stop accepting new socket events and wait for handlers that are already
 * running to send their acknowledgements. Called before io.close() on SIGTERM.
 */
export async function drainSocketHandlers(timeoutMs = 5000) {
  draining = true;
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size > 0 && Date.now() < deadline) {
    await sleep(20);
  }
}

export function resetSocketHandlerState() {
  draining = false;
  inFlight.clear();
}

export function inFlightHandlerCount() {
  return inFlight.size;
}

/**
 * Register a socket event with Zod validation, throttling and a consistent
 * acknowledgement shape: { ok: true, data } or { ok: false, error }.
 */
export function registerHandler(socket, event, { schema, throttle, handler }) {
  socket.on(event, (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};

    if (draining) {
      respond({
        ok: false,
        error: { code: 'SERVER_SHUTTING_DOWN', message: 'Server is shutting down' },
      });
      return;
    }

    const task = (async () => {
      try {
        if (throttle && isThrottled(socket, event, throttle)) {
          throw ApiError.tooManyRequests('RATE_LIMITED', 'Too many events, slow down');
        }

        const data = schema ? schema.parse(payload ?? {}) : (payload ?? {});
        const result = await handler(socket, data);

        logger.debug(
          { event, userId: socket.data.user?.id, roomCode: socket.data.roomCode },
          'socket event',
        );

        respond({ ok: true, data: result ?? null });
      } catch (error) {
        if (error instanceof ZodError) {
          respond({
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Invalid payload',
              details: formatZodIssues(error),
            },
          });
          return;
        }

        if (error instanceof ApiError) {
          respond({
            ok: false,
            error: {
              code: error.code,
              message: error.message,
              ...(error.details ? { details: error.details } : {}),
            },
          });
          return;
        }

        logger.error(
          {
            error,
            event,
            userId: socket.data.user?.id,
            roomCode: socket.data.roomCode,
          },
          'socket handler failed',
        );

        respond({
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' },
        });
      }
    })();

    inFlight.add(task);
    task.finally(() => inFlight.delete(task));
  });
}

export default registerHandler;
