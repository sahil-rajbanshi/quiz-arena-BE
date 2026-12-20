let ioRef = null;

export function setIO(io) {
  ioRef = io;
}

export function getIO() {
  return ioRef;
}

export function emitToRoom(code, event, payload) {
  ioRef?.to(code).emit(event, payload);
}

/**
 * Tell everyone the room is gone, then remove their sockets from the channel.
 * The connections stay open so clients can navigate elsewhere.
 */
export function closeRoom(code, payload = {}) {
  if (!ioRef) return;
  ioRef.to(code).emit('room:closed', payload);
  ioRef.in(code).socketsLeave(code);
}
