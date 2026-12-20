import { Room } from '../models/room.js';
import { Answer } from '../models/answer.js';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { closeRoom, getIO } from '../sockets/emitter.js';

const SWEEP_INTERVAL_MS = 60 * 1000;

async function codesWithLiveSockets(codes) {
  const io = getIO();
  if (!io || codes.length === 0) return new Set();

  const sockets = await io.in(codes).fetchSockets();
  return new Set(sockets.map((socket) => socket.data.roomCode).filter(Boolean));
}

/**
 * Cancel lobbies that have had no connected player and no live socket in the
 * room channel for longer than staleMs. The TTL index is the final backstop;
 * this only makes abandoned lobbies close (and frees their codes) sooner.
 * Answers, if any, are removed with the lobby.
 */
export async function cleanupStaleLobbies({
  now = new Date(),
  staleMs = config.staleLobbyMs,
} = {}) {
  const cutoff = new Date(now.getTime() - staleMs);
  const filter = {
    status: 'lobby',
    updatedAt: { $lt: cutoff },
    'players.connected': { $ne: true },
  };

  const candidates = await Room.find(filter).select('_id code');
  const live = await codesWithLiveSockets(candidates.map((room) => room.code));

  let cancelled = 0;
  let answersDeleted = 0;

  for (const candidate of candidates) {
    // A connected host is an observer and is not listed in players, so the
    // socket channel is the source of truth for "someone is still here".
    if (live.has(candidate.code)) continue;

    const result = await Room.updateOne(
      { ...filter, _id: candidate._id },
      { $set: { status: 'cancelled' } },
    );
    if (result.modifiedCount === 0) continue;

    cancelled += 1;
    closeRoom(candidate.code, { code: candidate.code, reason: 'expired' });

    const deleted = await Answer.deleteMany({ room: candidate._id });
    answersDeleted += deleted.deletedCount ?? 0;

    logger.info({ roomCode: candidate.code }, 'stale lobby cancelled');
  }

  return { scanned: candidates.length, cancelled, answersDeleted };
}

/**
 * Safety net for rooms that were cancelled by an earlier crash or a code path
 * that did not remove their answers. Cheap because status is indexed.
 */
export async function purgeCancelledAnswers() {
  const cancelledRooms = await Room.find({ status: 'cancelled' }).select('_id');
  if (cancelledRooms.length === 0) return { answersDeleted: 0 };

  const deleted = await Answer.deleteMany({
    room: { $in: cancelledRooms.map((room) => room._id) },
  });
  return { answersDeleted: deleted.deletedCount ?? 0 };
}

export async function sweepStaleRooms(options = {}) {
  const lobbies = await cleanupStaleLobbies(options);
  const purged = await purgeCancelledAnswers();
  return {
    scanned: lobbies.scanned,
    cancelled: lobbies.cancelled,
    answersDeleted: lobbies.answersDeleted + purged.answersDeleted,
  };
}

/**
 * Periodic sweep. The timer is unref'd so it never keeps the process alive on
 * its own, and the returned function stops it during graceful shutdown.
 */
export function startCleanupScheduler(intervalMs = SWEEP_INTERVAL_MS) {
  const timer = setInterval(() => {
    sweepStaleRooms().catch((error) => {
      logger.error({ error }, 'stale room sweep failed');
    });
  }, intervalMs);

  timer.unref?.();

  return function stopCleanupScheduler() {
    clearInterval(timer);
  };
}
