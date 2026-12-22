import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uri = fs.readFileSync(path.join(here, '.tmp', 'mongo-uri'), 'utf8').trim();

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';

process.env.MONGO_URI = uri;
process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-characters-long';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-at-least-32-characters-long';
process.env.ACCESS_TOKEN_TTL_MIN = '15';
process.env.REFRESH_TOKEN_TTL_DAYS = '30';
process.env.BCRYPT_ROUNDS = '4';

process.env.APP_BASE_URL = 'http://localhost:3000';
process.env.CORS_ORIGINS = 'http://localhost:3000';

process.env.INVITE_TTL_MIN_DEFAULT = '30';
process.env.INVITE_TTL_MIN_MAX = '1440';
process.env.HOST_GRACE_SEC = '2';
process.env.STALE_LOBBY_SEC = '600';

// Keep route-level limits out of the way of functional tests; the limiter
// itself is tested directly with a small limit.
process.env.AUTH_RATE_MAX = '1000';
process.env.ROOM_CREATE_RATE_MAX = '1000';
process.env.ROOM_PREVIEW_RATE_MAX = '1000';
process.env.API_RATE_MAX = '100000';
