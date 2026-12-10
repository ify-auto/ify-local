/**
 * THE AGENCY'S GOOGLE OAUTH APPLICATION — ONE Desktop client id every profile shares.
 *
 * WHY IT LIVES HERE AND NOT IN A PROFILE. A Google OAuth *application* is one thing: a Desktop client
 * id and the consent screen behind it. A Google *account* is another: whoever signed in and the
 * refresh token that proves it. The first belongs to the agency (configure it once, on Account ->
 * Agency); the second belongs to each profile, in `profile_gmail`.
 *
 * THE CONTRACT IS DESKTOP ONLY. There is no Web Application mode, no registered redirect URI and no
 * fixed port: a Desktop client protects the flow with PKCE and a temporary loopback listener on a port
 * the operating system picks (`./loopback.js`).
 *
 * THE SECRET IS THE DESKTOP CLIENT'S OWN, AND GOOGLE REQUIRES IT AT THE TOKEN ENDPOINT. A Desktop
 * secret is not confidential — Google ships it in the client's downloaded JSON — but a token request
 * without it is answered `invalid_request`, which is exactly the failure this module's configuration
 * has to make possible to fix. The value is therefore ACCEPTED (never demanded at save time) and SEALED
 * at rest (AES-256-GCM, `../secrets.js`, under the mailbox key file, which lives outside the database);
 * it is never returned to a page, never logged, and only the OAuth client reads it.
 *
 * WHAT A READER MAY SEE: `agencyOAuth()` — configured, the client id, whether a secret is stored and
 * readable, the contract, when it changed, a non-reversible fingerprint of the client id, and whether a
 * legacy Web configuration was replaced. Never the secret.
 *
 * THE FINGERPRINT IS WHAT MAKES A CLIENT-ID CHANGE HONEST. Google binds a refresh token to the client
 * that requested it: changing the client id makes every stored token unusable (they must be
 * reconnected), so `changed` reports it instead of the caller guessing.
 *
 * MIGRATION IS A REPLACEMENT, NOT A REINTERPRETATION. A record written by the old Web Application
 * implementation (it carries a `secretCipher`) is REMOVED at startup, and a marker records that it was
 * — it is never read back as a Desktop client, because a Web client id and a Desktop client id are
 * different registrations at Google. Profile authorizations are never touched: only the configuration
 * an operator must re-enter changes.
 */

import { createHash } from 'node:crypto';

import * as db from '../sqlite/index.js';
import * as settings from '../config/settings.js';
import { gmailKeyFile } from '../paths.js';
import { open as openSecret, readKey, seal } from '../secrets.js';
import { ACCESS_TYPE, GOOGLE_OAUTH_PROVIDER, GOOGLE_OAUTH_TYPE, GMAIL_SCOPE, PKCE_METHOD } from './oauth.js';

/** The one settings key this configuration occupies. */
export const AGENCY_OAUTH_KEY = 'agencyOAuth';

/** Where the fact of a one-time replacement is recorded (never a credential). */
export const AGENCY_OAUTH_MIGRATION_KEY = 'agencyOAuthMigration';

/** The bound on the one field, identical to the one the per-profile form enforced. */
export const CLIENT_LIMITS = Object.freeze({ fieldChars: 512 });

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** A client id, as this client accepts one: non-empty, no whitespace, bounded. */
export function normalizeClientId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return refusal('client_id_required', 'A Google client id is required.', { field: 'clientId' });
  if (text.length > CLIENT_LIMITS.fieldChars || /\s/.test(text)) {
    return refusal('client_id_invalid', 'That client id does not look right.', { field: 'clientId' });
  }
  return { ok: true, value: text };
}

/** A client secret, as this client accepts one. The value is never echoed back in a refusal. */
export function normalizeClientSecret(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return refusal('client_secret_required', 'A Google client secret is required.', { field: 'clientSecret' });
  if (text.length > CLIENT_LIMITS.fieldChars || /\s/.test(text)) {
    return refusal('client_secret_invalid', 'That client secret does not look right.', { field: 'clientSecret' });
  }
  return { ok: true, value: text };
}

/**
 * A stable, non-reversible fingerprint of one client id.
 *
 * It is a hash of a PUBLIC identifier, so it is not a credential — it exists so a stored token can say
 * "this was issued by client X" without storing the client id twice, and so a mismatch can be reported.
 */
export function fingerprintOf(clientId) {
  const text = typeof clientId === 'string' ? clientId.trim() : '';
  if (!text) return null;
  return createHash('sha256').update(`ify-google-client:${text}`, 'utf8').digest('hex').slice(0, 32);
}

/** A stored record as it is on disk, whatever shape wrote it. Internal. */
function rawRecord() {
  const value = settings.read(AGENCY_OAUTH_KEY, null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return isNonEmptyString(value.clientId) ? value : null;
}

/** Whether a stored record is the Desktop configuration this module owns. */
function isDesktopRecord(value) {
  return Boolean(value) && value.type === GOOGLE_OAUTH_TYPE;
}

/**
 * Reads and unseals one stored secret. Returns the value, or null when it cannot be read.
 *
 * It is CALLED only by `credentials()`, which the OAuth client uses; nothing serialises the result.
 */
function openSecretOf(row, file) {
  if (!row || !isNonEmptyString(row.secretCipher)) return null;
  try {
    const opened = openSecret(row.secretCipher, readKey({ file, create: false }) ?? Buffer.alloc(0));
    return isNonEmptyString(opened?.secret) ? opened.secret : null;
  } catch {
    return null;
  }
}

/**
 * The stored DESKTOP record, or null.
 *
 * A legacy Web record answers `null` here even if it is still on disk: it is not this configuration,
 * and treating it as one would reinterpret a Web client as a Desktop client.
 */
export function storedRecord() {
  const value = rawRecord();
  return isDesktopRecord(value) ? value : null;
}

/** The recorded fact of a one-time replacement, or null. Never a credential. */
function storedMigration() {
  const value = settings.read(AGENCY_OAUTH_MIGRATION_KEY, null);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * The configuration as a PAGE may see it. Never the secret.
 *
 * `configured` is true when a Desktop client id is stored. `secretStored` is separate because the two
 * are separate facts: the client is configured either way, but Google's token endpoint needs the secret,
 * so a missing one is reported as a task (`problem: 'client_secret_missing'`) instead of being hidden.
 */
export function agencyOAuth({ file = gmailKeyFile } = {}) {
  const migration = storedMigration();
  const contract = {
    provider: GOOGLE_OAUTH_PROVIDER,
    type: GOOGLE_OAUTH_TYPE,
    scope: GMAIL_SCOPE,
    pkce: PKCE_METHOD,
    access_type: ACCESS_TYPE
  };
  const replaced = migration !== null;

  const row = storedRecord();
  if (!row) {
    return {
      ...contract,
      configured: false,
      clientId: null,
      secretStored: false,
      updatedAt: null,
      fingerprint: null,
      // A replaced Web configuration is not an error: it is a task. There is exactly one thing to do.
      problem: replaced ? 'desktop_client_required' : null,
      replacedWebConfiguration: replaced,
      migration
    };
  }

  const secretStored = isNonEmptyString(row.secretCipher);
  const secretReadable = secretStored ? openSecretOf(row, file) !== null : false;

  return {
    ...contract,
    configured: true,
    clientId: row.clientId,
    secretStored,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
    fingerprint: fingerprintOf(row.clientId),
    // `secret_unreadable` is a key-file problem; `client_secret_missing` is a Google requirement. Both
    // are stated, because a connection attempt would fail for either and the remedy differs.
    problem: secretStored ? (secretReadable ? null : 'secret_unreadable') : 'client_secret_missing',
    replacedWebConfiguration: replaced,
    migration
  };
}

/**
 * The client credentials, for the OAuth client and nothing else.
 *
 * Returns `null` when no Desktop client is configured. The secret is included only when it can be
 * opened: without it the token exchange is attempted anyway and Google answers with the reason, which
 * the refusal reports in words (rather than this function inventing a failure).
 */
export function credentials({ file = gmailKeyFile } = {}) {
  const row = storedRecord();
  if (!row) return null;
  return { clientId: row.clientId, clientSecret: openSecretOf(row, file) };
}

/**
 * Writes the Desktop client id and, when supplied, its secret.
 *
 * The secret is OPTIONAL: a blank value preserves the stored one (the page never receives it back), and
 * a first save without one is accepted — the flow then fails at Google with a message that names the
 * missing field, and the panel reports `client_secret_missing` before any attempt is made.
 */
export function saveAgencyOAuth(
  { clientId, clientSecret } = {},
  { now = () => new Date(), file = gmailKeyFile } = {}
) {
  const cleanId = normalizeClientId(clientId);
  if (cleanId.ok !== true) return cleanId;

  const existing = storedRecord();
  const supplied = typeof clientSecret === 'string' ? clientSecret.trim() : '';

  if (supplied) {
    const cleanSecret = normalizeClientSecret(supplied);
    if (cleanSecret.ok !== true) return cleanSecret;
  }

  // `client_id` means the stored tokens belong to a DIFFERENT client and must be reconnected; a new
  // secret for the SAME client leaves every refresh token valid, because Google only sees it at the
  // token endpoint.
  const changed = !existing ? 'new' : existing.clientId !== cleanId.value ? 'client_id' : 'none';
  if (changed === 'none' && !supplied) return { ok: true, agency: agencyOAuth({ file }), changed, secretChanged: false };

  // A DIFFERENT client has a different secret: carrying the old one over would guarantee `invalid_client`.
  // So the secret is kept ONLY when the id is unchanged; otherwise it must be supplied again.
  const secretCipher = supplied
    ? seal({ secret: supplied }, readKey({ file }))
    : changed === 'client_id'
      ? null
      : existing?.secretCipher ?? null;

  const at = now().toISOString();
  settings.write(AGENCY_OAUTH_KEY, {
    type: GOOGLE_OAUTH_TYPE,
    clientId: cleanId.value,
    secretCipher,
    fingerprint: fingerprintOf(cleanId.value),
    updatedAt: at,
    secretUpdatedAt: supplied ? at : typeof existing?.secretUpdatedAt === 'string' ? existing.secretUpdatedAt : null
  });
  // A configured Desktop client answers the question a replacement raised: the notice is done.
  settings.remove(AGENCY_OAUTH_MIGRATION_KEY);

  return { ok: true, agency: agencyOAuth({ file }), changed, secretChanged: supplied !== '' };
}

/**
 * Forgets the Desktop client id. Profile authorizations are NOT touched.
 *
 * They become unusable (no client can refresh them any more) but they stay on disk, so re-entering the
 * same client id restores every connection without a new consent screen. Deleting a profile's
 * authorization is that profile's own Disconnect action, never a side effect of this one.
 */
export function clearAgencyOAuth() {
  settings.remove(AGENCY_OAUTH_KEY);
  // The operator acted: the "a Web configuration was replaced" notice has served its purpose.
  settings.remove(AGENCY_OAUTH_MIGRATION_KEY);
  return { ok: true, agency: agencyOAuth() };
}

/**
 * THE ONE-TIME CONFIGURATION MIGRATION, at startup. It moves NOTHING between formats.
 *
 * Three cases, and each one is decided without a guess:
 *
 *   1. a DESKTOP record is stored -> nothing to do (`reason: 'current'`);
 *   2. a record written by the Web implementation (it carries `secretCipher`) -> it is REMOVED, and a
 *      marker records that it was. A Web client id is not a Desktop client id, so reusing it would be
 *      a silent reinterpretation: the operator is asked for a Desktop client id instead;
 *   3. the LEGACY per-profile `profile_oauth` rows -> they are Web credentials too, so they are not
 *      adopted either. They stay where they are, inert, and a marker says why.
 *
 * Profile authorizations and refresh tokens are never deleted here. They may stop working when the
 * client id changes, and that is reported at refresh time as an actionable reconnection error.
 */
export function migrateLegacyConfiguration({ now = () => new Date() } = {}) {
  const at = now().toISOString();
  // Read the STORED OBJECT, not `storedRecord()`: a record this module would not use must still be
  // recognised and replaced, or a half-written legacy row would sit there for ever.
  const stored = settings.read(AGENCY_OAUTH_KEY, null);
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : null;

  if (raw) {
    if (isDesktopRecord(raw) && isNonEmptyString(raw.clientId)) return { migrated: false, reason: 'current' };
    // A WEB record. Replace it: remove it, and never read it back as a Desktop credential.
    settings.remove(AGENCY_OAUTH_KEY);
    settings.write(AGENCY_OAUTH_MIGRATION_KEY, {
      from: 'web',
      at,
      hadClientId: isNonEmptyString(raw.clientId),
      hadSecret: isNonEmptyString(raw.secretCipher)
    });
    return { migrated: true, from: 'web', replaced: true, authorizationsPreserved: true };
  }

  if (storedMigration()) return { migrated: false, reason: 'already_migrated' };

  let rows = 0;
  try {
    rows = Number(db.get().prepare('SELECT COUNT(*) AS count FROM profile_oauth').get()?.count ?? 0);
  } catch {
    rows = 0;
  }
  if (Number.isFinite(rows) && rows > 0) {
    settings.write(AGENCY_OAUTH_MIGRATION_KEY, { from: 'profile_oauth', at, profiles: rows });
    return { migrated: true, from: 'profile_oauth', replaced: false, authorizationsPreserved: true, profiles: rows };
  }

  return { migrated: false, reason: 'none' };
}
