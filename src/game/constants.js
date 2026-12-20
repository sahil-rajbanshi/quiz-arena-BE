// Extra time an answer may arrive after endsAt to absorb network latency.
export const ANSWER_GRACE_MS = 300;

// How long finished rooms and their answers are kept for review.
export const ROOM_RETENTION_MS = 24 * 60 * 60 * 1000;

// How long a lobby survives after its invite link expires.
export const LOBBY_RETENTION_MS = 60 * 60 * 1000;
