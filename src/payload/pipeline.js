/**
 * The payload pipeline — retrieval, verification, storage, activation, updates.
 *
 * The server is the source of truth and chooses the version; this module asks for ONE known
 * payload id and never pins a version. Nothing reaches a consumer until every gate has passed,
 * and no unverified byte is ever stored:
 *
 *   shape -> delivered names -> script hashes -> delivery signature -> manifest
 *         -> atomic commit to the filesystem + SQLite metadata -> active reference
 *
 * This is the port of the retired `client/sw/payloads.js`; the commit target is `./store.js` instead of
 * IndexedDB, and the state record lives in SQLite instead of `chrome.storage.local`.
 *
 * WHATEVER VERSION THE SERVER SAYS IS ACTIVE BECOMES ACTIVE
 *   There is no version comparison anywhere in this module. A newer release, the same version, or an older
 *   one after a rollback is verified, committed and written to the active reference in that order — the main
 *   server announces the change and this client follows that announcement. The ONE rule a version must
 *   satisfy is that it can name its directory (`./manifest.js isVersionLabel`); it is never ordered.
 *
 * THE COMMIT/ACTIVATION SEQUENCE IS UNCHANGED
 *   1. the verified record is written in ONE atomic swap (temporary directory -> rename), so a
 *      reader sees the previous payload or the complete new one — never a mixture;
 *   2. only AFTER that commit is the active reference updated. The two are not one transaction,
 *      so a failure between them leaves a reference that disagrees with what is stored: the gate
 *      then reports `incompatible` and blocks new sessions (fail closed) until a verified payload
 *      is committed and activated again. That disagreement is NEVER repaired by guessing.
 *
 * UNAVOIDABLE DOWNLOADS
 *   `ensure()` is what a session start uses: it fetches only when the gate is not ready or a
 *   notification is outstanding, so an unchanged, already verified payload is not downloaded
 *   again. `refresh()` is the explicit re-check a surface asks for. Even when a refresh does
 *   download, an unchanged version is not rewritten on disk (the content fingerprint decides).
 *
 * RETRIES
 *   One safe retry, and only where it cannot hurt: a transport failure (the server never
 *   answered) and a failed storage write of an already verified record. A rejection, a malformed
 *   response, a verification failure and a superseded request are never retried.
 */

import { createHash } from 'node:crypto';

import {
  GATE_BLOCKERS,
  createState,
  describe,
  gate as gateOf,
  markChecked,
  markIntegrity,
  markPendingUpdate,
  markRefused,
  markStage,
  markVerified,
  publicStatus,
  withStream
} from './state.js';
import {
  validateDeliveredManifest,
  validatePayloadResponse,
  verifyDeliverySignature,
  verifyScriptHashes
} from './verify.js';
import { createPayloadStore } from './store.js';
import * as db from '../sqlite/index.js';
import { log as defaultLog } from '../log.js';

/** Verification failures that are TAMPERING evidence and set the integrity lockout. */
const INTEGRITY_ERRORS = Object.freeze([
  'hash_missing',
  'hash_invalid',
  'hash_unverifiable',
  'hash_mismatch',
  'signature_missing',
  'signature_invalid',
  'signature_unverifiable'
]);

/**
 * The content fingerprint of a record, in the SAME shape `./store.js fingerprint()` computes, so
 * "the files on disk already hold exactly this" is one comparison and not a guess.
 */
const fingerprintOf = (record) =>
  createHash('sha256')
    .update(JSON.stringify({ manifest: record.manifest, scripts: record.scripts }), 'utf8')
    .digest('hex');

/** The persisted state record for one payload id, as the pipeline's state shape. */
export function readState(payloadId) {
  const row = db.get()
    .prepare(
      `SELECT payload_id, active_version, verified_at, key_id, pending_update, integrity, last_error,
              last_check_at, stream
         FROM payload_state WHERE payload_id = ?`
    )
    .get(payloadId);

  if (!row) return createState({ payloadId });
  return createState({
    payloadId: row.payload_id,
    activeVersion: row.active_version,
    verifiedAt: row.verified_at,
    keyId: row.key_id,
    pendingUpdate: db.readJson(row.pending_update, null),
    integrity: db.readJson(row.integrity, null),
    lastError: db.readJson(row.last_error, null),
    lastCheckAt: row.last_check_at,
    stream: db.readJson(row.stream, null)
  });
}

/** Persists the state record. Non-secret only: versions, lockouts and reasons. */
export function writeState(record) {
  const s = createState(record);
  db.get()
    .prepare(
      `INSERT INTO payload_state (payload_id, active_version, verified_at, key_id, pending_update,
                                 integrity, last_error, last_check_at, stream, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (payload_id) DO UPDATE SET
         active_version = excluded.active_version,
         verified_at = excluded.verified_at,
         key_id = excluded.key_id,
         pending_update = excluded.pending_update,
         integrity = excluded.integrity,
         last_error = excluded.last_error,
         last_check_at = excluded.last_check_at,
         stream = excluded.stream,
         updated_at = excluded.updated_at`
    )
    .run(
      s.payloadId,
      s.activeVersion,
      s.verifiedAt,
      s.keyId,
      s.pendingUpdate ? db.writeJson(s.pendingUpdate) : null,
      s.integrity ? db.writeJson(s.integrity) : null,
      s.lastError ? db.writeJson(s.lastError) : null,
      s.lastCheckAt,
      db.writeJson(s.stream),
      new Date().toISOString()
    );
  return s;
}

/**
 * Builds the payload pipeline.
 *
 * @param {object} options
 * @param {object} options.api - the main-server boundary (`payload(id, { signal })`).
 * @param {string} [options.id] - the payload id this client runs.
 * @param {object} [options.store] - the payload store (defaults to the filesystem + SQLite one).
 * @param {Array} [options.keys] - pinned signing keys (defaults to `keys/trusted-signing-keys.js`).
 * @param {() => boolean} [options.authorized] - the local authorization gate. A false value blocks
 *   reads, fetches and activation; the caller owns the purge/transport policy.
 * @param {object} [options.log] - the log sink.
 */
export function createPayloadPipeline({
  api,
  id,
  store = createPayloadStore(),
  keys,
  authorized = () => true,
  now = () => new Date(),
  log = defaultLog
} = {}) {
  if (!api || typeof api.payload !== 'function') throw new Error('the payload pipeline needs the server API');
  if (typeof id !== 'string' || !id.trim()) throw new Error('the payload pipeline needs a payload id');

  /** The newest update generation. A refresh older than this may never commit. */
  let generation = 0;
  /** The in-flight refresh, so concurrent callers share one fetch. */
  let inFlight = null;
  /** The in-flight fetch's abort handle. */
  let controller = null;
  /** The newest update notification, so a superseded commit can restore its lockout. */
  let latestChange = null;
  /** Authorization-loss block. It survives until the application restores authorization. */
  let revoked = false;

  const iso = () => now().toISOString();

  /** Authorization is checked by the application (the account record is the source of truth). */
  const isAllowed = () => {
    if (revoked) return false;
    try {
      return authorized() === true;
    } catch {
      return false;
    }
  };

  const unauthorized = () => ({
    ok: false,
    error: 'unauthorized',
    blocked: 'unauthorized',
    message: 'the local client is not authorized to use payloads'
  });

  /** Reads the persisted state record. Never throws. */
  const state = () => readState(id);

  /** The version this client last ACTIVATED, or null. A rollback re-activates an already stored version. */
  const storedVersion = () => {
    try {
      return store.current(id);
    } catch {
      return 'unreadable';
    }
  };

  /** The current gate, evaluated against what is actually stored. */
  const currentGate = () => {
    if (!isAllowed()) {
      return { ready: false, blocked: 'unauthorized', version: null, reason: 'the local client is not authorized' };
    }
    const version = storedVersion();
    if (version === 'unreadable') {
      return {
        ready: false,
        blocked: GATE_BLOCKERS.incompatible,
        version: null,
        reason: 'the stored payload could not be read'
      };
    }
    const evaluated = gateOf(state(), { storedVersion: version });

    // A reference that names a complete, stored version is only half the answer: the directory
    // must still hold the scripts. A half-written payload is never handed to a run.
    if (evaluated.ready && !store.isComplete(id, evaluated.version)) {
      return {
        ready: false,
        blocked: GATE_BLOCKERS.incompatible,
        version: null,
        reason: 'the stored payload is incomplete'
      };
    }
    return evaluated;
  };

  /**
   * Interprets one transport outcome. Only a TRANSPORT failure is retryable: a rejection, a
   * malformed body and a shape refusal are never retried as though the network had hiccupped.
   */
  const interpret = (transport) => {
    if (!transport || transport.ok !== true) {
      return {
        ok: false,
        error: transport?.aborted ? 'superseded' : 'unreachable',
        message: transport?.message ?? 'the server could not be reached',
        retryable: transport?.aborted !== true
      };
    }

    let body = null;
    try {
      body = JSON.parse(String(transport.text ?? ''));
    } catch {
      body = null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, error: 'malformed_response', message: 'the server response could not be read' };
    }

    if (body.ok !== true) {
      const code = typeof body.error === 'string' && body.error ? body.error : 'payload_unavailable';
      const message =
        typeof body.message === 'string' && body.message
          ? body.message
          : `the server refused the payload request (${transport.status})`;
      return { ok: false, error: code, message, status: transport.status };
    }

    const shape = validatePayloadResponse(body);
    if (!shape.ok) return { ok: false, error: shape.error, message: shape.message };

    return { ok: true, payload: shape.payload };
  };

  /** Runs every gate. Returns `{ ok, version, keyId }` or a refusal. */
  const verify = (payload) => {
    const hashes = verifyScriptHashes(payload.scripts, payload.hashes);
    if (!hashes.ok) return hashes;

    const signature = verifyDeliverySignature(payload.hashes, payload.meta.signature.delivery, {
      ...(keys === undefined ? {} : { keys })
    });
    if (!signature.ok) return signature;

    const manifest = validateDeliveredManifest(payload.manifest, {
      expectedId: id,
      scripts: payload.scripts,
      hashes: payload.hashes
    });
    if (!manifest.ok) return manifest;

    return { ok: true, version: manifest.version, keyId: signature.keyId };
  };

  /**
   * Commits the verified record.
   *
   * An UNCHANGED version is not rewritten: the content fingerprint of what is stored is compared
   * with what was verified, and equal content only refreshes the activation reference. A changed
   * (or new) version — including an older one after a rollback — is written atomically. One safe retry
   * exists, because re-writing an already verified record cannot activate anything by itself.
   */
  const commit = (payload) => {
    const record = {
      manifest: payload.manifest,
      scripts: payload.scripts,
      hashes: payload.hashes,
      meta: payload.meta
    };

    let last = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const version = payload.manifest.version;
        const stored = store.fingerprint(id, version);
        const delivered = fingerprintOf(record);
        const unchanged =
          stored !== null && stored === delivered && store.metadata(id, version) !== null && store.isComplete(id, version);

        if (!unchanged) store.write(record);
        return { ok: true, unchanged };
      } catch (error) {
        last = error;
      }
    }

    return {
      ok: false,
      error: 'payload_storage_failed',
      message: last?.message ?? 'the verified payload could not be stored'
    };
  };

  /** Records a refusal. Cryptographic failures set the integrity lockout. */
  const fail = (refusal) => {
    // An authorization loss during the request owns the cleanup; never write metadata after the
    // purge has run. The gate/store are already blocked/empty.
    if (!isAllowed()) return unauthorized();
    const current = state();
    const next = INTEGRITY_ERRORS.includes(refusal.error)
      ? markIntegrity(current, { code: refusal.error, message: refusal.message }, iso())
      : markRefused(current, { code: refusal.error, message: refusal.message }, iso());
    writeState(next);
    log.problem('payload', { step: 'refused', code: refusal.error });
    return { ok: false, ...refusal };
  };

  /** One fetch, with at most ONE safe retry — and only when no response arrived. */
  const fetchPayload = async (myController) => {
    const first = interpret(await api.payload(id, { signal: myController.signal }));
    if (first.ok || !first.retryable || myController.signal.aborted) return first;
    return interpret(await api.payload(id, { signal: myController.signal }));
  };

  const superseded = () => ({
    ok: false,
    error: 'superseded',
    message: 'a newer update superseded this request'
  });

  /**
   * One full refresh: fetch -> shape -> hashes -> signature -> manifest -> atomic commit ->
   * active reference.
   *
   * `force` starts a fresh attempt even when one is in flight (a newer notification); the
   * generation guard is what keeps the older one from ever storing or activating.
   */
  const refresh = async ({ reason = 'refresh', force = false } = {}) => {
    if (!isAllowed()) return unauthorized();
    if (inFlight && !force) return inFlight;

    const myGeneration = (generation += 1);
    const myController = new AbortController();
    controller = myController;

    /**
     * THE STAGE, RECORDED WHERE IT IS REACHED.
     *
     * A surface may say what the component is doing while it does it, and the only honest source for that is the
     * pipeline itself: each call below sits at the step it names, after that step has really begun. Nothing here
     * advances on a timer, and the stage is cleared when the attempt ends — however it ends.
     */
    const noteStage = (stage) => {
      if (!isAllowed()) return;
      try {
        writeState(markStage(state(), stage));
      } catch {
        // A stage is informational: failing to record one never fails the update.
      }
    };

    inFlight = (async () => {
      try {
        noteStage('downloading');
        const fetched = await fetchPayload(myController);
        if (!isAllowed()) return unauthorized();
        if (!fetched.ok) {
          // A superseded or aborted request is NOT a refusal: it says nothing about the payload,
          // so it must never be recorded as one.
          if (fetched.error === 'superseded' || myGeneration !== generation) return superseded();
          return fail(fetched);
        }

        // Before anything is written: a superseded result is discarded whole.
        if (myGeneration !== generation) return superseded();

        noteStage('verifying');
        const verified = verify(fetched.payload);
        if (!verified.ok) return fail(verified);

        if (!isAllowed()) return unauthorized();
        if (myGeneration !== generation) return superseded();

        noteStage('activating');
        const committed = commit(fetched.payload);
        if (!committed.ok) return fail(committed);

        if (!isAllowed()) return unauthorized();
        const current = state();

        if (myGeneration !== generation) {
          if (!isAllowed()) return unauthorized();
          // A newer notification landed inside the commit: the payload IS stored, so the
          // reference must agree with what is stored — but the newer update's lockout stays on
          // until IT is verified and activated.
          const activated = markVerified(current, { version: verified.version, keyId: verified.keyId, at: iso() });
          writeState(latestChange ? markPendingUpdate(activated, latestChange, iso()) : activated);
          store.noteKey(id, verified.version, verified.keyId, iso());
          store.retain(id, verified.version);
          noteStage('completing');
          return superseded();
        }

        writeState(markVerified(current, { version: verified.version, keyId: verified.keyId, at: iso() }));
        store.noteKey(id, verified.version, verified.keyId, iso());
        // THE REFERENCE IS IN PLACE, so this is the first moment an older version is provably unneeded: the gate
        // now resolves the new one. Cleanup can fail without failing the update — the next attempt retries it.
        try {
          store.retain(id, verified.version);
        } catch (error) {
          log.warn('payload', { step: 'retain-failed', version: verified.version, message: String(error?.message ?? error).slice(0, 160) });
        }
        noteStage('completing');
        log.info('payload', {
          step: 'activated',
          version: verified.version,
          reason,
          unchanged: committed.unchanged === true
        });
        return {
          ok: true,
          version: verified.version,
          keyId: verified.keyId,
          reason,
          unchanged: committed.unchanged === true
        };
      } catch (error) {
        // A local failure is never an account or integrity verdict.
        return fail({
          error: 'payload_refresh_failed',
          message: error?.message ?? 'the payload could not be refreshed'
        });
      } finally {
        if (controller === myController) controller = null;
        inFlight = null;
        noteStage(null);
      }
    })();

    return inFlight;
  };

  /**
   * A payload-update NOTIFICATION arrived.
   *
   * The lockout goes on BEFORE any fetch, so new sessions stop immediately even if the network
   * disappears this instant. The notification is never treated as proof that the payload
   * changed — the fetched payload is what decides.
   */
  const noteUpdate = async (change = {}) => {
    if (!isAllowed()) return unauthorized();
    if (change?.payloadId !== id) return { ok: false, error: 'not_our_payload' };

    latestChange = { ...change };
    generation += 1;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // Already finished.
      }
      controller = null;
    }

    writeState(markPendingUpdate(state(), change, iso()));
    return refresh({ reason: 'update', force: true });
  };

  /**
   * The state a SESSION START needs: the gate, plus a fetch only when the payload is not already
   * usable. This is what keeps an unchanged payload from being downloaded on every run.
   */
  const ensure = async () => {
    if (!isAllowed()) return unauthorized();
    const before = currentGate();
    if (before.ready) return { ok: true, version: before.version, fetched: false };

    // An integrity lockout is NOT resolved by fetching: a tampering verdict is cleared only by a
    // payload that passes every gate, and the operator's explicit refresh is what asks for it.
    if (before.blocked === GATE_BLOCKERS.integrity) return { ok: false, ...before };

    const refreshed = await refresh({ reason: 'ensure' });
    if (refreshed.ok !== true) return { ok: false, ...refreshed, blocked: refreshed.error ?? null };

    const after = currentGate();
    return after.ready ? { ok: true, version: after.version, fetched: true } : { ok: false, ...after };
  };

  /**
   * The non-secret payload status a surface may show: the INTERNAL document (log, tests, decisions).
   *
   * A surface reads `publicStatus()` instead. This one still names the payload id, the verifying key and the
   * verifier's own sentences — exactly what must not travel to a browser.
   */
  const status = () =>
    isAllowed()
      ? describe(state(), currentGate())
      : {
          payloadId: id,
          version: null,
          ready: false,
          blocked: 'unauthorized',
          reason: 'the local client is not authorized',
          state: null
        };

  return {
    id,

    /** The session gate: may a NEW session start on the stored payload? */
    gate: currentGate,

    /** The INTERNAL status, unchanged for every existing reader inside the client. */
    status,

    /** THE USER-FACING DOCUMENT: a curated view with no id, no key, no hash and no raw sentence in it. */
    publicStatus: () => publicStatus(status()),

    /**
     * The ACTIVE VERIFIED payload record — the ONE way a consumer may obtain payload content.
     *
     * It refuses unless the gate is READY, so a lockout, a missing payload or a reference that
     * disagrees with what is stored yields a refusal and never a partial or "best effort" record.
     * The record is re-read here and its version must still be the version the gate approved.
     */
    active: () => {
      const gateResult = currentGate();
      if (gateResult.ready !== true) {
        return {
          ok: false,
          error: gateResult.blocked,
          message: gateResult.reason,
          blocked: gateResult.blocked
        };
      }

      let record = null;
      try {
        record = store.read(id, gateResult.version);
      } catch {
        record = null;
      }

      if (!record) return { ok: false, error: 'no_payload', message: 'no payload is stored' };
      if (record.manifest?.version !== gateResult.version) {
        return {
          ok: false,
          error: 'incompatible',
          message: 'the stored payload changed while it was being read'
        };
      }
      return { ok: true, id, version: gateResult.version, keyId: state().keyId, record };
    },

    refresh,
    ensure,
    noteUpdate,

    /** Records the update-stream state. Informational: it never affects the gate. */
    noteStream: (streamState = {}) => {
      if (!isAllowed()) return streamState;
      writeState(withStream(state(), streamState));
      return streamState;
    },

    /** The cached versions this client holds, newest first (metadata only). */
    versions: () => (isAllowed() ? store.versions(id) : []),

    /** Blocks all payload use until `allow()`; aborts and invalidates an in-flight refresh. */
    block: () => {
      revoked = true;
      generation += 1;
      latestChange = null;
      try {
        controller?.abort();
      } catch {
        // Already finished.
      }
      controller = null;
      inFlight = null;
      return { ok: true };
    },

    /** Allows payload use again after a valid authorization is restored. */
    allow: () => {
      revoked = false;
      return { ok: true };
    },

    /** Sweeps temporary directories an interrupted commit may have left behind. */
    sweep: () => store.sweep()
  };
}
