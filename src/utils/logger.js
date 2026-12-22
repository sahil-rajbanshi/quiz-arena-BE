import pino from 'pino';
import { config } from '../config/env.js';

export const logger = pino({
  level: config.logLevel,
  base: { service: 'quiz-arena', env: config.nodeEnv },
  serializers: {
    error: pino.stdSerializers.err,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.refreshToken',
      '*.token',
      '*.invite.token',
    ],
    censor: '[REDACTED]',
  },
});

export default logger;
