/**
 * Payload state — the active reference, the lockouts and the session gate.
 *
 * PURE: no storage, no network, no filesystem. It takes the current state record plus one event
 * and returns the next record, so the rules below are testable on their own and are the ONLY
 * place they are decided. This is the port of the retired `client/payload/state.js`; the record merely lives
 * in SQLite (`payload_state`) instead of `chrome.storage.local`.
 *
 * WHAT THE RECORD HOLDS (never payload content)
 *
 *   activeVersion   the version whose verified record is committed on disk
 *   verifiedAt      when that payload passed every gate
 *   keyId           which pinned key vouched for it
 *   pendingUpdate   the update LOCKOUT: a notification named a new release and it has not been
 *                   verified+committed yet
 *   integrity       the INTEGRITY LOCKOUT: a delivered payload failed the cryptographic gates
 *   lastError       the last safe refusal reason (never payload content)
 *   stream          the update-stream state (informational)
 *
 * LOCKOUT RULES
 *   - A notification for the payload id we run sets `pendingUpdate` BEFORE any fetch, so new
 *     sessions are blocked from that moment even if the network disappears immediately.
 *   - A cryptographic failure sets `integrity`; the previous verified payload is preserved either
 *     way, but it may not be handed to a NEW session while the lockout holds.
 *   - The ONLY thing that clears a lockout is a payload that passed every gate and was committed
 *     and activated (`markVerified`). Retry exhaustion, a restored authentication window or a
 *     restart never clears one.
 *   - Shape/manifest refusals and network failures record `lastError` and set NO lockout: they
 *     are not evidence of tampering.
 */

/** Why a new session may not start. */
export const GATE_BLOCKERS = Object.freeze({
  no_payload: 'no_payload', // nothing verified is stored
  incompatible: 'incompatible', // the active reference is missing or does not match what is stored
  update_pending: 'update_pending', // a notified update is still unresolved
  integrity: 'integrity' // a delivered payload failed the cryptographic gates
});

/** The update-stream states. Informational: the stream is best-effort. */
export const STREAM_STATES = Object.freeze(['idle', 'connecting', 'open', 'retrying', 'stopped']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const pick = (value, fallback = null) => (value === undefined ? fallback : value);

/** The stream sub-record, normalized. */
export function normalizeStream(fields = {}) {
  return {
    state: STREAM_STATES.includes(fields?.state) ? fields.state : 'idle',
    reconnects: Number.isInteger(fields?.reconnects) && fields.reconnects > 0 ? fields.reconnects : 0,
    lastEventAt: isNonEmptyString(fields?.lastEventAt) ? fields.lastEventAt : null,
    error: isNonEmptyString(fields?.error) ? fields.error : null
  };
}

/** A fresh state record for one payload id. A missing record (null) means "nothing yet". */
export function createState(fields = {}) {
  const source = isPlainObject(fields) ? fields : {};
  return {
    payloadId: isNonEmptyString(source.payloadId) ? source.payloadId : null,
    activeVersion: isNonEmptyString(source.activeVersion) ? source.activeVersion : null,
    verifiedAt: pick(source.verifiedAt),
    keyId: pick(source.keyId),
    pendingUpdate: isPlainObject(source.pendingUpdate)
      ? {
          kind: pick(source.pendingUpdate.kind),
          version: pick(source.pendingUpdate.version),
          previous: pick(source.pendingUpdate.previous),
          at: pick(source.pendingUpdate.at),
          notifiedAt: pick(source.pendingUpdate.notifiedAt)
        }
      : null,
    integrity: isPlainObject(source.integrity)
      ? {
          code: pick(source.integrity.code),
          message: pick(source.integrity.message),
          at: pick(source.integrity.at)
        }
      : null,
    lastError: isPlainObject(source.lastError)
      ? { code: pick(source.lastError.code), message: pick(source.lastError.message), at: pick(source.lastError.at) }
      : null,
    lastCheckAt: pick(source.lastCheckAt),
    stream: normalizeStream(source.stream)
  };
}

/**
 * Whether the active reference agrees with what is actually stored.
 *
 *   'match'    a verified payload is stored and its version IS the active one
 *   'missing'  nothing is stored (or nothing is referenced)
 *   'mismatch' both exist but disagree — the reference is not trusted
 */
export function referenceStatus(state, storedVersion) {
  const s = createState(state);
  if (!s.activeVersion || !storedVersion) return 'missing';
  return s.activeVersion === storedVersion ? 'match' : 'mismatch';
}

/**
 * The session gate: may a NEW session start on the stored payload?
 *
 * A mismatch is NEVER repaired from database contents — the reference is authoritative, so a
 * disagreement blocks until a verified payload is committed and activated again.
 */
export function gate(state, { storedVersion = null } = {}) {
  const s = createState(state);
  const reference = referenceStatus(s, storedVersion);

  if (s.integrity) {
    return {
      ready: false,
      blocked: GATE_BLOCKERS.integrity,
      version: null,
      reason: s.integrity.message ?? 'a delivered payload failed verification'
    };
  }
  if (s.pendingUpdate) {
    return {
      ready: false,
      blocked: GATE_BLOCKERS.update_pending,
      version: null,
      reason: `an update to ${s.pendingUpdate.version ?? 'a new release'} is pending`
    };
  }
  if (reference === 'missing') {
    return {
      ready: false,
      blocked: GATE_BLOCKERS.no_payload,
      version: null,
      reason: 'no verified payload is stored'
    };
  }
  if (reference === 'mismatch') {
    return {
      ready: false,
      blocked: GATE_BLOCKERS.incompatible,
      version: null,
      reason: 'the active payload reference does not match the stored payload'
    };
  }

  return { ready: true, blocked: null, version: s.activeVersion, reason: null };
}

/**
 * A payload-update notification arrived: the LOCKOUT goes on BEFORE any fetch.
 *
 * The notification is a signal, never proof — so it never touches the active version, and
 * nothing here trusts the version it names. It only records that an update is outstanding,
 * which blocks NEW sessions until a verified payload is committed and activated.
 */
export function markPendingUpdate(state, change = {}, at = new Date().toISOString()) {
  const s = createState(state);
  return createState({
    ...s,
    pendingUpdate: {
      kind: isNonEmptyString(change.kind) ? change.kind : null,
      version: isNonEmptyString(change.version) ? change.version : null,
      previous: isNonEmptyString(change.previous) ? change.previous : null,
      at: isNonEmptyString(change.at) ? change.at : null,
      notifiedAt: at
    }
  });
}

/** A delivered payload failed the cryptographic gates: the INTEGRITY lockout. */
export function markIntegrity(state, { code, message } = {}, at = new Date().toISOString()) {
  const s = createState(state);
  return createState({
    ...s,
    integrity: {
      code: isNonEmptyString(code) ? code : 'integrity_failure',
      message: isNonEmptyString(message) ? message : 'the delivered payload failed verification',
      at
    }
  });
}

/** A refusal that is NOT tampering evidence: recorded, no lockout. */
export function markRefused(state, { code, message } = {}, at = new Date().toISOString()) {
  const s = createState(state);
  return createState({
    ...s,
    lastCheckAt: at,
    lastError: {
      code: isNonEmptyString(code) ? code : 'payload_refresh_failed',
      message: isNonEmptyString(message) ? message : 'the payload could not be retrieved',
      at
    }
  });
}

/**
 * A payload passed EVERY gate and its record is committed: the only transition that sets the
 * active version and the only one that clears a lockout.
 */
export function markVerified(state, { version, keyId = null, at = new Date().toISOString() } = {}) {
  const s = createState(state);
  return createState({
    ...s,
    activeVersion: isNonEmptyString(version) ? version : s.activeVersion,
    verifiedAt: at,
    keyId: isNonEmptyString(keyId) ? keyId : s.keyId,
    pendingUpdate: null,
    integrity: null,
    lastError: null,
    lastCheckAt: at
  });
}

/** A completed check that changed nothing (e.g. the active version is current). */
export function markChecked(state, at = new Date().toISOString()) {
  return createState({ ...createState(state), lastCheckAt: at });
}

/** Records the update-stream state. Never affects the active payload or the gate. */
export function withStream(state, fields = {}) {
  const s = createState(state);
  return createState({ ...s, stream: normalizeStream({ ...s.stream, ...fields }) });
}

/** True when a refresh started at `started` generation is no longer the newest. */
export function isSuperseded(started, current) {
  return Number.isFinite(started) && Number.isFinite(current) && started !== current;
}

/**
 * The API-facing payload status: non-secret, no scripts, no hashes, no signature. Everything a
 * surface may show, and nothing it may not.
 */
export function describe(state, gateResult) {
  const s = createState(state);
  return {
    payloadId: s.payloadId,
    version: s.activeVersion,
    verifiedAt: s.verifiedAt,
    keyId: s.keyId,
    lastCheckAt: s.lastCheckAt,
    ready: gateResult?.ready === true,
    blocked: gateResult?.blocked ?? null,
    reason: gateResult?.reason ?? null,
    pendingUpdate: s.pendingUpdate,
    integrity: s.integrity,
    lastError: s.lastError,
    stream: s.stream
  };
}
