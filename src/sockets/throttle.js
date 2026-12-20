/**
 * Sliding-window per-socket throttle. Returns true when the event should be
 * rejected. Memory is bounded by the number of distinct event names a client
 * emits, and the timestamps are pruned on every check.
 */
export function isThrottled(socket, key, { limit, windowMs }) {
  const now = Date.now();
  socket.data.throttle ??= {};
  const timestamps = (socket.data.throttle[key] ?? []).filter(
    (timestamp) => now - timestamp < windowMs,
  );

  if (timestamps.length >= limit) {
    socket.data.throttle[key] = timestamps;
    return true;
  }

  timestamps.push(now);
  socket.data.throttle[key] = timestamps;
  return false;
}

export default isThrottled;
