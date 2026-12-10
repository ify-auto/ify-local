/**
 * THE LOCAL AUTHORIZATION VERDICT — one pure interpretation of the account snapshot.
 *
 * The account snapshot is the existing source of truth (`auth/controller.js` → the account record
 * and the sealed key). This module does not authenticate anything; it answers whether that
 * snapshot currently permits local payload use and extension connections:
 *
 *   valid          signed in, confirmed by the main server, key/profile/owner active, not expired
 *   unconfirmed    signed in, but the main server has not confirmed the connection right now
 *   lost           signed out, invalid, key missing/refused/expired, or a status is not active
 *
 * `unconfirmed` is deliberately distinct from `lost`: a transient network failure may make
 * authorization unconfirmable, but it is not a refusal and must not purge payloads.
 */

export const AUTHORIZATION_STATES = Object.freeze({
  valid: 'valid',
  unconfirmed: 'unconfirmed',
  lost: 'lost'
});

const result = (state, reason = null) => ({ ok: state === AUTHORIZATION_STATES.valid, state, reason });

/**
 * @param {object|null} snapshot - the result of `auth.authorization()`
 * @param {{now?: Date}} [options]
 * @returns {{ok: boolean, state: string, reason: string|null}}
 */
export function classifyAuthorization(snapshot, { now = new Date() } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return result(AUTHORIZATION_STATES.lost, 'auth_unavailable');
  if (snapshot.hasKey === false) return result(AUTHORIZATION_STATES.lost, 'missing_key');
  if (snapshot.state !== 'signed_in') return result(AUTHORIZATION_STATES.lost, 'not_signed_in');

  for (const [field, reason] of [
    ['keyStatus', 'key_unusable'],
    ['profileStatus', 'profile_unusable'],
    ['ownerStatus', 'owner_unusable']
  ]) {
    const value = snapshot[field];
    if (typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'active') {
      return result(AUTHORIZATION_STATES.lost, reason);
    }
  }

  if (typeof snapshot.keyExpires === 'string' && snapshot.keyExpires.trim()) {
    const expires = Date.parse(snapshot.keyExpires);
    if (!Number.isFinite(expires)) return result(AUTHORIZATION_STATES.lost, 'key_expiry_invalid');
    if (expires <= now.getTime()) return result(AUTHORIZATION_STATES.lost, 'key_expired');
  }

  if (snapshot.connection !== 'connected') {
    return result(AUTHORIZATION_STATES.unconfirmed, 'authorization_unconfirmed');
  }

  return result(AUTHORIZATION_STATES.valid);
}
