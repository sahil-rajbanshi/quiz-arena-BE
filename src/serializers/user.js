/**
 * Response shapes for users and quizzes. Keeping them in one place means a
 * private field can only leak if it is added here deliberately.
 */

export function toPublicUser(user) {
  if (!user) return null;
  return {
    id: user._id.toString(),
    username: user.username,
    avatarUrl: user.avatarUrl ?? null,
    stats: {
      gamesPlayed: user.stats?.gamesPlayed ?? 0,
      gamesWon: user.stats?.gamesWon ?? 0,
      totalScore: user.stats?.totalScore ?? 0,
    },
    createdAt: user.createdAt,
  };
}

export function toPrivateUser(user) {
  return {
    ...toPublicUser(user),
    email: user.email,
  };
}

export default toPublicUser;
