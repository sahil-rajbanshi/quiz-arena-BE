import { ApiError } from '../utils/ApiError.js';
import { verifyAccessToken } from '../utils/authTokens.js';

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header) {
    throw new ApiError(401, 'AUTH_MISSING', 'Authentication required');
  }

  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    throw new ApiError(401, 'AUTH_MALFORMED', 'Authorization header must be "Bearer <token>"');
  }

  return parts[1];
}

export function authenticate(req, _res, next) {
  try {
    const token = extractBearerToken(req);
    const payload = verifyAccessToken(token);
    req.user = { id: payload.sub, username: payload.username };
    next();
  } catch (error) {
    if (error instanceof ApiError) return next(error);
    if (error?.name === 'TokenExpiredError') {
      return next(new ApiError(401, 'AUTH_EXPIRED', 'Access token has expired'));
    }
    return next(new ApiError(401, 'AUTH_INVALID', 'Invalid access token'));
  }
}

/**
 * Public routes still resolve the caller when a token is present, so they can
 * return owner-only fields (for example correctIndex) without a second route.
 */
export function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return authenticate(req, res, next);
}

export default authenticate;
