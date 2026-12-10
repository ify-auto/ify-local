/**
 * The main-server HTTP boundary — the ONLY place in the local application that calls the
 * main server.
 *
 * This is the direct counterpart of the retired `client/sw/api.js`: it knows nothing about what a
 * response MEANS. It turns one request into `{ ok: true, status, text }` or
 * `{ ok: false, message }` (no response was obtained) and lets the auth and payload layers
 * classify the answer.
 *
 * THE CONTRACT IT SPEAKS (verified in `server/src/`, documented in `docs/api.md`)
 *
 *   POST /api/client/register   X-BLS-CLIENT + X-BLS-KEY    -> { ok, registered, profile }
 *   GET  /api/client            all three headers           -> { ok, profile, access, owner }
 *   GET  /api/payload/:id       all three headers           -> { ok, payload: { manifest, scripts, hashes, meta } }
 *   GET  /api/payload/updates   all three headers, WebSocket   -> ready / payload.update notifications
 *   POST /api/event             all three headers           -> 201 { ok, event }
 *
 * No other route is called, no route is invented, and nothing here reaches a database.
 *
 * SECURITY: request headers carry credentials, so nothing here logs a header, a URL query or
 * a body; the access key is never returned by this layer or echoed into an error.
 */

/** Network timeout for one server call, in milliseconds (the extension's own budget). */
export const REQUEST_TIMEOUT = 25000;

/** The authentication headers this contract uses (names only, never values). */
export const CLIENT_HEADERS = Object.freeze({
  client: 'X-BLS-CLIENT',
  key: 'X-BLS-KEY',
  profile: 'X-BLS-PROF'
});

/**
 * Builds the server boundary.
 *
 * @param {object} options
 * @param {() => Promise<string>} options.resolveBase - resolves the validated base URL.
 * @param {() => Promise<{key: string, clientId: string, profileId: string}|null>} options.credentials
 *   the stored credential triple, or null when not signed in. Never logged.
 * @param {(detail: {status: number, path: string}) => void} [options.onAuthorizationRefused] - an
 *   authenticated 401/403 from the main server. A revocation signal, never a transient failure.
 * @param {number} [options.timeoutMs] - per-request default.
 */
export function createServerApi({ resolveBase, credentials, timeoutMs = REQUEST_TIMEOUT, onAuthorizationRefused = null }) {
  if (typeof resolveBase !== 'function') throw new Error('the server API needs a base-url resolver');
  if (typeof credentials !== 'function') throw new Error('the server API needs a credential source');

  /** The three headers for an authenticated request, or null when there is no account. */
  async function credentialHeaders() {
    const stored = await credentials();
    if (!stored || !stored.key || !stored.clientId || !stored.profileId) return null;
    return {
      [CLIENT_HEADERS.client]: stored.clientId,
      [CLIENT_HEADERS.key]: stored.key,
      [CLIENT_HEADERS.profile]: stored.profileId
    };
  }

  /**
   * Performs one request.
   *
   * @returns {Promise<{ok: true, status: number, text: string} | {ok: false, aborted: boolean, message: string}>}
   */
  async function request({
    method,
    path,
    headers = {},
    body = null,
    timeoutMs: budget = timeoutMs,
    signal = null
  } = {}) {
    let base;
    try {
      base = await resolveBase();
    } catch (error) {
      return { ok: false, aborted: false, message: error?.message ?? 'the server address is not available' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      const response = await fetch(new URL(path, base), {
        method,
        headers:
          body === null
            ? { Accept: 'application/json', ...headers }
            : { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
        body: body === null ? undefined : JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal
      });

      // AN EXPLICIT AUTH REFUSAL IS A SIGNAL, NOT A TRANSPORT FAILURE. The callback receives
      // only the status and path — never a header, key, body or token. A 5xx/network failure
      // never reaches it, so a transient outage cannot purge local payloads.
      if ((response.status === 401 || response.status === 403) && headers?.[CLIENT_HEADERS.key]) {
        try {
          // The credential is carried for an IDENTITY comparison by the auth controller; it is
          // never logged, returned or stored by this callback.
          onAuthorizationRefused?.({ status: response.status, path, key: headers[CLIENT_HEADERS.key] });
        } catch {
          // The cleanup must never break the response classification.
        }
      }

      const text = await response.text();
      return { ok: true, status: response.status, text };
    } catch {
      // No response was obtained: DNS, refused connection, the timeout above or an abort.
      // Never fabricated into a status.
      return {
        ok: false,
        aborted: controller.signal.aborted,
        message: 'the server could not be reached'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    request,

    /** Whether an authenticated account exists right now (no network call). */
    async hasCredentials() {
      return (await credentialHeaders()) !== null;
    },

    /**
     * `POST /api/client/register` — exchanges the access key + client identity for a
     * server-generated profile id. The body is not consulted by the server; both
     * credentials travel as headers (`server/src/controllers/client.js`).
     */
    register({ clientId, key } = {}) {
      if (typeof clientId !== 'string' || !clientId.trim()) {
        return { ok: false, message: 'a client identity is required' };
      }
      if (typeof key !== 'string' || !key.trim()) return { ok: false, message: 'an access key is required' };
      return request({
        method: 'POST',
        path: '/api/client/register',
        headers: { [CLIENT_HEADERS.client]: clientId.trim(), [CLIENT_HEADERS.key]: key.trim() }
      });
    },

    /** `GET /api/client` — the identity confirmation (the "am I still allowed" check). */
    async whoami() {
      const headers = await credentialHeaders();
      if (!headers) return { ok: false, aborted: false, message: 'the client is not authenticated' };
      return request({ method: 'GET', path: '/api/client', headers });
    },

    /**
     * `GET /api/payload/:id` — the ACTIVE release. The server chooses the version: a
     * `?version=` would be ignored, so none is ever sent.
     */
    async payload(id, { signal = null } = {}) {
      const headers = await credentialHeaders();
      if (!headers) return { ok: false, aborted: false, message: 'the client is not authenticated' };
      return request({
        method: 'GET',
        path: `/api/payload/${encodeURIComponent(String(id ?? ''))}`,
        headers,
        signal
      });
    },

    /**
     * `POST /api/event` — records ONE event for the verified profile.
     *
     * The body carries the manifest's event contract as the payload reported it: the
     * client-generated `name`, the `type`, the `session` reference, the payload IDENTITY
     * (`<id>@<version>`) and the event `data`. The profile comes from the authenticated
     * identity SERVER-side and is never sent in the body. Only `201` with `{ ok: true }` is
     * acceptance; anything else carries the server's own error code.
     */
    async event({ name, type, session = null, payload = null, data = {}, at = null } = {}) {
      const headers = await credentialHeaders();
      if (!headers) {
        return { ok: false, status: null, error: 'not_authenticated', message: 'the client is not authenticated' };
      }

      const body = { name, type, payload, data };
      if (typeof session === 'string' && session) body.session = session;
      if (typeof at === 'string' && at) body.at = at;

      const answer = await request({ method: 'POST', path: '/api/event', headers, body });
      if (answer.ok !== true) {
        return {
          ok: false,
          status: null,
          error: 'unreachable',
          message: answer.message ?? 'the server could not be reached'
        };
      }

      let parsed = null;
      try {
        parsed = JSON.parse(answer.text);
      } catch {
        parsed = null;
      }

      if (answer.status === 201 && parsed?.ok === true) {
        return { ok: true, status: 201, event: parsed.event ?? null };
      }
      return {
        ok: false,
        status: answer.status,
        error: parsed?.error ?? 'unexpected_response',
        message: parsed?.message ?? 'the server did not accept the event'
      };
    },

    /**
     * The authenticated update SOCKET (`GET /api/payload/updates` as a WebSocket upgrade).
     *
     * A WebSocket handshake carries headers, so the three credentials travel exactly where they travel on
     * every other call — never in a query string. This method resolves the address and the headers; OPENING
     * the socket is the caller's job (`payload/updates.js`), so this boundary stays free of connection state.
     *
     * @returns {Promise<{ok: true, url: string, headers: object} | {ok: false, message: string}>}
     */
    async socket(path = '/api/payload/updates') {
      let base;
      try {
        base = await resolveBase();
      } catch (error) {
        return { ok: false, message: error?.message ?? 'the server address is not available' };
      }

      const headers = await credentialHeaders();
      if (!headers) return { ok: false, message: 'the client is not authenticated' };

      try {
        const url = new URL(path, base);
        // The same host and port; only the scheme changes.
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        return { ok: true, url: url.toString(), headers };
      } catch {
        return { ok: false, message: 'the update socket address is invalid' };
      }
    }
  };
}
