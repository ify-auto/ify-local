/**
 * WHICH declared-variable values a payload reads.
 *
 * Two different "profiles" exist on this machine, and confusing them is what once made every payload
 * read answer "no client data has been stored yet":
 *
 *   - the CONTRACT profile — the identity the main server returns for this installation. A run reports
 *     it, `automation_sessions.profile_id` holds it, and it authorizes nothing locally;
 *   - the LOCAL profile — a row of `profiles` (PROFILE-XXX-XXX-XXX), created here, which OWNS this
 *     machine's declared-variable values (`profile_data`), its Gmail configuration and its OAuth client.
 *
 * A session names both. THIS module answers the only question the data layer asks: given a session, or
 * the page a request came from, which data controller holds the values?
 *
 *   1. the session's `localProfileId`, when it names a profile that still exists;
 *   2. the installation ROOT (`client_data`) when the session names no local profile — the behaviour
 *      every session had before profiles existed, kept so nothing breaks;
 *   3. a REFUSAL when the session names a profile that no longer exists. Substituting the root, or
 *      another profile, would hand a payload somebody else's credentials and report success.
 *
 * Nothing here reads or writes a value: it picks a controller, and that controller's own manifest
 * validation, per-session override rule and refusal codes apply unchanged.
 */

/** Why a scope could not be resolved. Both are structural, never a value problem. */
export const SCOPE_ERRORS = Object.freeze({
  profile_missing: 'profile_missing',
  session_unknown: 'session_unknown'
});

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * Builds the resolver.
 *
 * @param {object} options
 * @param {object} options.root - the installation-wide data controller (`client_data`).
 * @param {(profileId: string) => object} options.dataForProfile - the per-profile controller factory.
 * @param {(profileId: string) => boolean} [options.profileExists] - whether a LOCAL profile exists.
 * @param {(sessionId: string) => (object|null)} [options.sessionById] - the local session record, live
 *   or stored, with `id` and `localProfileId`.
 * @param {(tabId: number) => (object|null)} [options.sessionByTab] - the session that owns a page key.
 */
export function createDataScope({
  root = null,
  dataForProfile = null,
  profileExists = () => false,
  sessionById = () => null,
  sessionByTab = () => null
} = {}) {
  if (!root || typeof root.get !== 'function') throw new Error('the data scope needs the root controller');
  if (typeof dataForProfile !== 'function') throw new Error('the data scope needs the per-profile controllers');

  /** The controller for one local profile id — or the structured reason there is none. */
  function forLocalProfile(localProfileId) {
    if (localProfileId === null || localProfileId === undefined || localProfileId === '') {
      // No local profile: the installation root, exactly as before profiles existed.
      return { ok: true, controller: root, source: 'root', localProfileId: null };
    }
    if (profileExists(localProfileId) !== true) {
      return refusal(
        SCOPE_ERRORS.profile_missing,
        'the local profile this session runs as no longer exists: attach a profile, then run again',
        { localProfileId }
      );
    }
    return { ok: true, controller: dataForProfile(localProfileId), source: 'profile', localProfileId };
  }

  /** The controller for ONE local session. An unknown session is refused, never answered from the root. */
  function forSession(sessionId) {
    const id = typeof sessionId === 'string' && sessionId ? sessionId : null;
    if (!id) return forLocalProfile(null);

    const session = sessionById(id);
    if (!session) {
      return refusal(SCOPE_ERRORS.session_unknown, 'that session is not known to this client', { sessionId: id });
    }
    return { ...forLocalProfile(session.localProfileId ?? null), sessionId: id };
  }

  /** The controller for the page a request came from. A page in no session gets the installation root. */
  function forFrame({ tabId = null } = {}) {
    if (!Number.isInteger(tabId)) return forLocalProfile(null);

    const session = sessionByTab(tabId);
    if (!session) return forLocalProfile(null);
    return { ...forLocalProfile(session.localProfileId ?? null), sessionId: session.id ?? null };
  }

  return { forLocalProfile, forSession, forFrame };
}
