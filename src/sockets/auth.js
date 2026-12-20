import { verifyAccessToken } from '../utils/authTokens.js';

export function socketAuth(socket, next) {
  const token = socket.handshake.auth?.token;

  if (!token) {
    const error = new Error('Authentication required');
    error.data = { code: 'AUTH_MISSING' };
    return next(error);
  }

  try {
    const payload = verifyAccessToken(token);
    socket.data.user = { id: payload.sub, username: payload.username };
    return next();
  } catch (error) {
    const expired = error?.name === 'TokenExpiredError';
    const authError = new Error(expired ? 'Access token has expired' : 'Invalid access token');
    authError.data = { code: expired ? 'AUTH_EXPIRED' : 'AUTH_INVALID' };
    return next(authError);
  }
}

export default socketAuth;
