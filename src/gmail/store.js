import * as db from '../sqlite/index.js';
import { gmailKeyFile } from '../paths.js';
import { readKey as readSecretKey, seal as sealSecret, open as openSecret } from '../secrets.js';

/**
 * The Gmail key helpers are the SHARED sealing implementation (`../secrets.js`), re-exported here so
 * every existing caller and test keeps the same import, and the file name stays the key default.
 */
export function readKey({ file = gmailKeyFile, create = true } = {}) {
  return readSecretKey({ file, create });
}

export const seal = sealSecret;
export const open = openSecret;

/**
 * ONE PROFILE'S GMAIL AUTHORIZATION.
 *
 * The unit is a profile, not an installation: profile A may be authorized as a@gmail.com and profile B
 * as b@gmail.com at the same time, with the same agency OAuth application behind both. The row is keyed
 * by `profile_id`, so one profile's refresh token can never be read through another profile's id — a
 * wrong id reads nothing rather than somebody else's mailbox.
 *
 * `read()` returns the TOKENS to the controller and to nobody else; `status()` — the shape a surface or
 * a payload ever sees — carries the address, the scope, the expiry and the fingerprint of the client
 * that issued them, and no token of any kind.
 *
 * `clientFingerprint` is what makes a changed OAuth application visible: a stored token whose
 * fingerprint no longer matches the agency configuration is UNUSABLE (Google binds a refresh token to
 * the client that issued it), and `status().reconnectRequired` says so without deleting anything.
 */
export function createGmailStore({ profileId, file = gmailKeyFile, now = () => new Date() } = {}) {
  const key = String(profileId ?? '');
  if (!key) throw new Error('the Gmail store needs a profile id');

  const readRecord = () =>
    db
      .get()
      .prepare(
        `SELECT profile_id, email, scope, token_cipher, expires_at, connected_at, updated_at, last_error,
                client_fingerprint
           FROM profile_gmail WHERE profile_id = ?`
      )
      .get(key) ?? null;

  return {
    /** The profile this store is bound to. Never a token. */
    profileId: key,

    /** The sealed tokens, or null when nothing is connected for this profile. */
    read() {
      const row = readRecord();
      if (!row) return null;
      let tokens = null;
      try {
        tokens = openSecret(row.token_cipher, readKey({ file }));
      } catch (error) {
        return {
          profileId: row.profile_id,
          email: row.email,
          scope: row.scope,
          expiresAt: row.expires_at,
          connectedAt: row.connected_at,
          clientFingerprint: row.client_fingerprint,
          tokens: null,
          error: { code: error?.code ?? 'gmail_key_unreadable', message: 'the stored tokens could not be opened' }
        };
      }
      return {
        profileId: row.profile_id,
        email: row.email,
        scope: row.scope,
        expiresAt: row.expires_at,
        connectedAt: row.connected_at,
        clientFingerprint: row.client_fingerprint,
        tokens
      };
    },

    /**
     * Writes (or replaces) THIS profile's connection. `expiresAt` is the access token's own expiry;
     * `fingerprint` is the agency client that issued it.
     */
    save({ email = null, scope = null, tokens, expiresAt = null, fingerprint = null }) {
      const at = now().toISOString();
      const existing = readRecord();
      db.get()
        .prepare(
          `INSERT INTO profile_gmail
             (profile_id, email, scope, token_cipher, expires_at, connected_at, updated_at, last_error, client_fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT (profile_id) DO UPDATE SET
             email = excluded.email, scope = excluded.scope, token_cipher = excluded.token_cipher,
             expires_at = excluded.expires_at, updated_at = excluded.updated_at, last_error = NULL,
             client_fingerprint = excluded.client_fingerprint`
        )
        .run(key, email, scope, seal(tokens, readKey({ file })), expiresAt, existing?.connected_at ?? at, at, fingerprint);
      return { ok: true };
    },

    /** Records a failure WITHOUT touching a working connection's tokens. */
    noteError(message) {
      db.get()
        .prepare('UPDATE profile_gmail SET last_error = ?, updated_at = ? WHERE profile_id = ?')
        .run(String(message ?? '').slice(0, 200), now().toISOString(), key);
      return { ok: true };
    },

    /** Forgets this profile's connection (the key file is left alone: it is not the connection). */
    clear() {
      db.get().prepare('DELETE FROM profile_gmail WHERE profile_id = ?').run(key);
      return { ok: true };
    },

    /**
     * The non-secret shape. Never a token.
     *
     * `reconnectRequired` is answered by the caller (`app.js` compares the fingerprint with the current
     * agency configuration), because this store does not read the agency settings.
     */
    status() {
      const row = readRecord();
      if (!row) return { profileId: key, connected: false };
      return {
        profileId: key,
        connected: true,
        email: row.email,
        scope: row.scope,
        expiresAt: row.expires_at,
        connectedAt: row.connected_at,
        updatedAt: row.updated_at,
        lastError: row.last_error,
        clientFingerprint: row.client_fingerprint
      };
    }
  };
}

/** Which profiles hold an authorization at all (used for the effect of an agency change). */
export function profilesWithAuthorization() {
  return db
    .get()
    .prepare('SELECT profile_id, client_fingerprint FROM profile_gmail ORDER BY profile_id')
    .all()
    .map((row) => ({ profileId: row.profile_id, clientFingerprint: row.client_fingerprint }));
}
