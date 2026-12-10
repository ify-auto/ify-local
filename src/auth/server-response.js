/**
 * Server-response parsing and classification — what a response IS, never what it MEANS for
 * the account (that is `./auth-state.js` alone).
 *
 * Pure: no fetch, no storage, no DOM. It takes a transport outcome
 * (`{ ok, status, text }` or `{ ok: false }`) and returns exactly one classification:
 *
 *   accepted    2xx whose body matches the surface's success contract
 *   rejected    a structured error body whose code AND status both match the surface's
 *               rejection contract
 *   unreachable the response was never obtained (network failure, timeout)
 *   malformed   a response was received but its body is unreadable or no longer matches the
 *               known shape for this surface
 *   unknown     a readable response whose code/status pair is not part of the known contract
 *
 * `malformed` and `unknown` are deliberately distinct from `rejected`: only a
 * contract-matched rejection may ever become `invalid_key` or `account_error`.
 *
 * THE VERIFIED CONTRACT (the same evidence the extension's copy cites)
 * --------------------------------------------------------------------
 *   register  POST /api/client/register  (server/src/controllers/client.js,
 *             services/auth.js `register`):
 *     201/200  { ok: true, registered: boolean, profile: "<non-empty id>" }
 *     400 invalid_client
 *     403 unknown_key | key_unusable | owner_disabled | profile_revoked | profile_limit
 *   whoami    GET /api/client            (controllers/client.js `whoami`):
 *     200 { ok: true, profile: { id, fingerprint, status },
 *           access: { key, expires, status }, owner: { id, status } }
 *     401 missing_credentials | unknown_key | profile_missing | profile_mismatch |
 *         client_mismatch
 *     403 access_unusable | profile_revoked | owner_disabled
 *   Errors are always `{ ok: false, error, message }` (server/src/app.js).
 *
 * SECURITY: `whoami` echoes the access key in `access.key`. classify() never copies it —
 * status and expiry only — so a snapshot can never carry a secret.
 */

/** Success and rejection contracts per surface, keyed by surface name. */
export const SURFACE_CONTRACTS = Object.freeze({
  register: Object.freeze({
    successKeys: ['ok', 'registered', 'profile'],
    rejections: Object.freeze({
      invalid_client: 400,
      unknown_key: 403,
      key_unusable: 403,
      owner_disabled: 403,
      profile_revoked: 403,
      profile_limit: 403
    })
  }),
  whoami: Object.freeze({
    successKeys: ['ok', 'profile', 'access', 'owner'],
    rejections: Object.freeze({
      missing_credentials: 401,
      unknown_key: 401,
      profile_missing: 401,
      profile_mismatch: 401,
      client_mismatch: 401,
      access_unusable: 403,
      profile_revoked: 403,
      owner_disabled: 403
    })
  })
});

const fail = (kind, message, extra = {}) => ({ ok: false, kind, message, ...extra });

/** True for a plain object (never null, never an array). */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** True when the object carries exactly `keys` (no missing, no extra). */
function hasExactKeys(object, keys) {
  const own = Object.keys(object ?? {});
  if (own.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(object, key));
}

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** Validates the register success body; returns its data or null. */
function registerData(body) {
  if (!isPlainObject(body) || !hasExactKeys(body, SURFACE_CONTRACTS.register.successKeys)) return null;
  if (body.ok !== true) return null;
  if (typeof body.registered !== 'boolean') return null;
  if (!isNonEmptyString(body.profile)) return null;
  return { registered: body.registered, profileId: body.profile };
}

/** Validates the whoami success body; returns its data or null. THE KEY IS DROPPED. */
function whoamiData(body) {
  const contract = SURFACE_CONTRACTS.whoami;
  if (!isPlainObject(body) || !hasExactKeys(body, contract.successKeys)) return null;
  if (body.ok !== true) return null;

  const { profile, access, owner } = body;
  if (!isPlainObject(profile) || !hasExactKeys(profile, ['id', 'fingerprint', 'status'])) return null;
  if (!isPlainObject(access) || !hasExactKeys(access, ['key', 'expires', 'status'])) return null;
  if (!isPlainObject(owner) || !hasExactKeys(owner, ['id', 'status'])) return null;
  if (!isNonEmptyString(profile.id) || !isNonEmptyString(profile.fingerprint)) return null;
  if (!isNonEmptyString(profile.status) || !isNonEmptyString(access.status) || !isNonEmptyString(owner.id)) {
    return null;
  }

  // `access.key` is the echoed access key: it is intentionally NOT copied.
  return {
    profileId: profile.id,
    profileStatus: profile.status,
    keyStatus: access.status,
    keyExpires: access.expires,
    ownerStatus: owner.status
  };
}

const SUCCESS_VALIDATORS = Object.freeze({ register: registerData, whoami: whoamiData });

/**
 * Classifies one transport outcome for one surface.
 *
 * @param {object} transport - `{ ok: true, status, text }` from the request boundary, or
 *   `{ ok: false }` when no response was obtained.
 * @param {'register'|'whoami'} surface - which contract to classify against.
 */
export function classify(transport, surface) {
  const contract = SURFACE_CONTRACTS[surface];
  if (!contract) return fail('unknown', `unknown surface "${surface}"`);

  if (!transport || transport.ok !== true) {
    return fail('unreachable', transport?.message || 'the server could not be reached');
  }

  const status = Number(transport.status);
  let body = null;
  try {
    body = JSON.parse(String(transport.text ?? ''));
  } catch {
    return fail('malformed', 'the server response could not be read');
  }
  if (!isPlainObject(body)) return fail('malformed', 'the server response could not be read');

  if (Number.isInteger(status) && status >= 200 && status < 300) {
    const data = SUCCESS_VALIDATORS[surface](body);
    if (!data) return fail('malformed', 'the server response does not match the known contract');
    return { kind: 'accepted', data };
  }

  // A refusal must carry a structured error body whose code AND status match this surface's
  // contract; anything else is an unknown response.
  const code = isNonEmptyString(body.error) ? body.error : null;
  const message = isNonEmptyString(body.message) ? body.message : '';
  if (!code) return fail('malformed', 'the server response could not be read');
  if (contract.rejections[code] !== status) {
    return fail('unknown', message || 'the server gave an unrecognized answer', { code, status });
  }
  return { kind: 'rejected', code, status, message };
}
