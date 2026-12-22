import { ApiError } from '../utils/ApiError.js';

export function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

/**
 * Validate params, query and body against strict Zod schemas. Parsed values
 * replace the originals, so controllers receive coerced, trimmed data.
 */
export function validate(schemas = {}) {
  return function validateRequest(req, _res, next) {
    try {
      for (const key of ['params', 'query', 'body']) {
        if (!schemas[key]) continue;

        const result = schemas[key].safeParse(req[key] ?? {});
        if (!result.success) {
          throw new ApiError(
            400,
            'VALIDATION_ERROR',
            'Invalid request',
            formatZodIssues(result.error),
          );
        }
        req[key] = result.data;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export default validate;
