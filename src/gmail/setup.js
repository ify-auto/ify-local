/**
 * THE ONE-TIME GOOGLE OAUTH SETUP — orchestrated on the server, RESUMABLE, and honest about what it can
 * actually do.
 *
 * WHAT IT DOES. A non-technical operator clicks ONE button; the server runs four ordered stages and
 * reports each one. The panel only renders state; it never talks to Google.
 *
 *   project   create a Google Cloud project, keep its id and number
 *   branding  configure the OAuth application (name, support + developer email, External audience, Testing)
 *   client    create the Desktop OAuth client, keep its id + secret
 *   verify    read back the project, the branding, the client and the stored credentials
 *
 * RESUMABLE. Each completed stage is persisted, so a failure mid-way never repeats a stage that already
 * succeeded (which would create DUPLICATE Google resources). Re-running continues from the first stage
 * that is not done.
 *
 * THE SECRET NEVER TOUCHES THIS FILE'S STORAGE. Stage `client` produces a client id and secret; the
 * secret is handed STRAIGHT to the existing agency credential store (`saveAgencyOAuth`, sealed at rest)
 * and is never written into this module's record, returned to a page, or logged. The record keeps only
 * the client id, the project facts and the stage cursor.
 *
 * THE BOUNDARY IS INJECTED. `transport.runSetupStage(stage, context)` performs the privileged console
 * work. Its default (`./console.js` → `createUnavailableTransport`) refuses, because this process has no
 * signed-in Google console session; the honest default is a refusal, never a fabricated success.
 */

import { CONSOLE_UNAVAILABLE, SETUP_STAGES } from './console.js';

/** The stage ids, in order. Derived from the ONE definition in `./console.js`. */
export const SETUP_ORDER = Object.freeze(SETUP_STAGES.map((stage) => stage.id));

/** The state a persisted record may report. */
export const SETUP_STATES = Object.freeze({
  notConfigured: 'not_configured',
  pending: 'pending',
  projectCreated: 'project_created',
  gmailApiEnabled: 'gmail_api_enabled',
  brandingConfigured: 'branding_configured',
  clientCreated: 'client_created',
  credentialsSaved: 'credentials_saved',
  completed: 'completed',
  failed: 'failed'
});

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

function memoryStorage() {
  const map = new Map();
  return {
    get: (key, fallback = null) => (map.has(key) ? map.get(key) : fallback),
    set: (key, value) => {
      map.set(key, value);
      return value;
    }
  };
}

/** The state name a completed stage reports. */
const STATE_AFTER = Object.freeze({
  project: SETUP_STATES.projectCreated,
  gmail: SETUP_STATES.gmailApiEnabled,
  branding: SETUP_STATES.brandingConfigured,
  client: SETUP_STATES.credentialsSaved,
  verify: SETUP_STATES.completed
});

/**
 * Builds the setup orchestrator.
 *
 * @param {object} options
 * @param {object} options.transport - the Google console boundary (`./console.js`).
 * @param {(credentials: { clientId: string, clientSecret?: string }) => object} [options.saveCredentials]
 *   - the EXISTING agency credential write (`saveAgencyOAuth`). The secret goes here and nowhere else.
 * @param {() => boolean} [options.isConfigured] - whether a Desktop client is already stored.
 * @param {{ get: Function, set: Function }} [options.storage]
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createOauthSetupService({
  transport,
  saveCredentials = null,
  isConfigured = () => false,
  storage = memoryStorage(),
  now = () => new Date(),
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!transport) throw new Error('the setup service needs a console transport');

  const KEY = 'oauthSetup';

  /** One configuration runs at a time; a second click waits for the first, it does not double it. */
  let queue = Promise.resolve();
  const serialise = (work) => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  /** The persisted record, or the not_configured default. */
  function record() {
    const stored = storage.get(KEY, null);
    if (!stored || typeof stored !== 'object') {
      return { done: [], facts: {}, state: SETUP_STATES.notConfigured, error: null, updatedAt: null };
    }
    return {
      done: Array.isArray(stored.done) ? stored.done : [],
      facts: stored.facts && typeof stored.facts === 'object' ? stored.facts : {},
      state: typeof stored.state === 'string' ? stored.state : SETUP_STATES.notConfigured,
      error: stored.error ?? null,
      updatedAt: stored.updatedAt ?? null
    };
  }

  const persist = (next) => storage.set(KEY, { ...next, updatedAt: now().toISOString() });

  /** The stages with their status, for the progress display the panel renders. */
  function stagesOf(done) {
    const complete = new Set(done);
    // The first stage that is not done is the ACTIVE one (running); the rest are pending.
    const activeIndex = SETUP_ORDER.findIndex((id) => !complete.has(id));
    return SETUP_STAGES.map((stage, index) => ({
      id: stage.id,
      label: stage.label,
      status: complete.has(stage.id) ? 'done' : index === activeIndex ? 'active' : 'pending'
    }));
  }

  /** The status document. Never a credential; the client id is public and may be stated. */
  function status() {
    const stored = record();
    const configured = isConfigured() === true;
    return {
      configured,
      // A stored Desktop client is the truth the panel shows; the stage record is the WORK's progress.
      state: configured && stored.done.length === SETUP_ORDER.length ? SETUP_STATES.completed : stored.state,
      stages: stagesOf(stored.done),
      // The project facts are not secret (an id and a number); the client id is public; the SECRET is not here.
      project: { id: stored.facts.projectId ?? null, number: stored.facts.projectNumber ?? null },
      clientId: stored.facts.clientId ?? null,
      credentialsSaved: stored.done.includes('client'),
      error: stored.error ?? null,
      reason: transport.available === true ? null : transport.reason ?? null,
      available: transport.available === true,
      updatedAt: stored.updatedAt
    };
  }

  /** Clears the progress record (the stored credentials are cleared separately, by the Agency action). */
  function reset() {
    storage.set(KEY, { done: [], facts: {}, state: SETUP_STATES.notConfigured, error: null, updatedAt: null });
    return { ok: true, ...status() };
  }

  /**
   * Runs (or RESUMES) the four stages, persisting after each one.
   *
   * The order is fixed and a stage that already succeeded is SKIPPED — which is what makes a retry safe:
   * it can never create a second project or a second client. The first stage that fails stops the run and
   * is reported; calling again continues from it.
   */
  function configure() {
    return serialise(async () => {
      if (transport.available !== true) {
        return refusal(CONSOLE_UNAVAILABLE, transport.reason ?? 'Google Cloud Console is not connected.', { state: 'not_configured' });
      }

      let stored = record();
      persist({ ...stored, state: SETUP_STATES.pending, error: null });

      for (const stage of SETUP_ORDER) {
        if (stored.done.includes(stage)) continue;

        let outcome;
        try {
          outcome = await transport.runSetupStage(stage, { facts: { ...stored.facts } });
        } catch (error) {
          outcome = refusal('setup_stage_failed', error?.message ?? 'A configuration step could not be completed.');
        }

        if (outcome.ok !== true) {
          const failed = refusal(outcome.error ?? 'setup_stage_failed', outcome.message ?? 'A configuration step could not be completed.', {
            stage,
            state: SETUP_STATES.failed,
            stages: stagesOf(stored.done)
          });
          persist({ ...stored, state: SETUP_STATES.failed, error: { stage, message: failed.message } });
          log.warn('gmail', { step: 'oauth-setup-failed', stage, code: failed.error });
          return failed;
        }

        // 1) the credential goes to the EXISTING sealed store and nowhere else;
        if (stage === 'client' && typeof saveCredentials === 'function') {
          const saved = saveCredentials({ clientId: outcome.clientId, clientSecret: outcome.clientSecret });
          if (saved?.ok !== true) {
            const failed = refusal(saved?.error ?? 'credentials_save_failed', saved?.message ?? 'The Google credentials could not be saved.');
            persist({ ...stored, state: SETUP_STATES.failed, error: { stage, message: failed.message } });
            return failed;
          }
        }

        // 2) only NON-SECRET facts are kept in the progress record.
        const facts = { ...stored.facts };
        if (stage === 'project') {
          facts.projectId = outcome.projectId ?? null;
          facts.projectNumber = outcome.projectNumber ?? null;
        }
        if (stage === 'branding') facts.applicationName = outcome.applicationName ?? 'IFY';
        if (stage === 'client') facts.clientId = outcome.clientId ?? null;

        stored = { ...stored, done: [...stored.done, stage], facts, state: STATE_AFTER[stage], error: null };
        persist(stored);
        log.info('gmail', { step: 'oauth-setup-stage', stage, state: stored.state });
      }

      return { ok: true, state: SETUP_STATES.completed, ...status() };
    });
  }

  return { status, configure, reset };
}

