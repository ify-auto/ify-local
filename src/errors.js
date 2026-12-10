/**
 * Structured errors.
 *
 * The local API answers with the same error vocabulary the repository already uses
 * (`docs/api.md`): `{ ok: false, error: <code>, message }` plus a matching status. A
 * controller returns structured results internally; only the HTTP boundary turns one into
 * a response, and it never leaks a stack trace, a path or a credential.
 */

/** A refusal a caller can act on. */
export class LocalError extends Error {
  /**
   * @param {number} status - the HTTP status the local API answers with.
   * @param {string} code - a stable, lowercase code.
   * @param {string} message - a human sentence that never quotes a secret.
   * @param {object} [extra] - additional safe fields merged into the error body.
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'LocalError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }

  static badRequest(code, message, extra) {
    return new LocalError(400, code, message, extra);
  }

  static unauthorized(code = 'unauthorized', message = 'the local client is not authenticated') {
    return new LocalError(401, code, message);
  }

  static forbidden(code = 'forbidden', message = 'the operation is not allowed') {
    return new LocalError(403, code, message);
  }

  static notFound(code = 'not_found', message = 'the resource does not exist') {
    return new LocalError(404, code, message);
  }

  static conflict(code, message, extra) {
    return new LocalError(409, code, message, extra);
  }

  static unavailable(code = 'unavailable', message = 'the operation could not run') {
    return new LocalError(503, code, message);
  }
}

/** The error body for one error, never carrying internals. */
export function errorBody(error) {
  if (error instanceof LocalError) {
    return { ok: false, error: error.code, message: error.message, ...error.extra };
  }
  return { ok: false, error: 'internal_error', message: 'the request could not be served' };
}
