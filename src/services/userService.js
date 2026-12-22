import { User } from '../models/user.js';
import { Room } from '../models/room.js';
import { ApiError } from '../utils/ApiError.js';
import { toPrivateUser, toPublicUser } from '../serializers/user.js';
import { serializeLeaderboard } from '../serializers/room.js';
import { parsePagination, paginated } from '../utils/pagination.js';

export async function getMe(userId) {
  const user = await User.findById(userId);
  if (!user) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');
  return toPrivateUser(user);
}

export async function updateMe(userId, patch) {
  const update = {};
  if (patch.username !== undefined) update.username = patch.username;
  if (patch.avatarUrl !== undefined) update.avatarUrl = patch.avatarUrl;

  try {
    const user = await User.findByIdAndUpdate(
      userId,
      { $set: update },
      { new: true, runValidators: true },
    );
    if (!user) throw ApiError.unauthorized('AUTH_USER_NOT_FOUND', 'User no longer exists');
    return toPrivateUser(user);
  } catch (error) {
    if (error?.code === 11000) {
      throw ApiError.conflict('USERNAME_TAKEN', 'This username is already taken');
    }
    throw error;
  }
}

export async function getPublicUser(userId) {
  const user = await User.findById(userId).select('username avatarUrl stats createdAt');
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'User not found');
  return toPublicUser(user);
}

/**
 * Finished games the caller actually played in, newest first. Rank is
 * computed from the stored score snapshot so history does not change when a
 * player later changes their username.
 */
export async function getGameHistory(userId, query = {}) {
  const { page, limit, skip } = parsePagination(query);

  const filter = { status: 'finished', 'players.user': userId };
  const [total, rooms] = await Promise.all([
    Room.countDocuments(filter),
    Room.find(filter)
      .select('code quizTitle players finishedAt createdAt')
      .sort({ finishedAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit),
  ]);

  const items = rooms.map((room) => {
    const leaderboard = serializeLeaderboard(room.players);
    const me = leaderboard.find((entry) => entry.userId === String(userId));
    return {
      code: room.code,
      quizTitle: room.quizTitle,
      score: me?.score ?? 0,
      rank: me?.rank ?? null,
      totalPlayers: leaderboard.length,
      finishedAt: room.finishedAt,
      playedAt: room.finishedAt ?? room.createdAt,
    };
  });

  return paginated(items, { page, limit, total });
}
