/**
 * The authentication state machine — pure account and connection state.
 *
 * This is the port of the retired `client/auth/auth-state.js`, and it keeps its contract exactly:
 *
 *   ACCOUNT STATES       signed_out | signing_in | signed_in | invalid_key | account_error
 *   CONNECTION STATES    unknown | checking | connected | disconnected | unavailable
 *
 * It performs no fetch, no storage access and no DOM work: it takes the current snapshot plus
 * one event and returns the next snapshot (or a structured refusal). The controller, the local
 * API and the control surface render these snapshots without re-deciding what they mean.
 *
 * THE DETERMINISM RULES ARE THE POINT
 * -----------------------------------
 *   - Unexpected failures (network, malformed bodies, unknown codes) never become
 *     `invalid_key` or `account_error` merely because they happened during authentication: the
 *     last valid account state is retained and the connection is marked `disconnected`.
 *   - Only rejection codes that match the verified server contract are mapped onto terminal
 *     states (see REJECTION_STATES).
 *   - A snapshot never contains the raw access key.
 */

/** The five account states. Exactly these names. */
export const ACCOUNT_STATES = Object.freeze([
  'signed_out',
  'signing_in',
  'signed_in',
  'invalid_key',
  'account_error'
]);

/** The five connection states. Exactly these names. */
export const CONNECTION_STATES = Object.freeze([
  'unknown',
  'checking',
  'connected',
  'disconnected',
  'unavailable'
]);

/** Structured refusals this module can produce. */
export const AUTH_STATE_ERRORS = Object.freeze({
  invalid_event: 'invalid_event',
  refused_transition: 'refused_transition'
});

const REFUSAL_MESSAGES = Object.freeze({
  invalid_event: 'the event is not a known authentication event',
  refused_transition: 'the transition is not valid from the current state'
});

/**
 * Rejection codes that carry an ACCOUNT VERDICT, mapped onto a terminal state.
 *
 * Every entry is a code the verified server contract can actually return
 * (`docs/api.md`, `server/src/services/auth.js`): the register surface sends
 * `unknown_key` / `key_unusable` / `owner_disabled` / `profile_revoked` / `profile_limit`,
 * and the authenticated surface adds `access_unusable` / `profile_missing` /
 * `profile_mismatch` / `client_mismatch`. Any code NOT in this table is treated as an
 * unexpected failure: retained state, `disconnected`, retry.
 *
 * `preserveProfile` records whether the stored profile id remains USEFUL FOR RETRY after this
 * rejection: a key that may be restored keeps its profile binding, while a rejected identity or
 * profile can never serve a retry.
 */
export const REJECTION_STATES = Object.freeze({
  unknown_key: { state: 'invalid_key', preserveProfile: false },
  key_unusable: { state: 'invalid_key', preserveProfile: true },
  access_unusable: { state: 'invalid_key', preserveProfile: true },
  profile_missing: { state: 'invalid_key', preserveProfile: false },
  profile_mismatch: { state: 'invalid_key', preserveProfile: false },
  client_mismatch: { state: 'invalid_key', preserveProfile: false },
  profile_revoked: { state: 'invalid_key', preserveProfile: false },
  profile_limit: { state: 'account_error', preserveProfile: true },
  owner_disabled: { state: 'account_error', preserveProfile: true }
});

const fail = (error) => ({ ok: false, error, message: REFUSAL_MESSAGES[error] ?? error });

/** True when `value` is one of the account states. */
export function isAccountState(value) {
  return typeof value === 'string' && ACCOUNT_STATES.includes(value);
}

/** True when `value` is one of the connection states. */
export function isConnectionState(value) {
  return typeof value === 'string' && CONNECTION_STATES.includes(value);
}

/**
 * The terminal-state mapping for a rejection `code`, or null when the code carries no account
 * verdict (an unexpected failure for state purposes).
 */
export function mapRejection(code) {
  return Object.prototype.hasOwnProperty.call(REJECTION_STATES, code) ? REJECTION_STATES[code] : null;
}

/**
 * A fresh, normalized snapshot. `fields` may carry the persisted account record; unknown
 * fields are dropped and the raw access key is never accepted.
 */
export function createSnapshot(fields = {}) {
  const pick = (value, fallback = null) => (value === undefined ? fallback : value);
  return {
    state: isAccountState(fields.state) ? fields.state : 'signed_out',
    connection: isConnectionState(fields.connection) ? fields.connection : 'unknown',
    clientId: typeof fields.clientId === 'string' && fields.clientId ? fields.clientId : null,
    profileId: typeof fields.profileId === 'string' && fields.profileId ? fields.profileId : null,
    registered: typeof fields.registered === 'boolean' ? fields.registered : null,
    profileStatus: pick(fields.profileStatus),
    keyStatus: pick(fields.keyStatus),
    keyExpires: pick(fields.keyExpires),
    ownerStatus: pick(fields.ownerStatus),
    lastCheckedAt: pick(fields.lastCheckedAt),
    lastError:
      fields.lastError && typeof fields.lastError === 'object'
        ? {
            code: typeof fields.lastError.code === 'string' ? fields.lastError.code : 'error',
            message: typeof fields.lastError.message === 'string' ? fields.lastError.message : ''
          }
        : null
  };
}

/** The documented actions for a snapshot — a surface shows exactly these. */
export function actionsFor(snapshot) {
  const s = createSnapshot(snapshot);
  switch (s.state) {
    case 'signed_out':
      return ['enter_key'];
    case 'signing_in':
      return []; // progress: submission and sign-out are blocked until it settles
    case 'signed_in':
      return s.connection === 'connected' ? ['refresh', 'sign_out'] : ['retry', 'refresh', 'sign_out'];
    case 'invalid_key':
      return ['enter_key'];
    case 'account_error':
      return s.connection === 'connected'
        ? ['enter_key', 'refresh', 'sign_out']
        : ['enter_key', 'retry', 'refresh', 'sign_out'];
    default:
      return [];
  }
}

/** A snapshot with `actions` derived from its state — the API-facing shape. */
export function withActions(snapshot) {
  const s = createSnapshot(snapshot);
  return { ...s, actions: actionsFor(s) };
}

/** Normalizes a classification result into `{ kind, code, message, data }`. */
function normalizeResult(result) {
  if (result === null || result === undefined) return { kind: 'none' };
  const kind = typeof result.kind === 'string' ? result.kind : 'unknown';
  return {
    kind,
    code: typeof result.code === 'string' ? result.code : null,
    message: typeof result.message === 'string' ? result.message : '',
    data: result.data && typeof result.data === 'object' ? result.data : null
  };
}

/** The `lastError` entry for a result, or null. */
function errorOf(result) {
  return result.kind === 'accepted' || result.kind === 'none'
    ? null
    : { code: result.code ?? result.kind, message: result.message };
}

/**
 * Applies one event to one snapshot. Returns `{ ok: true, snapshot }` or
 * `{ ok: false, error, message }`.
 *
 * EVENTS
 *   { type: 'start', result }                 process startup. `result` is null (nothing
 *                                             stored) or a classification of the check.
 *   { type: 'submit' }                        the operator submitted a key: enter signing_in
 *                                             (only from signed_out / invalid_key /
 *                                             account_error).
 *   { type: 'registerResult', result, from }  the registration settled. `from` names the
 *                                             pre-submit state so an unexpected failure
 *                                             returns there.
 *   { type: 'refreshResult', result }         a status/reconnect check settled.
 *   { type: 'signOut' }                       explicit sign-out: clear everything.
 */
export function applyEvent(snapshot, event) {
  const current = createSnapshot(snapshot);
  const type = event?.type;

  if (type === 'signOut') {
    return { ok: true, snapshot: createSnapshot({ state: 'signed_out', connection: 'unknown' }) };
  }

  if (type === 'submit') {
    if (current.state === 'signing_in') return fail(AUTH_STATE_ERRORS.refused_transition);
    if (current.state === 'signed_in') return fail(AUTH_STATE_ERRORS.refused_transition);
    return {
      ok: true,
      snapshot: createSnapshot({
        ...current,
        state: 'signing_in',
        connection: 'checking',
        lastError: null
      })
    };
  }

  if (type === 'start') {
    const result = normalizeResult(event.result);
    if (result.kind === 'none') {
      return { ok: true, snapshot: createSnapshot({ state: 'signed_out', connection: 'unknown' }) };
    }
    return settleCheck(current, result);
  }

  if (type === 'registerResult') {
    if (current.state !== 'signing_in') return fail(AUTH_STATE_ERRORS.refused_transition);
    const result = normalizeResult(event.result);
    const from = isAccountState(event.from) ? event.from : 'signed_out';

    if (result.kind === 'accepted') {
      const data = result.data ?? {};
      return {
        ok: true,
        snapshot: createSnapshot({
          ...current,
          state: 'signed_in',
          connection: 'connected',
          profileId: typeof data.profileId === 'string' ? data.profileId : null,
          clientId: typeof data.clientId === 'string' ? data.clientId : current.clientId,
          registered: typeof data.registered === 'boolean' ? data.registered : null,
          // A registration answer confirms the profile; it carries no key or owner status, so
          // those stay unknown until a refresh fills them.
          profileStatus: null,
          keyStatus: null,
          keyExpires: null,
          ownerStatus: null,
          lastCheckedAt: data.at ?? new Date().toISOString(),
          lastError: null
        })
      };
    }

    if (result.kind === 'rejected') return rejection(current, result);

    if (result.kind === 'malformed') {
      // A 2xx registration answer the client could not confirm: a valid-looking registration
      // that cannot be confirmed is the documented `account_error` failure state.
      return {
        ok: true,
        snapshot: createSnapshot({
          ...current,
          state: 'account_error',
          connection: 'disconnected',
          lastError: errorOf(result)
        })
      };
    }

    // unreachable / unknown: the registration request itself failed unexpectedly — retain the
    // pre-submit state and show the reason to retry.
    return {
      ok: true,
      snapshot: createSnapshot({
        ...current,
        state: from,
        connection: 'disconnected',
        lastError: errorOf(result)
      })
    };
  }

  if (type === 'refreshResult') {
    if (current.state === 'signing_in') return fail(AUTH_STATE_ERRORS.refused_transition);
    return settleCheck(current, normalizeResult(event.result));
  }

  return fail(AUTH_STATE_ERRORS.invalid_event);
}

/**
 * The shared settle step for `start` and `refreshResult`: an accepted answer confirms
 * `signed_in`, a contract rejection maps to its terminal state, and any unexpected failure
 * retains the account state with `disconnected`.
 */
function settleCheck(current, result) {
  if (result.kind === 'accepted') {
    const data = result.data ?? {};
    return {
      ok: true,
      snapshot: createSnapshot({
        ...current,
        state: 'signed_in',
        connection: 'connected',
        profileId: data.profileId ?? current.profileId,
        clientId: data.clientId ?? current.clientId,
        registered: data.registered ?? current.registered,
        profileStatus: data.profileStatus ?? null,
        keyStatus: data.keyStatus ?? null,
        keyExpires: data.keyExpires ?? null,
        ownerStatus: data.ownerStatus ?? null,
        lastCheckedAt: data.at ?? new Date().toISOString(),
        lastError: null
      })
    };
  }

  if (result.kind === 'rejected') return rejection(current, result);

  if (result.kind === 'unreachable' || result.kind === 'malformed' || result.kind === 'unknown') {
    // A disconnect never erases the last known account state, profile id or retry ability.
    return {
      ok: true,
      snapshot: createSnapshot({ ...current, connection: 'disconnected', lastError: errorOf(result) })
    };
  }

  return fail(AUTH_STATE_ERRORS.invalid_event);
}

/** Applies a contract rejection: the documented terminal state, never more. */
function rejection(current, result) {
  const mapped = mapRejection(result.code);
  if (!mapped) {
    // A rejection the state machine does not know is an unexpected failure.
    return {
      ok: true,
      snapshot: createSnapshot({ ...current, connection: 'disconnected', lastError: errorOf(result) })
    };
  }
  return {
    ok: true,
    snapshot: createSnapshot({
      ...current,
      state: mapped.state,
      connection: 'connected',
      profileId: mapped.preserveProfile ? current.profileId : null,
      lastCheckedAt: new Date().toISOString(),
      lastError: errorOf(result)
    })
  };
}
