// Extra time an answer may arrive after endsAt to absorb network latency.
export const ANSWER_GRACE_MS = 300;

// How long finished rooms and their answers are kept for review.
export const ROOM_RETENTION_MS = 24 * 60 * 60 * 1000;

// How long a lobby survives after its invite link expires.
export const LOBBY_RETENTION_MS = 60 * 60 * 1000;

// Maximum single room time limit or extension request (7 days in minutes).
export const ROOM_TIME_LIMIT_MAX_MIN = 10080;

// Maximum accumulated room time limit stored on a room (1 year in minutes).
export const ROOM_TIME_LIMIT_TOTAL_MAX_MIN = 525600;

// Maximum length of a single room chat message.
export const CHAT_MESSAGE_MAX_LENGTH = 500;
