export function serializeMessage(message, roomCode) {
  return {
    id: message._id.toString(),
    code: roomCode,
    senderId: message.sender?.toString?.() ?? String(message.sender),
    username: message.username,
    isHost: Boolean(message.isHost),
    text: message.text,
    createdAt: message.createdAt,
  };
}
