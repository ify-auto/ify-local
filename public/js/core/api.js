/**
 * The ONE way this panel talks to the local API.
 *
 * Every page goes through `request()`, so the rules are written once:
 *
 *   - only paths that `src/server.js` actually registers are called (the pages name them,
 *     `test/unit/frontend.test.js` checks each one against the Express route table);
 *   - a non-JSON answer is a failure, never a silent `null`;
 *   - a non-2xx answer becomes an `ApiError` that keeps the status, the code, the message and
 *     the method/path — the parts a user needs and an operator can act on;
 *   - a transport failure becomes a `NetworkError`, which means something different;
 *   - an aborted request stays an `AbortError`, because a cancelled read is not a failure;
 *   - nothing here logs. The API never returns a credential, and this client never prints a
 *     response body anyway.
 */

/** A refused or failed HTTP answer. */
export class ApiError extends Error {
  constructor({ status, code, message, method, path, details = null }) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.method = method;
    this.path = path;
    this.details = details;
  }
}

/** No HTTP answer at all: the local process did not reply. */
export class NetworkError extends Error {
  constructor({ method, path, message }) {
    super(message);
    this.name = 'NetworkError';
    this.method = method;
    this.path = path;
  }
}

/**
 * Performs one request and returns the parsed body.
 *
 * A 2xx body is returned as it is, INCLUDING `{ ok: false, ... }`: several local routes answer
 * 200 with a structured refusal (a variable that does not satisfy its declaration, a payload
 * that is not available). Callers branch on `body.ok`; only an HTTP failure throws.
 *
 * `raw` sends the body unchanged (a File/Blob/Buffer) instead of JSON — the file-variable upload
 * route. Its Content-Type is the file's own, supplied by `api.upload`.
 *
 * @param {string} method
 * @param {string} path
 * @param {{ body?: unknown, signal?: AbortSignal, raw?: boolean, headers?: object }} [options]
 * @returns {Promise<any>}
 */
export async function request(
  method,
  path,
  { body = undefined, signal = undefined, raw = false, headers = {} } = {}
) {
  const init = { method, headers: { Accept: 'application/json', ...headers }, signal };

  if (body !== undefined) {
    if (raw) {
      init.body = body;
    } else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new NetworkError({ method, path, message: 'the local runtime did not answer' });
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    throw new ApiError({
      status: response.status,
      code: typeof payload?.error === 'string' && payload.error ? payload.error : `http_${response.status}`,
      message:
        typeof payload?.message === 'string' && payload.message
          ? payload.message
          : `the request failed (${response.status})`,
      method,
      path,
      details: payload
    });
  }

  if (payload === null) {
    throw new ApiError({
      status: response.status,
      code: 'invalid_response',
      message: 'the answer was not JSON',
      method,
      path
    });
  }

  return payload;
}

/** The verb helpers, so a page reads `api.post('/api/sessions', {...})`. */
export const api = {
  get: (path, options) => request('GET', path, options),
  post: (path, body, options) => request('POST', path, { ...options, body: body === undefined ? {} : body }),
  put: (path, body, options) => request('PUT', path, { ...options, body }),
  patch: (path, body, options) => request('PATCH', path, { ...options, body }),
  del: (path, options) => request('DELETE', path, options),
  /**
   * One file-variable upload. The file's own type travels as `Content-Type`; the server route parses
   * the body as raw bytes and takes the declaration path and display name from the query string.
   */
  upload: (path, file, options = {}) =>
    request('POST', path, {
      ...options,
      raw: true,
      body: file,
      headers: {
        'Content-Type': file?.type || 'application/octet-stream',
        ...(options.headers ?? {})
      }
    })
};

/** Encodes one path segment (an id, a message id, a session id). */
export const seg = (value) => encodeURIComponent(String(value ?? ''));
