/**
 * THE PROXY ACTION CLASS — `actions / proxy / rotation`.
 *
 * ONE HANDLER, ONE RULE. This class does not choose an egress, does not touch Chrome and does not know
 * what a stop is: the session manager already owns that whole lifecycle (`rotateProxy`), and this file
 * exists so a payload can ASK for it through the one event interface every other action travels through.
 *
 * WHAT IT SUPPLIES, and all it supplies: the session the request belongs to (from the trusted bridge
 * context — never from the payload), the reason the payload gave, and who asked.
 */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The one object this class dispatches to, so an unknown action is refused by name. */
const ACTIONS = Object.freeze(['rotation']);

export class ProxyHandler {
  /** The methods this class serves. The ActionsHandler reads this, never a prototype walk. */
  static actions = ACTIONS;

  /**
   * @param {object} options
   * @param {object} options.sessions - the session manager (`rotateProxy`)
   */
  constructor({ sessions } = {}) {
    if (!sessions || typeof sessions.rotateProxy !== 'function') {
      throw new Error('the proxy action handler needs the session manager');
    }
    this.sessions = sessions;
  }

  /** The methods this class serves. */
  get actions() {
    return ACTIONS;
  }

  /**
   * ROTATES the requesting session's proxy to the next available one, then stops and starts it.
   *
   * THE SESSION IS THE CONTEXT'S, not the payload's: a document cannot name another session, so one
   * session's script can never rotate another session's egress. Everything else — the next proxy, the
   * reservation, the 250 ms answer-before-close, the idle wait, the restart outcome — is the manager's
   * own path, unchanged.
   *
   * @param {object} data - `{ reason? }`
   * @param {object} context - `{ sessionId, requestedBy? }` from the bridge (or the cPanel)
   * @returns {Promise<object>} the manager's own answer: `{ ok, proxyId, previous, restart, resume, … }`
   *   or its own refusal (`proxy_exhausted`, `proxy_unavailable`, `rotation_in_progress`, …)
   */
  async rotation(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) {
      return { ok: false, error: 'unauthorized', message: 'a proxy rotation must come from a session document' };
    }

    const input = isPlainObject(data) ? data : {};
    return this.sessions.rotateProxy(sessionId, {
      reason: text(input.reason),
      requestedBy: text(context.requestedBy) ?? 'payload'
    });
  }
}
