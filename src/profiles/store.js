/**
 * LOCAL PROFILES — the agency owner's own identities, created on this machine.
 *
 * THEY ARE NOT MAIN-SERVER PROFILES. The main server answers "which profile is this installation
 * authorized as" (`account.profileId`) on its own contract; this table is a different thing: identities
 * the owner creates here, each with its own label, Gmail address, Google OAuth configuration and
 * declared-variable values. Nothing here is sent to the main server, and nothing here grants
 * authorization.
 *
 * IDENTITY. The id is generated HERE (`PROFILE-XXX-XXX-XXX`), never typed and never edited afterwards:
 * it is the key the OAuth configuration, the values and the sessions hang off. The alphabet omits
 * characters people misread (0/O, 1/I), and uniqueness is enforced by the primary key with a bounded
 * retry rather than by hope.
 *
 * SECRETS. This module stores none: the Google application credentials belong to the agency
 * (`../gmail/agency.js`) and a profile's refresh token to `../gmail/store.js`, both sealed with the shared
 * implementation (`../secrets.js`, AES-256-GCM). Nothing here ever returns a credential.
 */

import { randomBytes } from 'node:crypto';

import * as db from '../sqlite/index.js';

/** The id shape the whole feature promises. */
export const PROFILE_ID_PATTERN = /^PROFILE-[A-Z2-9]{3}-[A-Z2-9]{3}-[A-Z2-9]{3}$/;

/** No ambiguous characters, because these are read off a screen. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Bounds: the whole client, and the two user-supplied fields. One profile is created per operation. */
export const PROFILE_LIMITS = Object.freeze({ total: 500, label: 64, gmail: 254 });

/** Bounded retry on an id collision (24^9 space, so this is a formality). */
const ID_ATTEMPTS = 5;

/** A refusal in the shape the rest of the backend uses. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * One generated profile id.
 *
 * `bytes` is injectable so a test can pin a collision; production always uses the CSPRNG.
 */
export function generateProfileId(bytes = (size) => randomBytes(size)) {
  const pick = (count) => Array.from(bytes(count), (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  return `PROFILE-${pick(3)}-${pick(3)}-${pick(3)}`;
}

/**
 * A Gmail address the way this feature understands it.
 *
 * Deliberately strict about the DOMAIN (a profile is a Gmail identity) and deliberately not strict about
 * RFC 5322 (no real address is refused, and a refusal says what to fix).
 */
export function normalizeGmail(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text) return { ok: false, error: 'gmail_required', message: 'A Gmail address is required for every profile.' };
  if (text.length > PROFILE_LIMITS.gmail) {
    return { ok: false, error: 'gmail_invalid', message: 'That Gmail address is too long.' };
  }
  if (!/^[a-z0-9](?:[a-z0-9._%+-]{0,62})@gmail\.com$/.test(text)) {
    return { ok: false, error: 'gmail_invalid', message: 'Use a full Gmail address, for example name@gmail.com.' };
  }
  return { ok: true, value: text };
}

/** A label is optional, and a long one is trimmed rather than rejected. */
export function normalizeLabel(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return text.slice(0, PROFILE_LIMITS.label);
}

const COLUMNS = 'id, label, gmail, created_at, updated_at';

/** One row, as every surface sees it. Never a secret. */
const toProfile = (row) =>
  row ? { id: row.id, label: row.label, gmail: row.gmail, createdAt: row.created_at, updatedAt: row.updated_at } : null;

/**
 * Every profile, newest first.
 *
 * A profile is a self-contained bundle: its declared-variable values, its Gmail address and its
 * authorization. Sessions name a profile; nothing else is assigned to it, and there is no inventory to
 * claim (each session owns its own browser profile).
 */
export function list({ limit = PROFILE_LIMITS.total } = {}) {
  const rows = db
    .get()
    .prepare(`SELECT ${COLUMNS} FROM profiles ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(Math.min(Number(limit) || PROFILE_LIMITS.total, PROFILE_LIMITS.total));
  return rows.map(toProfile);
}

/** One profile, or null. */
export function get(id) {
  const row = db.get().prepare(`SELECT ${COLUMNS} FROM profiles WHERE id = ?`).get(String(id ?? ''));
  return row ? toProfile(row) : null;
}

/** How many exist. */
export function count() {
  return db.get().prepare('SELECT COUNT(*) AS n FROM profiles').get().n;
}


/**
 * Creates ONE profile.
 *
 * A profile is its label, its Gmail address and the values it will hold; nothing else is assigned to
 * it, because a session owns its own browser and its own browser profile. The row is written in one
 * transaction, so a refusal leaves nothing half-saved.
 *
 * @param {object} input
 * @param {string} [input.label] - optional; trimmed, never required
 * @param {string} input.gmail - required and validated by `normalizeGmail`
 */
export function create({
  label = '',
  gmail = '',
  extensions = undefined,
  generate = generateProfileId,
  now = () => new Date()
} = {}) {
  if (extensions !== undefined) {
    // A DECLARED FIELD THAT NO LONGER MEANS ANYTHING IS REFUSED BY NAME, never ignored: the extension
    // architecture is gone, and a caller that still sends a selection deserves to be told.
    return refusal('extensions_removed', 'This build has no extension assignments: every session owns its own browser.', {
      field: 'extensions'
    });
  }
  const address = normalizeGmail(gmail);
  if (address.ok !== true) return refusal(address.error, address.message, { field: 'gmail' });

  if (count() + 1 > PROFILE_LIMITS.total) {
    return refusal('profile_limit', `This client holds at most ${PROFILE_LIMITS.total} profiles.`, {
      limit: PROFILE_LIMITS.total
    });
  }

  const at = now().toISOString();
  const cleanLabel = normalizeLabel(label);
  const insertProfile = db.get().prepare(
    'INSERT INTO profiles (id, label, gmail, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  );
  const profileExists = db.get().prepare('SELECT 1 AS present FROM profiles WHERE id = ?');

  let id = null;
  try {
    db.tx(() => {
      for (let attempt = 0; attempt < ID_ATTEMPTS; attempt += 1) {
        const candidate = generate();
        if (!PROFILE_ID_PATTERN.test(candidate)) continue;
        if (profileExists.get(candidate)) continue;
        id = candidate;
        break;
      }
      if (!id) throw new Error('profile_id_collision');

      insertProfile.run(id, cleanLabel, address.value, at, at);
    });
  } catch (error) {
    return refusal('storage_failed', 'The profile could not be created. Nothing was saved.', {
      detail: String(error?.message ?? error).includes('profile_id_collision') ? 'profile_id_collision' : null
    });
  }

  return { ok: true, profile: get(id), profiles: list() };
}

/** Renames and/or re-addresses one profile. The id is never editable. */
export function update(id, patch = {}, { now = () => new Date() } = {}) {
  const key = String(id ?? '');
  const current = get(key);
  if (!current) return refusal('profile_not_found', 'That profile does not exist.');
  if (Object.prototype.hasOwnProperty.call(patch, 'extensions')) {
    return refusal('extensions_removed', 'This build has no extension assignments: every session owns its own browser.', {
      field: 'extensions'
    });
  }

  let gmail = current.gmail;
  if (Object.prototype.hasOwnProperty.call(patch, 'gmail')) {
    const checked = normalizeGmail(patch.gmail);
    if (checked.ok !== true) return refusal(checked.error, checked.message, { field: 'gmail' });
    gmail = checked.value;
  }

  const label = Object.prototype.hasOwnProperty.call(patch, 'label') ? normalizeLabel(patch.label) : current.label;
  const at = now().toISOString();

  try {
    db.get().prepare('UPDATE profiles SET label = ?, gmail = ?, updated_at = ? WHERE id = ?').run(label, gmail, at, key);
  } catch {
    return refusal('storage_failed', 'The profile could not be saved.');
  }

  return { ok: true, profile: get(key) };
}

/** Sessions that name this profile. Deleting a profile must not orphan them. */
export function usedBy(id) {
  return db
    .get()
    .prepare('SELECT id FROM automation_sessions WHERE profile_id = ? ORDER BY created_at DESC')
    .all(String(id ?? ''))
    .map((row) => row.id);
}

/**
 * Deletes ONE profile and only what belongs to it.
 *
 * Refused while a session still names it (`profile_in_use`): removing the configuration a session runs as
 * would leave that session pointing at nothing. Its OAuth configuration and declared values go with it;
 * no other profile, session, proxy or account row is touched.
 */
export function remove(id) {
  const key = String(id ?? '');
  const profile = get(key);
  if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

  const sessions = usedBy(key);
  if (sessions.length) {
    return refusal('profile_in_use', 'This profile is used by a session. Remove that session first.', { sessions });
  }

  db.tx(() => {
    // The profile's OWN records go with it: its Google authorization (`profile_gmail`), its declared
    // values, and any legacy per-profile OAuth row from before the credentials moved to the agency.
    db.get().prepare('DELETE FROM profile_gmail WHERE profile_id = ?').run(key);
    db.get().prepare('DELETE FROM profile_oauth WHERE profile_id = ?').run(key);
    db.get().prepare('DELETE FROM profile_data WHERE profile_id = ?').run(key);
    db.get().prepare('DELETE FROM profiles WHERE id = ?').run(key);
  });

  return { ok: true, removed: profile };
}


// ---- the profile's declared-variable values ---------------------------------
//
// There is NO per-profile Google OAuth configuration in this module any more. The client id and secret
// belong to the AGENCY (`../gmail/agency.js`, written on Account -> Agency and sealed at rest); a profile
// holds only its own AUTHORIZATION — its Google account and refresh token, in `profile_gmail`, managed by
// `../gmail/registry.js`. Keeping a credential path here would mean two places to write the same
// application, and no way to say which one was live.

/**
 * The storage adapter `createDataController` expects, bound to ONE profile.
 *
 * The controller reads and writes a single key holding `{ schema: { variables: … } }`; this adapter keeps
 * that document in `profile_data`, so two profiles cannot see or overwrite each other and the existing
 * manifest validation applies unchanged.
 */
export function dataStore(profileId) {
  const key = String(profileId ?? '');

  return {
    get(_key, fallback = null) {
      const row = db.get().prepare('SELECT value FROM profile_data WHERE profile_id = ?').get(key);
      return row ? db.readJson(row.value, fallback) : fallback;
    },
    set(_key, value) {
      db.get()
        .prepare(
          `INSERT INTO profile_data (profile_id, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (profile_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(key, db.writeJson(value), new Date().toISOString());
      return value;
    },
    remove() {
      db.get().prepare('DELETE FROM profile_data WHERE profile_id = ?').run(key);
    }
  };
}

/** Whether a profile has stored any values at all. */
export function hasValues(profileId) {
  return Boolean(
    db.get().prepare('SELECT 1 AS present FROM profile_data WHERE profile_id = ?').get(String(profileId ?? ''))
  );
}
