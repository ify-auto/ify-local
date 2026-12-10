/**
 * The ONE frame-authorization rule every page-originated request is decided by.
 *
 * The client-data read and the payload event report both accept a request that began in a page's
 * MAIN world and travelled PAGE -> CONTENT -> the runtime. Both must answer the SAME question
 * first: "may THIS context act at all?" Keeping that rule in one place is what keeps the two
 * paths from drifting into two rules.
 *
 * THE RULE, in order
 *   1. the request names a tab and a frame — a request with no sender is refused;
 *   2. a session OWNS that tab and frame — see the LIFECYCLE below for which run may serve;
 *   3. the account signed in NOW is the session's own profile — one profile's session never
 *      serves another profile's request;
 *   4. the claimed execution id is the session's own (required, and strictly compared, whenever
 *      the run that owns the frame may have FINISHED).
 *
 * THE ADDRESS IS NOT AN IDENTITY. The document's url is NOT compared with the url the session
 * started on: a page that navigated inside the same tab (a redirect, a sign-in step, a second page
 * of the same site) is still the SAME running browser profile, and its requests are that session's
 * own. The boundary is the FRAME and the PROFILE — both authoritative, both already checked above —
 * not the address a document happens to be showing.
 *
 * (Which MANIFEST PAGE a request's url belongs to is a different question, asked by its own owner:
 * `payload/pages.js#matchPage` for a payload run, and the bridge's page match. This rule never
 * re-implements it.)
 *
 * THE LIFECYCLE
 *   `running`  only a run that is IN FLIGHT right now (the default of the rule).
 *   `any`      the run that OWNS the frame — the running one, otherwise the most recent recorded
 *              run. This is what both local callers ask for, for the reason the extension
 *              established: the facade belongs to the DOCUMENT, which outlives the run that
 *              installed it, and an event describes something that ALREADY HAPPENED. With `any`
 *              the request must NAME its run and name THIS session's own execution id, so a
 *              stale, forged or unrelated frame cannot attach itself to a finished session.
 *
 * Every input is either AUTHORITATIVE (the sender's tab/frame, the session record, the account
 * snapshot) or CLAIMED and cross-checked (the execution id). Nothing claimed is trusted on its
 * own. It never throws and it reads no storage.
 */

/** The one code this rule refuses with. */
export const AUTHORIZATION_ERRORS = Object.freeze({ unauthorized: 'unauthorized' });

/** Which run may serve a request. */
export const SESSION_LIFECYCLE = Object.freeze({ running: 'running', any: 'any' });

/**
 * Builds the authorizer.
 *
 * @param {object} options
 * @param {object|null} [options.sessions] - the session coordinator (`activeFor`/`ownerFor`).
 * @param {object|null} [options.auth] - the account state (`status()`).
 * @param {() => Date} [options.now] - clock, for the `at` stamp.
 * @param {(step: string, detail: any) => void} [options.log] - the caller's log sink.
 * @param {(step: string, detail: any) => void} [options.note] - the caller's problem sink.
 * @param {string} [options.lifecycle] - which run may serve the request.
 */
export function createAuthorizer({
  sessions = null,
  auth = null,
  now = () => new Date(),
  log = () => {},
  note = null,
  lifecycle = SESSION_LIFECYCLE.running
} = {}) {
  const iso = () => now().toISOString();
  const record =
    typeof note === 'function' ? note : (step, detail) => log('problem', { step, detail: detail ?? null });

  /**
   * Whether the frame's OWNER may be a run that has already finished, and therefore which
   * coordinator lookup this instance needs. An unknown value is treated as the DEFAULT, so a
   * caller cannot widen the rule by passing a typo.
   */
  const anyLifecycle = lifecycle === SESSION_LIFECYCLE.any;
  const lookup = anyLifecycle ? 'ownerFor' : 'activeFor';

  /** A structured refusal. Never carries storage internals or a claimed value. */
  function refusal(error, message, extra = {}) {
    return { ok: false, error, message, ...extra };
  }

  /**
   * The authorization verdict for one request context: `{ ok: true, session }` when the request
   * may proceed, or a structured refusal naming exactly which check failed.
   */
  async function authorize(context = {}) {
    const tabId = Number.isInteger(context.tabId) ? context.tabId : null;
    const frameId = Number.isInteger(context.frameId) ? context.frameId : 0;

    if (tabId === null) {
      return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the request has no tab context', {
        reason: 'no_sender',
        at: iso()
      });
    }
    if (!sessions || typeof sessions[lookup] !== 'function') {
      // The coordinator cannot answer the question this lifecycle asks — which is different from
      // answering "no", so nothing is authorized.
      return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the session coordinator is not available', {
        reason: 'no_sessions',
        at: iso()
      });
    }

    const session = anyLifecycle
      ? await sessions.ownerFor({ tabId, frameId })
      : sessions.activeFor({ tabId, frameId });
    if (!session) {
      return refusal(
        AUTHORIZATION_ERRORS.unauthorized,
        anyLifecycle ? 'no session owns this frame' : 'no session is running in this frame',
        { reason: 'no_session', at: iso() }
      );
    }

    // The account is the AUTHORITATIVE profile. A session whose profile is not the one signed in
    // now cannot act: that is what keeps one profile's session out of another profile's request.
    if (auth && typeof auth.status === 'function') {
      let snapshot = null;
      try {
        snapshot = await auth.status();
      } catch (error) {
        record('auth', error?.message ?? error);
        return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the account state could not be read', {
          reason: 'auth_unavailable',
          at: iso()
        });
      }
      if (snapshot?.state !== 'signed_in') {
        return refusal(AUTHORIZATION_ERRORS.unauthorized, 'no account is signed in', {
          reason: 'not_signed_in',
          at: iso()
        });
      }
      if (session.profileId && snapshot.profileId && session.profileId !== snapshot.profileId) {
        return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the session belongs to another profile', {
          reason: 'profile_mismatch',
          at: iso()
        });
      }
    }

    const claimedExecution = typeof context.executionId === 'string' ? context.executionId : null;
    if (anyLifecycle) {
      // THE RUN MUST BE NAMED, and it must be THIS session's own. With `any` the frame's owner
      // may be a run that has already finished, so the request has to say which run it belongs
      // to: a claim that names nothing cannot be tied to this frame at all, and a claim that
      // names another run is a different execution asking through this frame.
      if (!claimedExecution) {
        return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the request does not name the run it belongs to', {
          reason: 'execution_required',
          at: iso()
        });
      }
      if (session.executionId !== claimedExecution) {
        return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the request does not belong to this execution', {
          reason: 'execution_mismatch',
          at: iso()
        });
      }
    } else if (claimedExecution && session.executionId && claimedExecution !== session.executionId) {
      return refusal(AUTHORIZATION_ERRORS.unauthorized, 'the request does not belong to this execution', {
        reason: 'execution_mismatch',
        at: iso()
      });
    }

    // THE DOCUMENT'S ADDRESS IS NOT AN IDENTITY. A frame that belongs to this session IS this session's
    // browser profile, whatever page it is showing now: a redirect, a sign-in step or a second page of
    // the same site must not turn its own requests into somebody else's. The claim is still carried on
    // the context for the callers that use it (page matching, diagnostics); it is simply not a rule.

    return { ok: true, session };
  }

  return { authorize };
}
