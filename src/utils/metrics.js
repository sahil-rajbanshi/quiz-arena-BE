// Lightweight process metrics for /health and the load test. No dependencies:
// a coarse interval measures how late it fires, which is enough to spot an
// event loop that is falling behind during a game burst.

const SAMPLE_INTERVAL_MS = 500;

let timer = null;
let lastTick = 0;
let currentLagMs = 0;
let maxLagMs = 0;

export function startEventLoopMonitor() {
  if (timer) return;
  lastTick = Date.now();
  timer = setInterval(() => {
    const now = Date.now();
    const lag = Math.max(0, now - lastTick - SAMPLE_INTERVAL_MS);
    currentLagMs = lag;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, SAMPLE_INTERVAL_MS);
  timer.unref?.();
}

export function stopEventLoopMonitor() {
  if (timer) clearInterval(timer);
  timer = null;
  currentLagMs = 0;
  maxLagMs = 0;
}

export function eventLoopLag() {
  return { currentMs: currentLagMs, maxMs: maxLagMs };
}

export function memoryUsageMb() {
  const usage = process.memoryUsage();
  return {
    rss: Math.round((usage.rss / 1048576) * 10) / 10,
    heapUsed: Math.round((usage.heapUsed / 1048576) * 10) / 10,
  };
}
