import mongoose from 'mongoose';
import { ZodError } from 'zod';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { config } from '../config/env.js';
import { formatZodIssues } from './validate.js';

export function notFoundHandler(req, _res, next) {
  next(new ApiError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}

export function errorHandler(error, req, res, _next) {
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Something went wrong';
  let details;

  if (error instanceof ApiError) {
    status = error.status;
    code = error.code;
    message = error.message;
    details = error.details;
  } else if (error instanceof ZodError) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Invalid request';
    details = formatZodIssues(error);
  } else if (error instanceof mongoose.Error.ValidationError) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Invalid request';
    details = Object.values(error.errors).map((entry) => ({
      path: entry.path,
      message: entry.message,
    }));
  } else if (error instanceof mongoose.Error.CastError) {
    status = 400;
    code = 'INVALID_ID';
    message = 'Invalid identifier';
  } else if (error?.type === 'entity.parse.failed') {
    status = 400;
    code = 'INVALID_JSON';
    message = 'Request body is not valid JSON';
  } else if (error?.type === 'entity.too.large') {
    status = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request body is too large';
  } else if (error?.code === 11000) {
    status = 409;
    code = 'CONFLICT';
    message = 'Resource already exists';
  }

  if (status >= 500) {
    logger.error({ error, requestId: req.id, userId: req.user?.id }, 'Unhandled request error');
  }

  const body = { error: { code, message } };
  if (details) body.error.details = details;
  if (!config.isProduction && status >= 500) body.error.stack = error.stack;

  res.status(status).json(body);
}

export default errorHandler;
