/**
 * Error that is safe to send to a client. Anything that is not an ApiError is
 * treated as an internal error and hidden behind a generic 500 response.
 */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, ApiError);
  }

  static badRequest(code, message, details) {
    return new ApiError(400, code, message, details);
  }

  static unauthorized(code, message) {
    return new ApiError(401, code, message);
  }

  static forbidden(code, message) {
    return new ApiError(403, code, message);
  }

  static notFound(code, message) {
    return new ApiError(404, code, message);
  }

  static conflict(code, message, details) {
    return new ApiError(409, code, message, details);
  }

  static tooManyRequests(code = 'RATE_LIMITED', message = 'Too many requests') {
    return new ApiError(429, code, message);
  }

  static serviceUnavailable(code, message) {
    return new ApiError(503, code, message);
  }
}

export default ApiError;
