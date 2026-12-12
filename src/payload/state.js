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

/**
 * THE STAGES AN UPDATE PASSES THROUGH, in the order it passes through them.
 *
 * They are recorded while a refresh is really running (never estimated, never advanced by a timer), so a
 * surface can say what the component is doing without being told how it does it. `null` means "nothing is
 * in flight" — which is also what a fresh process reports after an interrupted update.
 */
export const UPDATE_STAGES = Object.freeze(['downloading', 'verifying', 'activating', 'completing']);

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
    stage: UPDATE_STAGES.includes(source.stage) ? source.stage : null,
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

/**
 * Records which stage a running update has reached — or clears it (`null`).
 *
 * A stage is an OBSERVATION, not an instruction: the pipeline writes one after it really entered that step and
 * clears it when the attempt ends, however it ends. An unknown stage is refused rather than stored, so a
 * surface can never be told about a step that does not exist.
 */
export function markStage(state, stage) {
  const s = createState(state);
  return createState({ ...s, stage: UPDATE_STAGES.includes(stage) ? stage : null });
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
    stage: s.stage,
    ready: gateResult?.ready === true,
    blocked: gateResult?.blocked ?? null,
    reason: gateResult?.reason ?? null,
    pendingUpdate: s.pendingUpdate,
    integrity: s.integrity,
    lastError: s.lastError,
    stream: s.stream
  };
}

/**
 * WHAT A USER MAY BE TOLD, AND NOTHING ELSE.
 *
 * This is the document the local API answers, and it is a CURATED VIEW of `describe` — not a filter applied at
 * the edge. The payload is a restricted built-in component: an operator may know whether it is installed, which
 * version is active, whether it is ready, whether its last update was verified, and how far an update has got.
 * They may not learn a script name, a hash, a signing key, a manifest, a page mapping, or a raw failure sentence
 * from the verification code, because none of those exist in this object at all.
 *
 * EVERY FAILURE IS RESTATED. `describe` carries the verifier's own message (useful in the log, and far too
 * informative on screen), so the view maps the code to a sentence written for a person. A surface never has to
 * remember not to print the raw text; it is never handed it.
 */
export function publicStatus(status = {}) {
  // `describe()`(and the unauthorised document) name the active version `version`; the state record names it
  // `activeVersion`. Normalising here means a caller can pass either shape — the pipeline passes `status()`.
  const s = createState({ ...status, activeVersion: status.version ?? status.activeVersion });
  const ready = status.ready === true;
  const blocked = isNonEmptyString(status.blocked) ? status.blocked : null;

  return {
    /** Is the component installed on this machine? */
    installed: Boolean(s.activeVersion),
    /** The active version, or null — never a guess. */
    version: s.activeVersion,
    /** May a session run on it right now? */
    ready,
    /** A machine code a surface may branch on (never shown), and its sentence (always shown). */
    blocked,
    reason: blocked ? PUBLIC_REASONS[blocked] ?? PUBLIC_REASONS.unknown : null,
    /** 'verified' only when a verified version is active, 'failed' only when a delivered one failed. */
    integrity: s.integrity ? 'failed' : s.activeVersion ? 'verified' : null,
    /** When the active version last passed every gate ("last successful update"). */
    updatedAt: s.verifiedAt,
    /** When the component was last checked, whatever the outcome. */
    checkedAt: s.lastCheckAt,
    /** An update the server announced and this client has not applied yet: its version, nothing else. */
    update: s.pendingUpdate ? { version: s.pendingUpdate.version ?? null } : null,
    /** The stage of a RUNNING update, or null. */
    stage: s.stage,
    /** A safe sentence about the last failed attempt, or null. */
    error: s.lastError ? { message: PUBLIC_ERRORS[s.lastError.code] ?? PUBLIC_ERRORS.unknown } : null,
    /** Whether the component can hear the main server at all. Informational. */
    listening: s.stream.state === 'open'
  };
}

/** The one sentence a blocker gets. No code, no path, no verification detail. */
const PUBLIC_REASONS = Object.freeze({
  no_payload: 'the automation component is not installed on this machine',
  incompatible: 'the installed component no longer matches the active reference',
  update_pending: 'an update is waiting to be verified',
  integrity: 'the last download failed a safety check',
  unauthorized: 'this client is not signed in',
  unknown: 'the automation component is not available'
});

/** The one sentence a failed attempt gets. The verifier's own text stays in the log. */
const PUBLIC_ERRORS = Object.freeze({
  payload_refresh_failed: 'the update could not be completed',
  payload_unavailable: 'the update could not be retrieved',
  unauthorized: 'this client is not signed in',
  unknown: 'the last update did not complete'
});

