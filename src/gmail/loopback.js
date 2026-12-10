/**
 * THE TEMPORARY LOOPBACK CALLBACK — one listener per authorization attempt.
 *
 * WHY A LISTENER OF ITS OWN. A machine already runs the cPanel on `127.0.0.1:4319`, and may run any
 * number of other local services on other ports. Google's desktop flow needs a redirect URI, and
 * pointing it at the cPanel would mean the cPanel owns a route Google can reach and the app has to
 * know its own port. Instead every attempt opens a DEDICATED server:
 *
 *   - bound exclusively to `127.0.0.1` (never `0.0.0.0`, never a LAN interface);
 *   - bound to port `0`, so the OPERATING SYSTEM picks a port that is actually free — nothing is
 *     probed, guessed or configured, and a port another application already holds is never chosen;
 *   - serving exactly one path, `/callback`, and nothing else;
 *   - alive only for that attempt, and closed on success, failure, timeout or cancellation.
 *
 * THE STATE IS CHECKED HERE, BEFORE THE CODE IS USED. A request whose `state` does not match the
 * attempt's own value is refused and the attempt is left UNCONSUMED — a stranger cannot burn an
 * operator's attempt by guessing a URL. A matching callback is single use: a second one gets `409`
 * and is not processed again.
 */

import { createServer } from 'node:http';

import { CALLBACK_PATH, LOOPBACK_HOST, safeEqual } from './oauth.js';

/** How long an attempt may wait for its callback before the listener gives up and frees the port. */
export const AUTHORIZATION_TIMEOUT_MS = 10 * 60 * 1000;

/** How long `listen()` waits for the operating system to hand over a port. */
const LISTEN_TIMEOUT_MS = 10 * 1000;

/** A structured refusal, in the shape the rest of the backend uses. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The one HTML page this module renders. Values are escaped: the callback is not trusted input. */
const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** A small page, so the operator sees the outcome instead of a JSON body. Never a token. */
export function callbackPage({ ok, headline, detail }) {
  const accent = ok ? '#1f7a4d' : '#a3423a';
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Gmail authorization</title>' +
    '<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:3rem 1.5rem;' +
    'background:#f6f7f9;color:#1d2129}main{max-width:34rem;margin:0 auto;background:#fff;border:1px solid ' +
    '#e3e6ea;border-radius:12px;padding:2rem}h1{font-size:1.25rem;margin:0 0 .75rem;color:' +
    accent +
    '}p{line-height:1.5;margin:0;color:#41474f}</style></head><body><main><h1>' +
    escapeHtml(headline) +
    '</h1><p>' +
    escapeHtml(detail) +
    '</p></main></body></html>'
  );
}

/** The message a bind failure deserves: actionable, and free of anything secret. */
function listenFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'listen_failed';
  const message =
    code === 'EADDRINUSE'
      ? 'the operating system handed over a port that another process took at the same moment; try again'
      : code === 'EACCES'
        ? 'this account may not open a local listening socket; start the app as a user that may'
        : code === 'EADDRNOTAVAIL'
          ? 'the loopback interface is unavailable; check that 127.0.0.1 exists on this machine'
          : 'the callback listener could not start';
  return refusal('authorization_listener_failed', message, { cause: code });
}

/**
 * Builds ONE temporary callback listener for ONE authorization attempt.
 *
 * @param {object} options
 * @param {string} options.expectedState - the attempt's own `state`; anything else is refused.
 * @param {(input: {code: string, state: string}) => Promise<object>} options.onCallback - completes the
 *   attempt and answers with the structured result the page reports.
 * @param {number} [options.timeoutMs] - how long the attempt may wait before the port is freed.
 * @param {object} [options.log]
 */
export function createLoopbackCallback({
  expectedState,
  onCallback,
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (typeof expectedState !== 'string' || !expectedState) {
    throw new Error('the callback listener needs the state of the attempt it belongs to');
  }
  if (typeof onCallback !== 'function') {
    throw new Error('the callback listener needs a callback handler');
  }

  const path = CALLBACK_PATH;
  let server = null;
  let port = null;
  let uri = null;
  let settled = false;
  let consumed = false;
  let outcome = null;
  let expiryTimer = null;
  const waiters = [];

  /** Stops accepting requests and releases the port. Idempotent. */
  function release() {
    const current = server;
    server = null;
    if (!current) return Promise.resolve();
    if (!current.listening) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        current.closeAllConnections?.();
        resolve();
      }, 500);
      timer.unref?.();
      try {
        current.close(() => {
          clearTimeout(timer);
          resolve();
        });
        // A keep-alive socket from a browser would otherwise hold the port until it times out.
        current.closeIdleConnections?.();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** Ends the attempt exactly once, and tells everyone waiting for it. */
  function settle(result) {
    if (settled) return outcome;
    settled = true;
    outcome = result;
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    void release();
    for (const resolve of waiters.splice(0)) resolve(outcome);
    return outcome;
  }

  /** Writes the one page this module renders. */
  function page(res, status, body) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close'
    });
    res.end(body);
  }

  /** One request: the path is exact, the state is checked BEFORE the code is accepted. */
  async function handle(req, res) {
    if (req.method !== 'GET') {
      page(res, 405, callbackPage({ ok: false, headline: 'Unsupported request', detail: 'This address only accepts the redirect Google sends.' }));
      return;
    }

    const remote = String(req.socket?.remoteAddress ?? '');
    if (remote !== LOOPBACK_HOST && remote !== '::1' && remote !== `::ffff:${LOOPBACK_HOST}`) {
      page(res, 403, callbackPage({ ok: false, headline: 'Refused', detail: 'This listener only answers on the loopback interface.' }));
      return;
    }

    let url = null;
    try {
      url = new URL(String(req.url ?? '/'), `http://${LOOPBACK_HOST}`);
    } catch {
      url = null;
    }
    if (!url || url.pathname !== path) {
      page(res, 404, callbackPage({ ok: false, headline: 'Not found', detail: 'This listener serves the authorization callback only.' }));
      return;
    }

    const receivedState = url.searchParams.get('state');
    if (!safeEqual(receivedState ?? '', expectedState)) {
      // NOT consumed: a guessed or stale link must not burn the operator's pending attempt.
      log.warn('gmail', { step: 'callback-rejected', reason: 'invalid_state' });
      page(res, 400, callbackPage({
        ok: false,
        headline: 'Not this authorization',
        detail: 'This response does not belong to the authorization that is waiting. Start the connection again from the panel.'
      }));
      return;
    }

    if (consumed) {
      log.warn('gmail', { step: 'callback-rejected', reason: 'already_used' });
      page(res, 409, callbackPage({
        ok: false,
        headline: 'Already used',
        detail: 'This authorization response was already processed. Start a new connection from the panel.'
      }));
      return;
    }
    consumed = true;

    const googleError = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    let result = null;

    if (googleError) {
      result = refusal('authorization_denied', 'Google refused the authorization. Grant the Gmail read-only scope to connect this mailbox.', {
        reason: String(googleError).slice(0, 100)
      });
      log.warn('gmail', { step: 'authorization-denied', reason: result.reason });
    } else if (typeof code !== 'string' || !code) {
      result = refusal('invalid_code', 'the callback carried no authorization code');
      log.warn('gmail', { step: 'callback-rejected', reason: 'no_code' });
    } else {
      try {
        result = await onCallback({ code, state: receivedState });
      } catch (failure) {
        // Never forwarded: a deeper rejection can echo input, and an input here may be a code.
        result = refusal('authorization_failed', 'the authorization could not be completed');
        log.problem('gmail', { step: 'callback-failed', code: failure?.code ?? null });
      }
    }

    const ok = result?.ok === true;
    page(res, ok ? 200 : 400, callbackPage({
      ok,
      headline: ok ? 'Gmail connected' : 'Gmail was not connected',
      detail: ok
        ? `${result.email ?? 'the mailbox'} is connected. You can close this window.`
        : result?.message ?? 'The authorization did not complete.'
    }));
    settle(result);
  }

  /**
   * Starts the listener on the operating system's chosen port.
   *
   * The assigned port is read from the RUNNING server (`address()`), never probed beforehand: a check
   * followed by a bind is two operations, and another process can take the port between them.
   *
   * @returns {Promise<{ok: true, redirectUri: string, port: number, host: string}|object>}
   */
  async function listen() {
    if (settled) return refusal('authorization_cancelled', 'this authorization attempt is already over');
    if (server) return refusal('authorization_listener_failed', 'this callback listener is already listening');

    const created = createServer((req, res) => {
      handle(req, res).catch(() => {
        try {
          res.destroy();
        } catch {
          // The socket was already gone.
        }
      });
    });
    server = created;

    const bound = await new Promise((resolve) => {
      let answered = false;
      const finish = (value) => {
        if (answered) return;
        answered = true;
        clearTimeout(guard);
        resolve(value);
      };
      const guard = setTimeout(() => {
        finish(refusal('authorization_listener_failed', 'the callback listener did not start in time; try again'));
      }, LISTEN_TIMEOUT_MS);
      guard.unref?.();

      created.once('error', (error) => {
        finish(listenFailure(error));
        void release();
      });

      created.listen(0, LOOPBACK_HOST, () => {
        if (answered) {
          // The guard already gave up: this late bind must not leak a port.
          try {
            created.close();
          } catch {
            // Already closed.
          }
          return;
        }

        const address = created.address();
        const assigned = typeof address === 'object' && address ? Number(address.port) : NaN;
        if (!Number.isInteger(assigned) || assigned <= 0) {
          finish(refusal('authorization_listener_failed', 'the operating system did not report an assigned port'));
          return;
        }

        port = assigned;
        uri = `http://${LOOPBACK_HOST}:${assigned}${path}`;
        expiryTimer = setTimeout(() => {
          log.info('gmail', { step: 'authorization-timeout' });
          settle(refusal('authorization_timeout', 'the authorization was not completed in time; start it again from the panel'));
        }, timeoutMs);
        expiryTimer.unref?.();
        finish({ ok: true, redirectUri: uri, port: assigned, host: LOOPBACK_HOST });
      });
    });

    if (bound.ok !== true) {
      settle(bound);
      await release();
    }
    return bound;
  }

  /** Resolves with the attempt's outcome: a callback, a denial, a timeout or a cancellation. */
  function waitForOutcome() {
    if (settled) return Promise.resolve(outcome);
    return new Promise((resolve) => waiters.push(resolve));
  }

  /** Ends the attempt and frees the port, awaiting the socket's actual release. */
  async function close() {
    const released = release();
    settle(refusal('authorization_cancelled', 'the authorization attempt was closed'));
    await released;
    return { ok: true };
  }

  return {
    listen,
    close,
    waitForOutcome,
    /** The callback URI, once listening. Null before that. */
    get redirectUri() {
      return uri;
    },
    /** The port the operating system assigned. Null before listening. */
    get port() {
      return port;
    },
    /** The real socket address, so a caller (or a test) can see what was bound. */
    address: () => server?.address() ?? null,
    isListening: () => server?.listening === true,
    hasConsumed: () => consumed,
    outcome: () => outcome
  };
}
