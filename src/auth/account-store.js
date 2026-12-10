/**
 * Account-state persistence — where the account record and the access key live.
 *
 * THE STORED SPLIT, AND WHY IT IS THE SAME SPLIT
 * ---------------------------------------------
 * The extension keeps the non-secret account record in `chrome.storage.local` and the key
 * itself in `chrome.storage.session` — "short-lived, cleared when the browser session ends,
 * never returned by readAccount() and never placed in a snapshot"
 * (the retired `client/auth/account-store.js`).
 *
 * The local application has no browser session, so it reproduces that split with the two
 * stores it actually has:
 *   SQLite `auth_account`   the NON-SECRET account record: state, connection, profile id,
 *                           statuses, timestamps, last safe error. Never the key, and NEVER the
 *                           device identifier - `X-BLS-CLIENT` is read from the Windows
 *                           installation on demand (`./identity.js`), not duplicated here.
 *   SQLite `auth_credential` the access key, SEALED with AES-256-GCM (`./credential-store.js`, key
 *                           in `data/config/access-key.key`). Written only after a CONFIRMED
 *                           registration so a launch can restore the session; deleted on sign-out
 *                           and on a definitive rejection. Never returned by `readAccount()`, never
 *                           in a snapshot, never in a log line.
 *   process memory          the plaintext, for the life of the run. Read only by the main-server
 *                           boundary to build request headers, and by nothing else.
 */

import * as db from '../sqlite/index.js';
import { createSnapshot } from './auth-state.js';
import { readDeviceClientId } from './identity.js';
import { credentialStore, CREDENTIAL_ERROR } from './credential-store.js';

/** The single row of the account record. */
export const ACCOUNT_ROW = 1;

/**
 * The access key, in memory for the life of this process. Deliberately module-private: no accessor
 * returns it to a surface, and `credentials()` is the only reader, used to build request headers.
 *
 * It is also SAVED (sealed, `./credential-store.js`) so a launch can restore the session — that file
 * documents exactly how well protected the saved copy is.
 */
let accessKey = null;

/** The last reason the SAVED key could not be read, or null. Reported, never swallowed. */
let credentialProblem = null;

/**
 * True when a credential can authenticate this process: one is held, or one is saved.
 *
 * `hasSavedKey()` answers the narrower question ("is anything saved?") without opening the sealed row,
 * which is what a login screen needs to decide between Login and a retry screen.
 */
export function hasAccessKey() {
  return readAccessKey() !== null;
}

/** Whether a credential is SAVED for the next launch. Never opens it. */
export function hasSavedKey() {
  return credentialStore.has();
}

/** When the saved credential was written, or null. Never the key. */
export function savedKeyAt() {
  return credentialStore.savedAt();
}

/** The last unreadable-saved-key problem, or null. Code + message only, never a value. */
export function readCredentialProblem() {
  return credentialProblem ? { ...credentialProblem } : null;
}

/**
 * Reads the persisted account record as a normalized snapshot. Absence is `signed_out` — never
 * an error. The recorded connection is preserved: a restart must not erase a `disconnected`
 * finding before any new check ran.
 */
export function readAccount() {
  const row = db.get()
    .prepare(
      `SELECT state, connection, profile_id, registered, profile_status, key_status,
              key_expires, owner_status, last_checked_at, last_error
         FROM auth_account WHERE id = ?`
    )
    .get(ACCOUNT_ROW);

  if (!row) return createSnapshot({ state: 'signed_out', connection: 'unknown' });

  return createSnapshot({
    state: row.state,
    connection: row.connection,
    // The device identifier is NOT read back from storage: it belongs to the installation, and a
    // surface that needs it resolves it live (`describeDevice()`).
    clientId: null,
    profileId: row.profile_id,
    registered: row.registered === null ? null : row.registered === 1,
    profileStatus: row.profile_status,
    keyStatus: row.key_status,
    keyExpires: row.key_expires,
    ownerStatus: row.owner_status,
    lastCheckedAt: row.last_checked_at,
    lastError: db.readJson(row.last_error, null)
  });
}

/**
 * Persists the NON-SECRET part of a snapshot as the account record.
 *
 * `signing_in` is transient: the persisted state is always the last VALID state, so a restart
 * can never resurrect a half-submission.
 */
export function writeAccount(snapshot) {
  const s = createSnapshot(snapshot);
  const record = {
    state: s.state === 'signing_in' ? 'signed_out' : s.state,
    connection: s.connection,
    // Deliberately null: the device identifier is never written to this database.
    clientId: null,
    profileId: s.profileId,
    registered: s.registered === null ? null : s.registered ? 1 : 0,
    profileStatus: s.profileStatus,
    keyStatus: s.keyStatus,
    keyExpires: s.keyExpires,
    ownerStatus: s.ownerStatus,
    lastCheckedAt: s.lastCheckedAt,
    lastError: s.lastError
  };

  db.get()
    .prepare(
      `INSERT INTO auth_account (id, state, connection, client_id, profile_id, registered,
                                 profile_status, key_status, key_expires, owner_status,
                                 last_checked_at, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         state = excluded.state,
         connection = excluded.connection,
         client_id = excluded.client_id,
         profile_id = excluded.profile_id,
         registered = excluded.registered,
         profile_status = excluded.profile_status,
         key_status = excluded.key_status,
         key_expires = excluded.key_expires,
         owner_status = excluded.owner_status,
         last_checked_at = excluded.last_checked_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`
    )
    .run(
      ACCOUNT_ROW,
      record.state,
      record.connection,
      record.clientId,
      record.profileId,
      record.registered,
      record.profileStatus,
      record.keyStatus,
      record.keyExpires,
      record.ownerStatus,
      record.lastCheckedAt,
      record.lastError ? db.writeJson(record.lastError) : null,
      new Date().toISOString()
    );

  return record;
}

/**
 * The held access key, or null. The only reader of the credential.
 *
 * A key that was saved by a previous launch is loaded from the sealed store on first use, so a restart
 * can validate it instead of asking for it again. A saved row that cannot be OPENED is reported through
 * `readCredentialProblem()` and treated as "no key" for this process — sign-in still works, and the
 * surface can tell the user why the saved one was unusable.
 */
export function readAccessKey() {
  if (typeof accessKey === 'string' && accessKey.length > 0) return accessKey;

  try {
    const saved = credentialStore.read();
    if (saved === null) return null;
    accessKey = saved;
    credentialProblem = null;
    return accessKey;
  } catch (error) {
    credentialProblem = {
      code: error?.code === CREDENTIAL_ERROR ? CREDENTIAL_ERROR : 'saved_key_unreadable',
      message: error?.message ?? 'the saved access key could not be read'
    };
    return null;
  }
}

/**
 * Holds the access key for the remainder of this process AND saves it (sealed) for the next one.
 * `key` must be a non-empty string; it is never returned to a surface.
 */
export function writeAccessKey(key) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new Error('an access key must be a non-empty string');
  }
  accessKey = key.trim();
  credentialProblem = null;
  credentialStore.save(accessKey);
  return true;
}

/**
 * Forgets the key — memory and saved copy — while KEEPING the account record.
 *
 * This is what a definitive rejection does: the credential is gone (so the next launch shows Login
 * instead of retrying a dead key), and the last verdict stays readable so the screen can explain it.
 */
export function clearAccessKey() {
  accessKey = null;
  credentialProblem = null;
  credentialStore.clear();
  return true;
}

/**
 * Clears BOTH halves — the credential and the stored account record — so "no account" always means
 * exactly one thing: nothing stored anywhere.
 */
export function clearAccount() {
  clearAccessKey();
  db.get().prepare('DELETE FROM auth_account WHERE id = ?').run(ACCOUNT_ROW);
}

/**
 * The credential triple the main-server boundary builds its headers from, or null.
 *
 * The three parts must all be present: a half-empty credential is not a credential, and the server
 * refuses it (`missing_credentials`). The local client therefore never sends one.
 *
 * `X-BLS-CLIENT` is resolved HERE, from the Windows installation, and never from storage. If the
 * device cannot be identified the answer is `null` — no headers, no request — which is the same
 * fail-closed path a missing key takes.
 *
 * @param {object} [options]
 * @param {() => Promise<string>} [options.deviceId] - an injected resolver (tests); defaults to the
 *   real `node-machine-id` read in `./identity.js`.
 */
export async function credentials({ deviceId = readDeviceClientId } = {}) {
  const key = readAccessKey();
  if (!key) return null;

  const account = readAccount();
  if (!account.profileId) return null;

  let clientId = null;
  try {
    clientId = await deviceId();
  } catch {
    // Fail closed: an unidentified device sends nothing.
    return null;
  }
  if (!clientId) return null;

  return { key, clientId, profileId: account.profileId };
}
