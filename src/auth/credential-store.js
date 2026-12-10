/**
 * The SAVED BLS access key — remembered across launches, sealed at rest.
 *
 * WHY IT IS REMEMBERED: the client is a desktop application now, not a browser session. A user who has
 * to paste an access key on every launch will keep it in a text file instead, which is worse. The key is
 * therefore saved on a confirmed sign-in and cleared on sign-out or on a definitive rejection.
 *
 * HOW IT IS PROTECTED: sealed with AES-256-GCM (`../secrets.js`) under a key in
 * `data/config/access-key.key` (0600 where the platform supports it). The row holds CIPHERTEXT, so a
 * copy of the database alone cannot sign in, and deleting that one key file forgets the credential.
 *
 * ITS LIMIT, stated plainly: this is not operating-system credential storage. Anything that can read
 * BOTH the database and the key file can recover the key. No surface, log or diagnostic ever returns the
 * plaintext, and the value is only ever read into process memory to build `X-BLS-KEY`.
 */

import * as db from '../sqlite/index.js';
import { accessKeyFile } from '../paths.js';
import { open, readKey, seal } from '../secrets.js';

/** The single row holding the saved credential. */
export const CREDENTIAL_ROW = 1;

/** A sealed record that cannot be opened is REPORTED, never treated as "no key saved". */
export const CREDENTIAL_ERROR = 'saved_key_unreadable';

/**
 * The credential store.
 *
 * @param {object} [options]
 * @param {string} [options.file] - the sealing key file (tests pass their own).
 * @param {() => Date} [options.now]
 */
export function createCredentialStore({ file = accessKeyFile, now = () => new Date() } = {}) {
  /** Writes (or replaces) the saved key. The plaintext never leaves this call except into the cipher. */
  function save(key) {
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw new Error('a saved key must be a non-empty string');
    }
    db.get()
      .prepare(
        `INSERT INTO auth_credential (id, key_cipher, saved_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET key_cipher = excluded.key_cipher, saved_at = excluded.saved_at`
      )
      .run(seal({ key: key.trim() }, readKey({ file })), now().toISOString());
    return true;
  }

  /**
   * The saved key, or null when nothing is saved.
   *
   * @returns {string|null}
   * @throws {Error & {code: 'saved_key_unreadable'}} when a row exists but cannot be opened — a missing
   *   key file or a tampered row must not silently become "signed out", because the user would then be
   *   asked for a key they already saved.
   */
  function read() {
    const row = db.get().prepare('SELECT key_cipher FROM auth_credential WHERE id = 1').get();
    if (!row) return null;

    let opened = null;
    try {
      opened = open(row.key_cipher, readKey({ file, create: false }) ?? Buffer.alloc(0));
    } catch (cause) {
      const error = new Error('the saved access key could not be read');
      error.code = CREDENTIAL_ERROR;
      error.cause = cause;
      throw error;
    }
    return typeof opened?.key === 'string' && opened.key ? opened.key : null;
  }

  /** Forgets the saved key. Idempotent. */
  function clear() {
    db.get().prepare('DELETE FROM auth_credential WHERE id = 1').run();
    return true;
  }

  /** Whether a key is saved, WITHOUT opening it (the key file is not required to answer). */
  function has() {
    const row = db.get().prepare('SELECT 1 AS present FROM auth_credential WHERE id = 1').get();
    return row !== undefined;
  }

  /** When the saved key was written, or null. Never the key. */
  function savedAt() {
    const row = db.get().prepare('SELECT saved_at FROM auth_credential WHERE id = 1').get();
    return row?.saved_at ?? null;
  }

  return { save, read, clear, has, savedAt };
}

/** The process-wide store, with the shipped key file. */
export const credentialStore = createCredentialStore();
