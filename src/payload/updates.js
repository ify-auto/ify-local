/**
 * The upstream payload-update SOCKET — a WebSocket client, notifications only.
 *
 * `GET /api/payload/updates` was a Server-Sent Events stream; it is now a WebSocket upgrade on the same
 * path, so this module was a byte reader and is now a connection manager. THE MESSAGE CONTRACT DID NOT
 * CHANGE IN SUBSTANCE: a frame is still a SIGNAL, the client still fetches and verifies the payload itself
 * through `GET /api/payload/:id` (the only place a payload is delivered), and nothing here trusts a frame
 * for content.
 *
 * THE SERVER'S FRAMES (verified in `server/src/services/payload-socket.js`)
 *   { type: 'ready',          data: { at, profile, heartbeatMs } }
 *   { type: 'payload.update', data: { kind, payloadId, version, previous, at, reconcile? } }
 *   { type: 'notification',   data: { id, event, title, message, at, data? } }
 *   { type: 'pong',           data: { at } }
 *   { type: 'error',          data: { error, message } }
 *
 * A `notification` frame is a SEPARATE LANE. It is routed to `onNotification` and never to
 * `onUpdate`: it carries no payload reference, so it must never enter the payload fetch or
 * verification pipeline. `data` is OPTIONAL — the event's own data object, present only when
 * the main-server rule that produced the notification includes it. It is handed on exactly
 * as received; this module neither validates its shape nor transforms it. A malformed
 * notification is reported and dropped exactly like any other unusable frame — the
 * connection stays open.
 *
 * CREDENTIALS TRAVEL AS HEADERS, never in the URL: the handshake carries `X-BLS-CLIENT` / `X-BLS-KEY` /
 * `X-BLS-PROF`, exactly like every other call to the main server (see `main-server.js`).
 *
 * RECONNECTION IS BOUNDED AND JITTERED
 * ------------------------------------
 * One connection at a time, one reconnect loop, capped exponential backoff with jitter so a fleet of
 * clients does not return in lockstep. A successful connection RESETS the attempt counter. A frame that does
 * not fit the envelope is REPORTED and dropped — it never kills the connection.
 *
 * MISSED NOTIFICATIONS ARE RECONCILED BY THE SERVER: on every connection the server follows `ready` with
 * the versions that are active NOW (`reconcile: true`), so a client that was offline when something was
 * published still learns it on reconnect. This module keeps no cursor — a repeat of a change it already
 * applied is suppressed by key, and a change it could not apply is retried, never remembered as done.
 *
 * WHY `ws` AND NOT THE RUNTIME'S WEBSOCKET
 * ---------------------------------------
 * A handshake has to carry the three credential HEADERS, and the WebSocket built into Node (undici) has no
 * way to send them: its constructor takes a URL and sub-protocols only. The `ws` package does, so it is the
 * implementation used here. It is not an optional nicety — with the built-in one the server would refuse
 * every connection, which is exactly the kind of silent failure this module must not have.
 */

import { WebSocket as DefaultWebSocket } from 'ws';

/** First reconnect delay. */
export const BASE_RETRY_MS = 1000;

/** The ceiling the backoff doubles towards. */
export const MAX_RETRY_MS = 60000;

/** How many attempts one outage may take before the socket gives up (Infinity: keep reconciling). */
export const MAX_ATTEMPTS = Number.POSITIVE_INFINITY;

/** The notification kinds this client accepts. */
export const KINDS = Object.freeze(['activate', 'rollback']);

/**
 * Validates one frame from the server.
 *
 * @returns {{ok: true, type: string, data: object} | {ok: false, error: string, message: string}}
 */
export function validateFrame(raw) {
  let frame = raw;

  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    try {
      frame = JSON.parse(String(raw));
    } catch {
      return { ok: false, error: 'invalid_json', message: 'the server sent a frame that is not JSON' };
    }
  }

  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    return { ok: false, error: 'invalid_frame', message: 'the server sent a frame that is not an object' };
  }
  if (typeof frame.type !== 'string' || !frame.type) {
    return { ok: false, error: 'invalid_type', message: 'the frame names no type' };
  }

  const data = frame.data && typeof frame.data === 'object' ? frame.data : {};

  if (frame.type === 'payload.update') {
    if (typeof data.payloadId !== 'string' || !data.payloadId) {
      return { ok: false, error: 'invalid_payload', message: 'the update names no payload' };
    }
    if (typeof data.version !== 'string' || !data.version) {
      return { ok: false, error: 'invalid_payload', message: 'the update names no version' };
    }
    if (!KINDS.includes(data.kind)) {
      return { ok: false, error: 'invalid_kind', message: `unknown update kind: ${data.kind}` };
    }
  }

  if (frame.type === 'notification') {
    for (const field of ['id', 'event', 'title', 'message']) {
      if (typeof data[field] !== 'string' || !data[field].trim()) {
        return { ok: false, error: 'invalid_notification', message: `the notification names no ${field}` };
      }
    }
    if (typeof data.at !== 'string' || Number.isNaN(new Date(data.at).getTime())) {
      return { ok: false, error: 'invalid_notification', message: 'the notification time is not a timestamp' };
    }
    // `data` is optional and is deliberately NOT inspected: the inbox stores whatever the
    // server sent, and the page offers a view of it. A notification without it is complete.
  }

  return { ok: true, type: frame.type, data };
}

/** The identity of a change, used to suppress a repeat of something already applied. */
export function changeKey(change) {
  if (!change || typeof change !== 'object') return null;
  return [change.kind, change.payloadId, change.version, change.previous ?? ''].join('|');
}

/**
 * The next reconnect delay: exponential, capped, and jittered.
 *
 * @param {number} attempt - 1 for the first retry.
 * @param {{baseMs?: number, maxMs?: number, random?: () => number}} [options]
 */
export function nextDelay(attempt, { baseMs = BASE_RETRY_MS, maxMs = MAX_RETRY_MS, random = Math.random } = {}) {
  const step = Math.max(1, Math.floor(attempt));
  const ceiling = Math.min(baseMs * 2 ** (step - 1), maxMs);
  // Jitter over the upper half of the window: never below half the ceiling, never above it.
  const floor = Math.floor(ceiling / 2);
  return floor + Math.floor(random() * Math.max(1, ceiling - floor));
}


/**
 * A bounded, reconciling subscription to the payload-update socket.
 *
 * @param {object} options
 * @param {{socket: Function}} options.api - the main-server boundary (`main-server.js`).
 * @param {(change: object) => (void|Promise<object|void>)} [options.onUpdate] - a replacement notification.
 * @param {(notification: object) => (void|Promise<object|void>)} [options.onNotification] - a standard
 *   user notification. It is NEVER handed to `onUpdate`: the two lanes stay apart.
 * @param {(ready: object) => void} [options.onReady]
 * @param {(state: object) => void} [options.onState] - every connection-state change.
 * @param {(detail: {status: number, path: string, key: string|null}) => void} [options.onAuthorizationRefused] - a
 *   main-server refusal. It is a revocation signal; transport failures never call it. `key` is for an
 *   in-memory identity comparison by the auth controller and is never logged.
 * @param {Function} [options.socketFactory] - the WebSocket implementation (tests inject one).
 */
export function createUpdateSocket({
  api,
  onUpdate = null,
  onNotification = null,
  onReady = null,
  onState = null,
  onAuthorizationRefused = null,
  socketFactory = null,
  retryMs = BASE_RETRY_MS,
  maxRetryMs = MAX_RETRY_MS,
  maxAttempts = MAX_ATTEMPTS,
  random = Math.random,
  now = () => new Date()
} = {}) {
  if (!api || typeof api.socket !== 'function') throw new Error('the update socket needs the server API');

  let running = false;
  let socket = null;
  let waiting = null;
  let attempts = 0;
  let applied = null;
  /** A start/stop generation, so an old socket close cannot clobber a newer start. */
  let generation = 0;

  const state = { state: 'idle', reconnects: 0, lastEventAt: null, error: null, received: 0, applied: 0, notifications: 0 };

  /** Reports a state change to the caller (a hook must never break the connection). */
  const report = (fields = {}) => {
    Object.assign(state, fields);
    try {
      if (typeof onState === 'function') onState({ ...state });
    } catch {
      // A hook must never break the connection.
    }
  };

  /** Handles ONE frame from the server. */
  const handleFrame = async (raw, credentialKey = null, sourceSocket = null) => {
    const parsed = validateFrame(raw);

    if (!parsed.ok) {
      // An unusable frame is REPORTED and dropped; the connection survives it.
      report({ error: parsed.message });
      return null;
    }

    state.lastEventAt = now().toISOString();
    report({});

    if (parsed.type === 'ready') {
      if (typeof onReady === 'function') {
        try {
          onReady(parsed.data);
        } catch {
          // A hook must never break the connection.
        }
      }
      return parsed;
    }

    if (parsed.type === 'error') {
      const code = String(parsed.data?.error ?? '').toLowerCase();
      // A post-handshake authorization error is the same revocation signal as a 401/403.
      if (
        [
          'unauthorized',
          'missing_credentials',
          'unknown_key',
          'key_unusable',
          'access_unusable',
          'profile_missing',
          'profile_mismatch',
          'profile_revoked',
          'client_mismatch',
          'owner_disabled'
        ].includes(code)
      ) {
        try {
          onAuthorizationRefused?.({ status: 403, path: '/api/payload/updates', key: credentialKey });
        } catch {
          // The auth gate owns the cleanup; this hook must not break the frame loop.
        }
        try {
          sourceSocket?.close(1008, 'authorization lost');
        } catch {
          // Already closed.
        }
      }
      report({ error: parsed.data.message ?? parsed.data.error ?? 'the server reported an error' });
      return parsed;
    }

    if (parsed.type === 'notification') {
      // A SEPARATE LANE. It is counted, handed to the inbox handler and returned — it can
      // never reach the payload fetch/verify branch below.
      state.notifications += 1;
      report({});

      if (typeof onNotification === 'function') {
        try {
          const outcome = await onNotification(parsed.data);
          if (outcome && outcome.ok === false) {
            report({ error: outcome.message ?? outcome.error ?? 'the notification was not stored' });
          }
        } catch (error) {
          // A failing inbox must not kill a live connection: report it and keep going.
          report({ error: error?.message ?? String(error) });
        }
      }

      return parsed;
    }

    if (parsed.type !== 'payload.update') return parsed;

    state.received += 1;

    const key = changeKey(parsed.data);
    if (key && key === applied) {
      // The same change, already applied (a reconciliation frame after a reconnect, typically):
      // fetching it again would download a version this client already has.
      return parsed;
    }

    if (typeof onUpdate === 'function') {
      let outcome = null;
      try {
        outcome = await onUpdate(parsed.data);
      } catch (error) {
        report({ error: error?.message ?? String(error) });
        return parsed;
      }
      // The key is remembered ONLY when the consumer accepted it, so a refused or failed
      // application is retried by the next notification instead of being suppressed forever.
      if (key && (!outcome || outcome.ok !== false)) {
        applied = key;
        state.applied += 1;
        report({});
      }
    }

    return parsed;
  };

  /** One connection attempt. Resolves when the socket closes or fails. */
  const connect = async (myGeneration) => {
    const Impl = socketFactory ?? DefaultWebSocket;
    if (!Impl) {
      report({ state: 'stopped', error: 'no WebSocket implementation is available' });
      return;
    }

    if (generation !== myGeneration || !running) return;

    report({ state: 'connecting' });

    let target = null;
    try {
      target = await api.socket('/api/payload/updates');
    } catch (error) {
      target = { ok: false, message: error?.message ?? String(error) };
    }
    if (generation !== myGeneration || !running) return;
    if (!target?.ok) {
      report({ state: running ? 'retrying' : 'stopped', error: target?.message ?? 'the socket address is unavailable' });
      return;
    }

    // The credential identifies THIS attempt. A late refusal from an old socket must not revoke
    // a newer sign-in; the auth controller compares it to the currently held key.
    const socketKey = target.headers?.['X-BLS-KEY'] ?? null;

    await new Promise((settle) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        settle();
      };

      let current = null;
      try {
        // The credentials are HEADERS on the handshake — never a query string.
        current = new Impl(target.url, { headers: target.headers, handshakeTimeout: 15000 });
      } catch (error) {
        report({ state: running ? 'retrying' : 'stopped', error: error?.message ?? 'the socket could not be opened' });
        done();
        return;
      }

      if (generation !== myGeneration || !running) {
        try {
          current.close(1000, 'stale connection');
        } catch {
          // Already closed.
        }
        done();
        return;
      }

      socket = current;

      current.onopen = () => {
        if (socket !== current) return;
        // A live connection RESETS the backoff: the next outage starts from the first delay again.
        attempts = 0;
        report({ state: 'open', error: null });
      };

      current.onmessage = (event) => {
        if (socket !== current || generation !== myGeneration) return;
        // A frame is handled in order, but never awaited by the event loop that received it.
        handleFrame(event?.data, socketKey, current).catch(() => {});
      };

      current.onerror = () => {
        if (socket !== current) return;
        // The reason arrives on `close`; nothing header-shaped is ever surfaced here.
        report({ error: state.error ?? 'the socket reported an error' });
      };

      // `ws` reports a non-101 handshake here. A 401/403 is the main server refusing the
      // current credentials — an authorization loss, distinct from a network error.
      current.on?.('unexpected-response', (request, response) => {
        const status = Number(response?.statusCode);
        if (status === 401 || status === 403) {
          if (generation === myGeneration) {
            try {
              onAuthorizationRefused?.({ status, path: '/api/payload/updates', key: socketKey });
            } catch {
              // Cleanup must not break the connection loop; the auth gate will stop it.
            }
          }
          try {
            request?.destroy?.();
            current.terminate?.();
          } catch {
            // Already closed.
          }
        }
        response?.resume?.();
      });

      current.onclose = (event) => {
        const wasCurrent = socket === current;
        if (wasCurrent) socket = null;
        if (wasCurrent) {
          const clean = event?.code === 1000 || !running;
          report({
            state: clean ? 'stopped' : 'retrying',
            error: clean ? null : `the socket closed (${event?.code ?? 'no code'})`
          });
        }
        done();
      };
    });
  };

  const wait = (ms) =>
    new Promise((resolve) => {
      const settle = () => {
        waiting = null;
        resolve();
      };
      const timer = setTimeout(settle, ms);
      waiting = { timer, settle };
    });

  const loop = async (myGeneration) => {
    while (running && generation === myGeneration) {
      try {
        await connect(myGeneration);
      } catch (error) {
        if (generation !== myGeneration) break;
        report({ state: running ? 'retrying' : 'stopped', error: error?.message ?? String(error) });
      }

      if (!running || generation !== myGeneration) break;

      attempts += 1;
      report({ reconnects: state.reconnects + 1 });

      if (attempts >= maxAttempts) {
        report({ state: 'stopped', error: 'the update socket could not be reconnected' });
        break;
      }

      await wait(nextDelay(attempts, { baseMs: retryMs, maxMs: maxRetryMs, random }));
    }

    // Only the loop that still owns the generation may clear `running`; a newer `start()`
    // may already be running after a fast logout/login.
    if (generation === myGeneration) running = false;
  };

  return {
    /** Starts the subscription. Idempotent: a second call while running is refused. */
    start() {
      if (running) return false;
      const myGeneration = (generation += 1);
      running = true;
      attempts = 0;
      // `applied` survives an ordinary reconnect, but `stop()` forgets it: logout now purges
      // the stored payload, so the reconcile frame after a new login is a NEW application.
      report({ state: 'connecting', reconnects: 0, error: null });
      loop(myGeneration).catch(() => {});
      return true;
    },

    /** Stops the subscription and closes the socket. Idempotent. */
    stop() {
      generation += 1;

      if (!running && !socket && !waiting) return false;

      running = false;
      if (socket) {
        const current = socket;
        socket = null;
        try {
          current.close(1000, 'client shutdown');
        } catch {
          // Already closed.
        }
      }
      if (waiting) {
        const current = waiting;
        clearTimeout(current.timer);
        current.settle();
      }
      report({ state: 'stopped' });
      return true;
    },

    /** Forgets the last applied change after a payload purge, so the next reconcile is applied. */
    forgetApplied() {
      applied = null;
      return true;
    },

    /** The current connection state (a copy — callers never mutate it). */
    state: () => ({ ...state }),

    /** Whether a connection loop is live. */
    running: () => running || socket !== null,

    /** Feeds one frame directly (used by tests). */
    handleFrame
  };
}

