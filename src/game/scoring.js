/**
 * Server-authoritative scoring.
 *
 *   points = base * (1 - 0.5 * responseTime / timeLimit)
 *
 * clamped to [base / 2, base]. A wrong answer scores zero. The caller must
 * pass a server-computed response time; a client timestamp is never trusted.
 */
export function calculatePoints({ isCorrect, base, responseTimeMs, timeLimitSec }) {
  if (!isCorrect) return 0;

  const limitMs = timeLimitSec * 1000;
  if (!Number.isFinite(limitMs) || limitMs <= 0) return base;

  const safeResponseTime = Math.max(0, Math.min(responseTimeMs, limitMs));
  const raw = Math.round(base * (1 - 0.5 * (safeResponseTime / limitMs)));
  const minimum = Math.round(base / 2);

  return Math.max(minimum, Math.min(base, raw));
}

export default calculatePoints;
