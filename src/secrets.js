/**
 * Sealing local secrets at rest — one implementation, used by the Gmail tokens and by the saved BLS
 * access key.
 *
 * WHY SEALING AT ALL: the local database is copied, backed up and inspected casually. A refresh token
 * or an access key sitting in a plaintext column is a credential in every copy of that file. AES-256-GCM
 * under a key that lives in its OWN file (`data/config/*.key`) means the database alone is not enough,
 * and deleting a key file is a working "forget everything".
 *
 * WHAT THIS IS NOT: it is not operating-system credential storage (DPAPI / Keychain / libsecret). Anyone
 * who can read both the database and the key file can decrypt the value — the sealing protects a copy
 * of one without the other, not a compromised account. That limitation is stated wherever a secret is
 * stored, and it is never described as "encrypted and safe".
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** AES-256-GCM: 32-byte key, 12-byte IV, 16-byte tag. */
const KEY_BYTES = 32;
const IV_BYTES = 12;
const CIPHER = 'aes-256-gcm';
const VERSION = 'v1';

/**
 * Reads one local key file, creating it (32 random bytes, mode 0600) on first use.
 *
 * A file that exists but is the wrong size is REFUSED rather than replaced: replacing it would
 * silently invalidate every value sealed under it.
 */
export function readKey({ file, create = true }) {
  if (!file) throw new Error('a key file path is required');

  if (existsSync(file)) {
    const text = readFileSync(file).toString('utf8').trim();
    const key = Buffer.from(text, 'base64');
    if (key.length !== KEY_BYTES) {
      const error = new Error('the local key file is not a 32-byte key');
      error.code = 'secret_key_invalid';
      throw error;
    }
    return key;
  }

  if (create !== true) return null;

  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(KEY_BYTES);
  writeFileSync(file, key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows has no POSIX mode; the file is still inside the git-ignored data directory.
  }
  return key;
}

/** Seals one JSON value: `v1:<iv>:<tag>:<ciphertext>`, all base64. */
export function seal(value, key) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join(':');
}

/**
 * Opens one sealed value.
 *
 * A wrong key, a truncated blob or a tampered ciphertext all fail the authentication tag, which is the
 * point of GCM: the failure is an error the caller must handle, never a silently empty value.
 */
export function open(sealed, key) {
  const parts = String(sealed ?? '').split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    const error = new Error('the sealed value is not in the expected format');
    error.code = 'secret_record_invalid';
    throw error;
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv(CIPHER, key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}
