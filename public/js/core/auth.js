/**
 * The authentication lifecycle — ONE state for the whole panel.
 *
 * Nothing else decides whether the user may see a page: the router, the shell and every page read this
 * state, and it changes only here. The main server is the authority; a saved key is never treated as
 * authorization.
 *
 * THE STATES
 *   initializing    startup: a saved key is being validated (or its absence established)
 *   unauthenticated nothing usable — Login is shown (a reason may be attached)
 *   authenticating  a sign-in is in flight; the form is busy and further submits are refused
 *   authenticated   the SERVER confirmed the session; the shell may be shown
 *   offline         authorization could not be established for a TEMPORARY reason (server unreachable,
 *                   timeout, this device could not be identified): the saved key is kept, Retry offered
 *
 * `offline` is deliberately not `unauthenticated`: a network failure must not look like a rejected key.
 * The two differ in what the user is told and in whether the saved credential survives.
 *
 * STALENESS. Every operation takes an epoch and every new attempt (and every sign-out) bumps it, so an
 * answer that arrives late cannot restore a session the user already ended. The guard is checked
 * immediately before the state is written.
 */

import { ApiError, NetworkError } from './api.js';

/** The five states, as frozen names rather than loose strings. */
export const AUTH_STATES = Object.freeze({
  initializing: 'initializing',
  unauthenticated: 'unauthenticated',
  authenticating: 'authenticating',
  authenticated: 'authenticated',
  offline: 'offline'
});

/** Device failures are a local block that a retry can clear once the cause is fixed. */
const DEVICE_CODES = new Set(['device_identification_failed', 'device_identifier_invalid']);

/** The error a surface may show: a code to branch on and a sentence a user can act on. */
const why = (code, message) => ({
  code: code ?? 'authentication_failed',
  message: message ?? 'the sign-in could not be completed'
});

/**
 * Maps the account snapshot the backend returns onto this lifecycle.
 *
 * PRECEDENCE IS THE POINT. A snapshot can say `signed_in` while the last check FAILED to confirm it —
 * the backend keeps the last known state and marks the connection `disconnected` so a temporary failure
 * does not erase history. That record is NOT proof of current authorization, so:
 *
 *   1. a transport failure or a device block is `offline` (whatever the recorded state says);
 *   2. only `signed_in` WITH a `connected` link is `authenticated`;
 *   3. a `signed_in` record whose link is not connected is `offline` — the server has not confirmed it;
 *   4. a contract rejection is `unauthenticated` with the server's own reason (the backend has already
 *      discarded the refused key);
 *   5. anything else asks for a key.
 */
export function classifyAccount(account) {
  const lastError = account?.lastError ?? null;
  const temporary = lastError?.code === 'unreachable' || DEVICE_CODES.has(lastError?.code);

  if (temporary) {
    return {
      state: AUTH_STATES.offline,
      reason: why(lastError.code, lastError.message || 'the main server could not be reached')
    };
  }

  if (account?.state === 'signed_in') {
    if (account.connection === 'connected') return { state: AUTH_STATES.authenticated, reason: null };
    return {
      state: AUTH_STATES.offline,
      reason: why('unconfirmed', 'the main server has not confirmed this session yet')
    };
  }

  if (account?.state === 'invalid_key' || account?.state === 'account_error') {
    return {
      state: AUTH_STATES.unauthenticated,
      reason: why(lastError?.code ?? account.state, lastError?.message || 'the main server refused this access key')
    };
  }

  return { state: AUTH_STATES.unauthenticated, reason: null };
}

/**
 * Builds the controller.
 *
 * @param {object} options
 * @param {object} options.api - the shared API client (`get`, `post`).
 */
export function createAuthController({ api } = {}) {
  if (!api || typeof api.get !== "function" || typeof api.post !== "function") {
    throw new Error("the auth controller needs the API client");
  }

  const listeners = new Set();
  let state = AUTH_STATES.initializing;
  let account = null;
  let failure = null;
  let savedKey = { saved: false, at: null, problem: null };
  /** The staleness guard: sign-out and every new attempt move it forward. */
  let epoch = 0;

  const snapshot = () => ({ state, account, reason: failure, savedKey: { ...savedKey } });

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener(snapshot());
      } catch {
        // A broken listener must not break the lifecycle.
      }
    }
  }

  function move(next, { account: nextAccount = account, reason: nextReason = null, saved = null } = {}) {
    state = next;
    account = nextAccount;
    failure = nextReason;
    if (saved) savedKey = { ...savedKey, ...saved };
    notify();
  }

  /** Applies a backend answer, but only if this operation is still the current one. */
  function settle(mine, accountAnswer) {
    if (mine !== epoch) return snapshot();
    const mapped = classifyAccount(accountAnswer);
    move(mapped.state, { account: accountAnswer, reason: mapped.reason });
    return snapshot();
  }

  /**
   * A thrown request, mapped to either "temporary" or "refused".
   *
   * Only a TRANSPORT failure and a device-identification block are temporary; everything else is a
   * refusal the user must act on, and none of the messages quotes the key.
   */
  function settleThrown(mine, error) {
    if (mine !== epoch) return snapshot();

    if (error instanceof NetworkError) {
      move(AUTH_STATES.offline, { reason: why("unreachable", error.message) });
      return snapshot();
    }

    const code = error instanceof ApiError ? (error.code ?? "request_failed") : "request_failed";
    const message = error?.message ?? "the sign-in could not be completed";

    if (DEVICE_CODES.has(code)) {
      move(AUTH_STATES.offline, { reason: why(code, message) });
      return snapshot();
    }

    move(AUTH_STATES.unauthenticated, { reason: why(code, message) });
    return snapshot();
  }

  return {
    get state() {
      return state;
    },
    get account() {
      return account;
    },
    get reason() {
      return failure;
    },
    get savedKey() {
      return { ...savedKey };
    },
    /** True while a decision is pending, so the shell must stay closed. */
    get pending() {
      return state === AUTH_STATES.initializing || state === AUTH_STATES.authenticating;
    },
    describe: snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * STARTUP / RESTORE.
     *
     * 1. ask the local runtime what it has (a boolean, never the key);
     * 2. no saved key  -> Login, with no server round trip;
     * 3. saved key     -> POST /api/auth/refresh, which validates it against the MAIN SERVER;
     * 4. the answer decides: authenticated, refused (Login + reason), or unreachable (offline).
     */
    async restore() {
      const mine = ++epoch;
      move(AUTH_STATES.initializing);

      let local = null;
      try {
        local = await api.get("/api/auth");
      } catch (error) {
        return settleThrown(mine, error);
      }
      if (mine !== epoch) return snapshot();

      savedKey = local.savedKey ?? { saved: false, at: null, problem: null };
      account = local.account ?? null;

      if (savedKey.saved !== true) {
        // A saved row that cannot be OPENED is reported, not hidden: the user has a key saved that this
        // client cannot read, and is about to be asked for it again.
        move(AUTH_STATES.unauthenticated, {
          reason: savedKey.problem
            ? why(savedKey.problem.code, "the saved access key could not be read; enter it again")
            : null
        });
        return snapshot();
      }

      try {
        const answer = await api.post("/api/auth/refresh", {});
        return settle(mine, answer.account ?? null);
      } catch (error) {
        return settleThrown(mine, error);
      }
    },

    /**
     * SIGN IN with one key.
     *
     * A duplicate submission is refused here as well as in the form: two calls would race two server
     * answers against one state.
     */
    async login(key) {
      if (state === AUTH_STATES.authenticating) return snapshot();

      const mine = ++epoch;
      const clean = typeof key === "string" ? key.trim() : "";
      if (!clean) {
        move(AUTH_STATES.unauthenticated, { reason: why("key_required", "enter your BLS access key") });
        return snapshot();
      }

      move(AUTH_STATES.authenticating);

      try {
        const answer = await api.post("/api/auth/session", { key: clean });
        if (mine !== epoch) return snapshot();

        settle(mine, answer.account ?? null);
        if (state === AUTH_STATES.authenticated) {
          savedKey = { saved: true, at: new Date().toISOString(), problem: null };
          notify();
        }
        return snapshot();
      } catch (error) {
        return settleThrown(mine, error);
      }
    },

    /**
     * SIGN OUT.
     *
     * The epoch moves FIRST, so a sign-in or a validation still in flight cannot write afterwards. The
     * saved key is cleared by the backend; if the local runtime cannot be reached, the state is still
     * cleared here and the failure is reported to the caller.
     */
    async signOut() {
      epoch += 1;
      const hadSession = state !== AUTH_STATES.unauthenticated;
      move(AUTH_STATES.unauthenticated, {
        account: null,
        reason: null,
        saved: { saved: false, at: null, problem: null }
      });

      if (!hadSession) return { ok: true, cleared: true };

      try {
        await api.post("/api/auth/logout", {});
        return { ok: true, cleared: true };
      } catch (error) {
        return { ok: false, cleared: false, message: error?.message ?? "the local runtime did not answer" };
      }
    },

    /**
     * RETRY after a temporary failure: the SAME restore path, which re-validates against the server.
     * Idempotent — calling it while a decision is pending does nothing.
     */
    async retry() {
      if (state === AUTH_STATES.authenticating) return snapshot();
      return this.restore();
    }
  };
}
