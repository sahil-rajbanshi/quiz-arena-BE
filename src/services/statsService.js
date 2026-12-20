import { Room } from '../models/room.js';
import { User } from '../models/user.js';
import { serializeLeaderboard } from '../serializers/room.js';

/**
 * Apply the end-of-game counters exactly once per finished room. The
 * statsAppliedAt field is claimed atomically before any user is updated, so a
 * duplicate finish or a restart cannot double-count a game.
 *
 * Returns true when this call performed the update, false when it was already
 * applied (or the room is not finished).
 */
export async function applyGameStats(room) {
  const claimed = await Room.findOneAndUpdate(
    { _id: room._id, status: 'finished', statsAppliedAt: null },
    { $set: { statsAppliedAt: new Date() } },
    { new: false },
  );

  if (!claimed) return false;

  const leaderboard = serializeLeaderboard(claimed.players);
  const topScore = leaderboard[0]?.score ?? 0;
  const winners = new Set(
    topScore > 0
      ? leaderboard.filter((entry) => entry.score === topScore).map((entry) => entry.userId)
      : [],
  );

  const operations = claimed.players.map((player) => ({
    updateOne: {
      filter: { _id: player.user },
      update: {
        $inc: {
          'stats.gamesPlayed': 1,
          'stats.gamesWon': winners.has(player.user.toString()) ? 1 : 0,
          'stats.totalScore': player.score,
        },
      },
    },
  }));

  if (operations.length > 0) {
    await User.bulkWrite(operations, { ordered: false });
  }

  return true;
}

/**
 * Recover stats for rooms that finished just before a crash. Safe to run on
 * every boot; already-claimed rooms are skipped.
 */
export async function recoverPendingStats(limit = 100) {
  const rooms = await Room.find({ status: 'finished', statsAppliedAt: null }).limit(limit);
  let applied = 0;
  for (const room of rooms) {
    if (await applyGameStats(room)) applied += 1;
  }
  return applied;
}
