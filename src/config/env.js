import 'dotenv/config';
import { z } from 'zod';

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    MONGO_URI: z
      .string()
      .min(1)
      .refine((value) => /^mongodb(\+srv)?:\/\//.test(value), {
        message: 'must start with mongodb:// or mongodb+srv://',
      }),

    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().min(1).max(1440).default(15),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),

    APP_BASE_URL: z.string().url().default('http://localhost:5173'),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),

    INVITE_TTL_MIN_DEFAULT: z.coerce.number().int().min(5).max(1440).default(30),
    INVITE_TTL_MIN_MAX: z.coerce.number().int().min(5).max(1440).default(1440),

    HOST_GRACE_SEC: z.coerce.number().int().min(0).max(600).default(30),
    STALE_LOBBY_SEC: z.coerce.number().int().min(1).max(86400).default(600),

    AUTH_RATE_MAX: z.coerce.number().int().min(1).default(10),
    ROOM_CREATE_RATE_MAX: z.coerce.number().int().min(1).default(20),
    ROOM_PREVIEW_RATE_MAX: z.coerce.number().int().min(1).default(120),
    API_RATE_MAX: z.coerce.number().int().min(1).default(600),
  })
  .superRefine((env, ctx) => {
    if (env.INVITE_TTL_MIN_DEFAULT > env.INVITE_TTL_MIN_MAX) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['INVITE_TTL_MIN_DEFAULT'],
        message: 'must be less than or equal to INVITE_TTL_MIN_MAX',
      });
    }

    if (env.NODE_ENV === 'production') {
      for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
        if (/replace-me|changeme|change-me/i.test(env[key])) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'must not use the example placeholder in production',
          });
        }
      }
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const lines = parsed.error.issues.map(
    (issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`,
  );
  console.error(`Invalid environment configuration:\n${lines.join('\n')}`);
  console.error('Copy .env.example to .env and fill in the required values.');
  process.exit(1);
}

const env = parsed.data;

export const config = Object.freeze({
  nodeEnv: env.NODE_ENV,
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  logLevel: env.LOG_LEVEL,

  mongoUri: env.MONGO_URI,

  jwtSecret: env.JWT_SECRET,
  jwtRefreshSecret: env.JWT_REFRESH_SECRET,
  accessTokenTtlMin: env.ACCESS_TOKEN_TTL_MIN,
  refreshTokenTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
  bcryptRounds: env.BCRYPT_ROUNDS,

  appBaseUrl: env.APP_BASE_URL,
  corsOrigins: env.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),

  inviteTtlMinDefault: env.INVITE_TTL_MIN_DEFAULT,
  inviteTtlMinMax: env.INVITE_TTL_MIN_MAX,

  hostGraceSec: env.HOST_GRACE_SEC,
  staleLobbyMs: env.STALE_LOBBY_SEC * 1000,

  rateLimit: {
    authMax: env.AUTH_RATE_MAX,
    roomCreateMax: env.ROOM_CREATE_RATE_MAX,
    roomPreviewMax: env.ROOM_PREVIEW_RATE_MAX,
    apiMax: env.API_RATE_MAX,
  },
});

export default config;
