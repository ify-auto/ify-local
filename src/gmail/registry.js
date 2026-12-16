/**
 * ONE CONTROLLER PER PROFILE — the registry that keeps mailboxes apart.
 *
 * Each profile gets its own controller (own store, own pending attempts, own temporary callback
 * listener). That is what makes the isolation structural rather than a policy:
 *
 *   - a callback arrives on the port of the ONE attempt that opened it, so it can only ever reach the
 *     profile that started that attempt;
 *   - the state is issued by that profile's controller, checked there in constant time, and destroyed
 *     on the match — the client is never trusted to name a profile;
 *   - two profiles may be mid-authorization at the same time without sharing a URL, a port, a state
 *     or a token row.
 *
 * This module therefore holds no callback routing at all: it creates controllers, answers status, and
 * closes them on shutdown.
 */

import { createGmailController } from './controller.js';
import { createGmailStore, profilesWithAuthorization } from './store.js';

/** A registry refusal in the shape the rest of the backend uses. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * Builds the registry.
 *
 * @param {object} options
 * @param {object} options.oauth - the shared OAuth client (agency client id, read at call time).
 * @param {(profileId: string) => boolean} options.profileExists - whether the profile is real.
 * @param {() => (string|null)} [options.clientFingerprint] - fingerprint of the agency client id.
 * @param {object} [options.log]
 * @param {() => Date} [options.now]
 */
export function createGmailRegistry({
  oauth,
  profileExists,
  clientFingerprint = () => null,
  apiFactory = undefined,
  loopbackFactory = undefined,
  timeoutMs = undefined,
  storeFactory = (profileId) => createGmailStore({ profileId }),
  log = { info() {}, warn() {}, problem() {} },
  now = () => new Date()
} = {}) {
  if (!oauth) throw new Error('the Gmail registry needs the OAuth client');
  if (typeof profileExists !== 'function') throw new Error('the Gmail registry needs to know which profiles exist');

  /** profileId -> controller. One per profile for the life of the process; state is per profile. */
  const controllers = new Map();

  /** The controller for one profile, or a structured refusal when that profile is not this client's. */
  function forProfile(profileId) {
    const id = typeof profileId === 'string' ? profileId.trim() : '';
    if (!id) return refusal('profile_required', 'Choose a profile first.');
    if (profileExists(id) !== true) return refusal('profile_not_found', 'That profile does not exist.');

    if (!controllers.has(id)) {
      controllers.set(
        id,
        createGmailController({
          oauth,
          store: storeFactory(id),
          ...(apiFactory ? { apiFactory } : {}),
          ...(loopbackFactory ? { loopbackFactory } : {}),
          ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          clientFingerprint,
          now,
          log
        })
      );
    }
    return { ok: true, controller: controllers.get(id) };
  }

  /** The controller, or null. For read paths that must not throw on an unknown profile. */
  function controllerFor(profileId) {
    const found = forProfile(profileId);
    return found.ok === true ? found.controller : null;
  }

  /** Status for one profile, refused for a profile that is not this client's. */
  function status(profileId) {
    const found = forProfile(profileId);
    if (found.ok !== true) return found;
    return { ok: true, status: found.controller.status() };
  }

  /**
   * How many profiles currently have a pending attempt (diagnostics only; never a token).
   */
  function pendingProfiles() {
    return [...controllers.entries()]
      .filter(([, controller]) => controller.pendingCount() > 0)
      .map(([profileId]) => profileId);
  }

  /**
   * THE PROFILES THAT REALLY HOLD A MAILBOX — one row in `profile_gmail` each.
   *
   * `/api/status` used to answer this question with the number of LOCAL PROFILES, so a freshly created profile made the
   * instance read as "3 mailboxes" while only 2 were connected — and a payload's AUTH, which needs the consent mail,
   * then failed with `no Gmail account is connected` on a client that looked ready. The two numbers are different
   * facts and this is the one a surface means.
   */
  function connectedProfiles() {
    return profilesWithAuthorization().map((row) => row.profileId);
  }

  /**
   * Cancels every waiting attempt and frees every callback port.
   *
   * Called on shutdown: a listener must not outlive the process that can complete its attempt.
   */
  async function close() {
    const results = await Promise.all([...controllers.values()].map((controller) => controller.close()));
    return { ok: true, cancelled: results.reduce((total, entry) => total + (entry?.cancelled ?? 0), 0) };
  }

  return { forProfile, controllerFor, status, pendingProfiles, connectedProfiles, close };
}
