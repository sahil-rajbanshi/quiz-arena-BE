function idOf(value) {
  if (!value) return null;
  return value._id?.toString?.() ?? value.toString?.() ?? null;
}

export function serializeLeaderboard(players = []) {
  return [...players]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return new Date(a.joinedAt).getTime() - new Date(b.joinedAt).getTime();
    })
    .map((player, index) => ({
      rank: index + 1,
      userId: idOf(player.user),
      username: player.username,
      score: player.score,
      connected: player.connected,
    }));
}

export function serializePlayers(players = []) {
  return players.map((player) => ({
    userId: idOf(player.user),
    username: player.username,
    score: player.score,
    connected: player.connected,
    joinedAt: player.joinedAt,
  }));
}

export function serializeRoomPreview(room, inviteStatus) {
  const playerCount = room.players?.length ?? 0;
  const maxPlayers = room.settings?.maxPlayers ?? 0;
  const timeExpired =
    room.status === 'expired' ||
    Boolean(room.persistent && room.roomExpiresAt && new Date(room.roomExpiresAt) <= new Date());

  return {
    code: room.code,
    status: room.status,
    quiz: {
      id: idOf(room.quiz),
      title: room.quiz?.title ?? room.quizTitle ?? null,
      category: room.quiz?.category ?? null,
    },
    host: {
      id: idOf(room.host),
      username: room.host?.username ?? null,
    },
    players: {
      count: playerCount,
      max: maxPlayers,
    },
    joinable: room.status === 'lobby' && playerCount < maxPlayers && !timeExpired,
    inviteStatus,
    persistent: Boolean(room.persistent),
    roomExpiresAt: room.roomExpiresAt ?? null,
    timeExpired,
    createdAt: room.createdAt,
  };
}

/**
 * State shared with the lobby and reconnecting players. When the room is
 * active, `questions` must have been selected so the current question can be
 * included without its correct answer.
 */
export function serializeRoomState(
  room,
  { userId, answeredCurrent = false, selectedIndex = null, isHost = false } = {},
) {
  const player = room.players?.find((entry) => idOf(entry.user) === String(userId));
  const questions = Array.isArray(room.questions) ? room.questions : [];
  const index = room.currentQuestion?.index ?? -1;
  const question = room.status === 'active' && index >= 0 ? questions[index] : null;

  return {
    code: room.code,
    status: room.status,
    quizTitle: room.quizTitle,
    quizId: idOf(room.quiz),
    hostId: idOf(room.host),
    persistent: Boolean(room.persistent),
    roomExpiresAt: room.roomExpiresAt ?? null,
    roomExpiredAt: room.roomExpiredAt ?? null,
    canExtend: Boolean(
      isHost && room.status !== 'cancelled' && (room.persistent || room.status !== 'finished'),
    ),
    settings: {
      maxPlayers: room.settings?.maxPlayers,
      interludeSec: room.settings?.interludeSec,
      hostPlays: Boolean(room.settings?.hostPlays),
      roomTimeLimitMin: room.settings?.roomTimeLimitMin ?? null,
    },
    players: serializePlayers(room.players),
    leaderboard: serializeLeaderboard(room.players),
    you: {
      id: String(userId),
      username: player?.username ?? null,
      score: player?.score ?? 0,
      isHost,
      isPlaying: Boolean(player),
      answeredCurrent,
      selectedIndex,
    },
    currentQuestion: question
      ? {
          id: idOf(question._id),
          index,
          total: questions.length,
          text: question.text,
          options: question.options,
          timeLimitSec: question.timeLimitSec,
          points: question.points,
          startedAt: room.currentQuestion.startedAt,
          endsAt: room.currentQuestion.endsAt,
          closed: room.currentQuestion.closed,
          answered: answeredCurrent,
          ...(room.currentQuestion.closed
            ? {
                correctIndex: question.correctIndex,
                correctOption: question.options[question.correctIndex],
              }
            : {}),
        }
      : null,
    startedAt: room.startedAt,
    finishedAt: room.finishedAt,
    serverNow: new Date(),
  };
}

/**
 * Broadcast shape for lobby changes. No questions, no invite token, no
 * correct answers.
 */
export function serializeRoomUpdate(room) {
  return {
    code: room.code,
    status: room.status,
    quizTitle: room.quizTitle,
    quizId: idOf(room.quiz),
    hostId: idOf(room.host),
    persistent: Boolean(room.persistent),
    roomExpiresAt: room.roomExpiresAt ?? null,
    roomExpiredAt: room.roomExpiredAt ?? null,
    settings: {
      maxPlayers: room.settings?.maxPlayers,
      interludeSec: room.settings?.interludeSec,
      hostPlays: Boolean(room.settings?.hostPlays),
      roomTimeLimitMin: room.settings?.roomTimeLimitMin ?? null,
    },
    players: serializePlayers(room.players),
    startedAt: room.startedAt,
    finishedAt: room.finishedAt,
    serverNow: new Date(),
  };
}

export function serializeResults(room) {
  return {
    code: room.code,
    quizTitle: room.quizTitle,
    quizId: idOf(room.quiz),
    status: room.status,
    finishedAt: room.finishedAt,
    totalQuestions: Array.isArray(room.questions) ? room.questions.length : null,
    leaderboard: serializeLeaderboard(room.players),
  };
}
