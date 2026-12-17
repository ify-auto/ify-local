/**
 * ONE local session — a workflow the operator creates, starts and stops.
 *
 * WHAT IT IS
 *   The session owns the WORKFLOW BINDING (which local profile, which proxy) and its BROWSER, which is
 *   one persistent Playwright-controlled Google Chrome with its OWN profile directory. Opening means the
 *   browser is up and the manifest's target is loaded; closing means the browser has exited and its data
 *   is on disk for the next start.
 *
 * THREE STATES, and they describe that browser and nothing else:
 *
 *   IDLE   the session exists and its browser is closed. A start opens it.
 *   OPEN   the browser is up and the payload ran in the page. Set ONLY after the browser confirmed it,
 *          never when a request was merely sent.
 *   STOP   the operator stopped it. The browser is closed and the record is kept.
 *
 * WHAT IT NEVER DOES
 *   - It never decides which proxy comes next: rotation belongs to the proxy component. A proxy the
 *     component changed arrives here as a selection, and this session APPLIES it — live when its browser is
 *     up (the browser is launched at a relay whose upstream moves), or at the next start when it is not.
 *   - It never deletes itself or its browser data: stopping keeps both, and only an explicit delete
 *     removes the session and its profile directory.
 *   - It never reports OPEN because a start was attempted. A failed start stays IDLE with the error
 *     recorded beside the state.
 */

import { randomUUID } from 'node:crypto';

import * as store from './store.js';
import { cooldownFor, isSiteRefusal } from '../browser/signals.js';
import { credentialLine } from '../proxy/index.js';
import { OBSERVED } from './observer.js';
import { isCompleteSuccess, mergeProgress } from './progress.js';
import { appointmentView, mergeAppointment } from './appointment.js';

/** Structured refusals. Lowercase, like every other controller in this client. */
export const SESSION_ERRORS = Object.freeze({
  unknown_session: 'unknown_session',
  session_busy: 'session_busy',
  /** A start that was cancelled by a stop: the session is STOP, and nothing it did is kept. */
  session_stopped: 'session_stopped',
  no_target: 'no_target',
  proxy_not_found: 'proxy_not_found',
  proxy_unavailable: 'proxy_unavailable',
  proxy_reserved: 'proxy_reserved',
  browser_unavailable: 'browser_unavailable',
  /** The site refused this browser and its cooldown has not passed: see `browser/signals.js`. */
  site_cooldown: 'site_cooldown',
  /** `reveal()` was asked for a session with no browser open: there is nothing on screen to show. */
  session_not_open: 'session_not_open',
  /** A second `reveal()` while the first is replacing the browser process. */
  reveal_in_progress: 'reveal_in_progress',
  /** The window could not be produced (the launch failed); the browser is left closed and the refusal is reported. */
  reveal_failed: 'reveal_failed'
});

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * HOW MANY ALTERNATIVE PROXIES A START MAY TRY BEFORE IT GIVES UP.
 *
 * A proxy is an egress, and an egress that cannot carry a connection is a fact about the proxy — not about
 * the session, the account or the site. Trying the SAME failed proxy again would buy nothing, so each retry
 * takes a DIFFERENT eligible proxy and the total is bounded: a client whose whole pool is unusable must
 * fail in a few seconds with the original error, not spin through a thousand addresses.
 */
export const PROXY_START_RETRIES = 3;

/**
 * WHAT A PROXY CONNECTION FAILURE LOOKS LIKE.
 *
 * Chrome reports a proxy that cannot be reached — or one that will not tunnel — with one of these network
 * errors, and nothing else in this client produces them. They are matched against the failure MESSAGE
 * because that is where the browser writes them; the check is only ever consulted when the session really
 * had a proxy applied, so a direct connection's own network error can never be mistaken for one.
 */
export const PROXY_FAILURE_PATTERN =
  /ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_PROXY_AUTH_UNSUPPORTED|ERR_MANDATORY_PROXY_CONFIGURATION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_PROXY_CERTIFICATE_INVALID|ERR_PROXY_AUTH_REQUESTED/i;

/** The codes that mean the proxy itself could not be used, before any connection was attempted. */
const PROXY_UNAVAILABLE_CODES = Object.freeze(['proxy_unavailable', 'proxy_not_found', 'proxy_reserved']);

/**
 * WHETHER A FAILURE IS THE PROXY'S OR THE SITE'S — the ONE classification the retry depends on.
 *
 * Three conditions, and all of them matter:
 *
 *   1. the session really had a proxy at the moment it failed (`hasProxy`) — a direct connection's network
 *      error is the site's or the machine's, and rotating an egress that is not in use is meaningless;
 *   2. the failure is NOT one the site chose (`site_blocked`, `site_region_refused`, `site_rate_limited`,
 *      `site_unavailable`): those are decisions about this browser or account, and retrying them through
 *      another address would be using proxies to get round the target's own rules;
 *   3. the code names the proxy itself (`proxy_unavailable`), or the message is one of Chrome's own
 *      proxy-connection network errors.
 *
 * Anything else — a missing Chrome, a navigation timeout to the site, a payload that is not ready — is not
 * retried, so a retry can only ever be caused by an egress that could not carry a connection.
 *
 * @param {{ code?: string|null, message?: string|null, hasProxy?: boolean }} [input]
 */
export function isProxyFailure({ code = null, message = null, hasProxy = false } = {}) {
  if (hasProxy !== true) return false;
  // EVERY `site_*` CODE IS THE SITE SPEAKING — a refusal (blocked / region / rate limit) or an outage. None of
  // them is the egress's fault, and retrying one through another address would be using proxies to get round
  // the target's own rules, so the prefix alone is enough to exclude them all.
  if (typeof code === 'string' && code.startsWith('site_')) return false;
  if (isSiteRefusal(code)) return false;
  if (PROXY_UNAVAILABLE_CODES.includes(code)) return true;
  return typeof message === 'string' && PROXY_FAILURE_PATTERN.test(message);
}

/** A per-start id, so two starts of one session can be told apart in the log. */
const newAttempt = (generate = randomUUID) =>
  `TRY-${String(generate()).replace(/-/g, '').slice(0, 6).toUpperCase()}`;

export class AutomationSession {
  #runtime;
  #controls;
  #proxy;
  #data;
  #log;
  #now;
  #observer;
  #defaultTarget;

  #tabId;
  #mode;
  #label;
  #payloadId;

  #state = store.SESSION_STATES.idle;
  #proxyId = null;
  #appliedProxyId = null;
  /**
   * THE EGRESSES THIS SESSION HAS ALREADY SPENT — every proxy id it has run through since it was created.
   *
   * A rotation exists because the portal refused THIS session's egress, so coming back out through one it
   * has already been refused on would be a rotation that changes nothing. The rotation ask therefore walks
   * these out of the pool (`proxy.nextFor(owner, current, { exclude })`), and when the pool runs out the
   * session is stopped instead of being sent round again. `selectProxy()` is the one place this grows, so a
   * proxy the operator picks by hand counts as spent too — it was used, and it can fail the same way.
   */
  #consumedProxyIds = [];
  #profileId = null;
  #localProfileId = null;
  /** THE PARENT CONTAINER this session was created under, or null for a standalone session. */
  #groupId = null;
  /** How many alternative proxies a start may try after a proxy connection failure. */
  #proxyRetries = PROXY_START_RETRIES;
  /**
   * Told when THIS session's whole workflow finished successfully.
   *
   * It is a NOTICE, never a decision: the session reports the fact it recorded and the registry (which owns the
   * groups) decides what that means for the siblings. The call is guarded so one run reports exactly once, and
   * it is never made for a partial, stopped or failed run.
   */
  #onCompleted = null;
  /**
   * Told after EVERY progress report, so the parent's aggregate can be recomputed.
   *
   * It is a NOTICE, never a decision: the session says what the payload reported and the registry decides what
   * that means for the group's own progress. Guarded, so a listener that throws can never break the update.
   */
  #onProgress = null;
  /**
   * Told when THIS session's appointment record changed to a SUCCESS.
   *
   * It is a NOTICE, never a decision: the session says which account's appointment it now holds, through which
   * egress, and the registry (which owns the main session) decides that the parent must remember this member as the
   * one that completed the application step. A failed attempt never reaches it, and a listener that throws can never
   * change the report the payload is waiting for.
   */
  #onAppointment = null;
  /** True once THIS run has reported a complete success (the next start clears it). */
  #completionReported = false;

  #url = null;
  #error = null;
  /**
   * THE PROGRESS STATE the payload reported for this session, or null.
   *
   * PERSISTED WITH THE SESSION. Progress is the record of what the automation did, so it lives as long as
   * the card does: a page repaint, a session start/stop and a local-server restart all restore it from the
   * same `automation_sessions` row. It is cleared only by an explicit `clearProgress()`.
   */
  #progress = null;
  /**
   * THE APPOINTMENT PROXY RECORD — the egress that actually created THIS account's appointment.
   *
   * A DIFFERENT FACT from `#proxyId` (the egress assigned right now) and from `#progress` (what each step did):
   * it is written only by a booking report the payload confirmed, it survives rotations, failures and the end of
   * the run, and it is PERSISTED with the session so a card after a repaint or a restart still answers. The merge
   * rules are `session/appointment.js`'s; this class only owns where it lives and when a surface is told.
   */
  #appointment = null;
  /**
   * THE SITE'S COOLDOWN: the instant before which this session must not navigate again, or null.
   *
   * A portal that answers "unusual activity detected" is counting requests, and the one thing that turns a
   * soft block into a permanent one is a client that keeps trying. The cooldown is set from the refusal's
   * own code (`browser/signals.js`), PERSISTED with the session so a restart does not erase it, and enforced
   * by `start()` — with the time named in the answer, never as a silent wait.
   */
  #blockedUntil = null;
  #startedAt = null;
  #createdAt;
  #updatedAt;
  #stoppedAt = null;

  #starting = false;
  #stopping = false;
  #restarting = false;
  /**
   * THE STOP THAT ARRIVED WHILE A START WAS IN FLIGHT, or null.
   *
   * A start can take a long time — a Chrome launch, a navigation, a payload that runs at `document_start` —
   * and the operator must be able to cancel it. So a forced stop does not queue behind the start: it records
   * itself here, closes the browser that start opened (if it got that far) and settles the lifecycle at STOP,
   * and the start returns as CANCELLED at its next checkpoint without touching the state again.
   */
  #cancelRequested = null;
  /** A `reveal()` in flight: a second Open click must not start a second browser process swap. */
  #revealing = false;

  /**
   * THE PAYLOAD'S OWN BUTTONS — `id -> { id, label, disappear }`, in the order the payload asked for them.
   *
   * NOT PERSISTED, and that is the point: a dynamic action is a fact about the CURRENT DOCUMENT (the run
   * that asked for it), not about the profile. It disappears with the document, with the browser, or with
   * the session, and the payload registers it again when its script runs again.
   *
   * `#actionsRun` is the run that registered the set. A registration from a DIFFERENT run means the
   * document was replaced, so the old document's buttons are gone before the new ones are written.
   */
  #actions = new Map();
  #actionsRun = null;
  /** The action ids being triggered right now: a second click on the same id is refused, others are not. */
  #triggering = new Set();

  /**
   * @param {object} options
   * @param {string} options.id - the local session id (`SESSION-*`).
   * @param {number} options.tabId - the page key this session's runtime drives.
   * @param {string} options.mode - `headful` or `headless` (what the operator asked Chrome for).
   * @param {object} options.browser - the session's runtime (the Playwright-backed one).
   * @param {object} options.controls - the session's run coordinator.
   * @param {object} options.proxy - the proxy component (`connection`, `claim`, `release`, `describe`).
   * @param {object} [options.observer] - publishes session changes (see `./observer.js`).
   * @param {() => string|null} [options.defaultTarget] - the manifest's first declared target.
   */
  constructor({
    id,
    tabId,
    mode,
    label = '',
    browser,
    controls,
    proxy,
    data = null,
    profileId = null,
    localProfileId = null,
    /** THE PARENT CONTAINER (`GROUP-*`) this session belongs to, or null for a standalone session. */
    groupId = null,
    /** How many ALTERNATIVE proxies a start may try after a genuine proxy connection failure. */
    proxyRetries = PROXY_START_RETRIES,
    /** Called ONCE per run when the whole workflow finished successfully (`{sessionId, localProfileId}`). */
    onCompleted = null,
    /**
     * Called after EVERY progress report (`{sessionId, groupId, progress}`), so the registry can refresh the
     * main session's own aggregate. The session never touches its group: it says what happened, and the
     * manager decides what that means for the parent's progress.
     */
    onProgress = null,
    /** Called when this session's appointment record becomes a SUCCESS (`{sessionId, groupId, ...}`). */
    onAppointment = null,
    payloadId = null,
    createdAt = null,
    startedAt = null,
    /**
     * THE SAVED PROGRESS of this session, from its row. Restored verbatim so a card rendered after a
     * repaint/restart shows exactly the state the payload last reported.
     */
    progress = null,
    /** THE SAVED APPOINTMENT-PROXY record of this session, from its row (or null). */
    appointment = null,

    /** THE SAVED COOLDOWN of this session, from its row (an ISO instant, or null). */
    blockedUntil = null,
    defaultTarget = () => null,
    observer = null,
    now = () => new Date(),
    log = { info() {}, warn() {}, problem() {} }
  }) {
    if (typeof id !== 'string' || !id) throw new Error('a session needs an id');
    if (!Number.isInteger(tabId)) throw new Error('a session needs an integer tab id');
    if (!store.SESSION_MODES.includes(mode)) throw new Error('a session needs a supported mode');
    if (!browser || typeof browser.close !== 'function') throw new Error('a session needs a runtime');
    if (!controls || typeof controls.start !== 'function') throw new Error('a session needs a run coordinator');
    if (!proxy || typeof proxy.connection !== 'function') throw new Error('a session needs the proxy component');

    this.id = id;
    this.#tabId = tabId;
    this.#mode = mode;
    this.#label = typeof label === 'string' ? label : '';
    this.#runtime = browser;
    this.#controls = controls;
    this.#proxy = proxy;
    this.#data = data;
    this.#payloadId = payloadId;
    this.#profileId = typeof profileId === 'string' && profileId ? profileId : null;
    this.#localProfileId = typeof localProfileId === 'string' && localProfileId ? localProfileId : null;
    this.#groupId = typeof groupId === 'string' && groupId ? groupId : null;
    this.#proxyRetries = Number.isFinite(proxyRetries) ? Math.max(0, Math.trunc(proxyRetries)) : PROXY_START_RETRIES;
    this.#onCompleted = typeof onCompleted === 'function' ? onCompleted : null;
    this.#onProgress = typeof onProgress === 'function' ? onProgress : null;
    this.#onAppointment = typeof onAppointment === 'function' ? onAppointment : null;
    this.#defaultTarget = defaultTarget;
    this.#observer = observer;
    this.#now = now;
    this.#log = log;
    this.#createdAt = typeof createdAt === 'string' && createdAt ? createdAt : this.#iso();
    this.#startedAt = typeof startedAt === 'string' && startedAt ? startedAt : null;
    this.#progress = progress !== null && typeof progress === 'object' && !Array.isArray(progress) ? progress : null;
    this.#appointment =
      appointment !== null && typeof appointment === 'object' && !Array.isArray(appointment) ? appointment : null;

    this.#blockedUntil = typeof blockedUntil === 'string' && blockedUntil ? blockedUntil : null;
    this.#updatedAt = this.#iso();
    this.#persist();
  }

  // ---- identity ------------------------------------------------------------

  get tabId() {
    return this.#tabId;
  }

  get mode() {
    return this.#mode;
  }

  get label() {
    return this.#label;
  }

  get state() {
    return this.#state;
  }

  get proxyId() {
    return this.#proxyId;
  }

  /** Every proxy this session has run through, oldest first. Ids only — never a credential. */
  get consumedProxyIds() {
    return [...this.#consumedProxyIds];
  }

  get localProfileId() {
    return this.#localProfileId;
  }

  /** The PARENT CONTAINER this session was created under, or null (it stands on its own). */
  get groupId() {
    return this.#groupId;
  }

  get profileId() {
    return this.#profileId;
  }

  /**
   * THE BROWSER THIS SESSION OWNS, as a non-secret snapshot (`driver`, `channel`, `headless`, `profile`).
   * A session always has one — it is created with the session — so there is no "unbound" state to show.
   */
  get browserInfo() {
    try {
      const status = typeof this.#runtime.status === 'function' ? this.#runtime.status() : null;
      return status?.browser ?? null;
    } catch {
      return null;
    }
  }

  get url() {
    return this.#url;
  }

  get error() {
    return this.#error;
  }

  /** The instant before which this session must not navigate again (a site refusal), or null. */
  get blockedUntil() {
    return this.#blockedUntil;
  }

  get createdAt() {
    return this.#createdAt;
  }

  get updatedAt() {
    return this.#updatedAt;
  }

  get browser() {
    return this.#runtime;
  }

  get controls() {
    return this.#controls;
  }

  /** Whether the stream is open. The ONE definition of "running" this class exposes. */
  get isOpen() {
    return this.#state === store.SESSION_STATES.open;
  }

  /** A transition in flight: the toggle is disabled while this is true. */
  get isBusy() {
    return this.#starting || this.#stopping || this.#restarting;
  }

  /**
   * WHICH transition is in flight, or null.
   *
   * Reported BESIDE the state, never as a state: IDLE/OPEN/STOP are what the backend persists, and a
   * transition is an operational fact about the request that is running now. A surface can therefore
   * show "Starting…" on an IDLE session without the database ever claiming the session is in a fourth
   * lifecycle state.
   */
  get transition() {
    if (this.#stopping) return 'stopping';
    // A START THAT WAS CANCELLED IS NOT "STARTING" ANY MORE: the stop already settled the lifecycle, so a
    // card must not keep showing a launch that is on its way out.
    if (this.#starting && this.#cancelRequested === null) return 'starting';
    if (this.#restarting) return 'restarting';
    return null;
  }

  /**
   * Whether a NEW transition may start.
   *
   * `#restarting` is deliberately NOT part of this: a restart is made of a stop and a start, and the
   * start it performs would otherwise refuse itself as "busy". A second operator click is refused by
   * the `#starting`/`#stopping` flags, which are set synchronously before the first `await`.
   *
   * `#revealing` IS part of it: while the browser process is being replaced to show a window there is no browser a
   * start or a stop could own, so both refuse by name instead of racing the swap.
   */
  #transitioning() {
    return this.#starting || this.#stopping || this.#revealing;
  }

  /** The identity a caller may authorize against. It carries no credential of any kind. */
  identity() {
    return Object.freeze({
      localSessionId: this.id,
      tabId: this.#tabId,
      frameId: 0,
      mode: this.#mode,
      proxyId: this.#proxyId,
      payloadId: this.#payloadId
    });
  }

  // ---- proxy selection -----------------------------------------------------

  /**
   * Chooses the proxy this session runs through, and RESERVES it for this session's profile.
   *
   * One proxy in use belongs to one profile: the reservation lives in the proxy component, which is
   * also what every profile's picker reads. A proxy another profile is using right now is refused here
   * (`proxy_reserved`) instead of being shared silently.
   *
   * While the stream is OPEN the new egress needs a new stream: the answer says `appliesTo: 'restart'`
   * and the component asks this session to restart. Nothing is changed under a running payload.
   */
  selectProxy(proxyId) {
    if (proxyId === null || proxyId === undefined) {
      this.#releaseProxy();
      this.#proxyId = null;
      this.#touch();
      return { ok: true, sessionId: this.id, proxyId: null, appliesTo: this.isOpen ? 'restart' : 'current' };
    }

    const record = this.#proxy.connection(proxyId);
    if (!record) return refusal(SESSION_ERRORS.proxy_not_found, 'that proxy is not configured');

    const claimed = this.#proxy.claim(proxyId, this.#ownerKey(), { sessionId: this.id });
    if (claimed.ok !== true) return claimed;

    if (this.#proxyId && this.#proxyId !== record.id) this.#releaseProxy();
    this.#proxyId = record.id;
    // ONE EGRESS ONCE: a proxy this session has run through is not a rotation target again, so it is
    // recorded the moment it is selected — by the operator, by a create, or by a rotation.
    if (!this.#consumedProxyIds.includes(record.id)) this.#consumedProxyIds.push(record.id);
    this.#touch();
    return {
      ok: true,
      sessionId: this.id,
      proxyId: this.#proxyId,
      appliesTo: this.isOpen && this.#appliedProxyId !== this.#proxyId ? 'restart' : 'current',
      consumed: this.consumedProxyIds
    };
  }

  /**
   * RESTORES THE RECORDED SELECTION WHEN A SESSION IS REBUILT FROM ITS ROW — and reserves nothing.
   *
   * `selectProxy` reserves, and it REFUSES a proxy that no longer resolves. A session rebuilt after a restart
   * must still be the session the operator configured, even when the row it named has been deleted: keeping the
   * id is what makes the next start REFUSE by name (`proxy_unresolved`) instead of quietly dialling direct — and
   * it is what lets the operator point the session at another proxy and start it.
   *
   * Nothing is reserved here because there is nothing to reserve (the record is gone), and nothing is consumed
   * beyond the id itself: the row's own usage history is restored by the caller.
   */
  restoreProxy(proxyId) {
    const wanted = typeof proxyId === 'string' && proxyId.trim() ? proxyId.trim() : null;
    if (!wanted) return refusal(SESSION_ERRORS.proxy_not_found, 'that proxy is not configured');
    this.#proxyId = wanted;
    if (!this.#consumedProxyIds.includes(wanted)) this.#consumedProxyIds.push(wanted);
    this.#touch();
    return { ok: true, sessionId: this.id, proxyId: this.#proxyId, restored: true };
  }

  /**
   * THE PROXY ROW, for the operator's clipboard: `host:port:user:pass`.
   *
   * THIS IS THE ONLY PLACE A PROXY PASSWORD LEAVES THE CLIENT, and it leaves for exactly one destination:
   * a copy button on this session's own card, on a local server behind the owner's sign-in. Nothing
   * snapshots it, nothing logs it, and `status()` keeps saying nothing about it. The APPLIED proxy is the
   * one reported when there is one, because that is the egress the browser is really going out through —
   * a selection the running browser has not picked up yet is not what the operator is looking at.
   */
  proxyRow() {
    const id = this.#appliedProxyId ?? this.#proxyId;
    if (!id) return { ok: true, sessionId: this.id, proxyId: null, applied: null, line: null };
    const record = typeof this.#proxy.connection === 'function' ? this.#proxy.connection(id) : null;
    if (!record) return refusal(SESSION_ERRORS.proxy_not_found, 'that proxy is no longer configured');
    // THE COMPONENT OWNS THE RECORD, so it owns the row too; the fallback keeps a stubbed component (a test,
    // an older wiring) answering the same shape instead of throwing.
    const line = typeof this.#proxy.line === 'function' ? this.#proxy.line(id) : credentialLine(record);
    return {
      ok: true,
      sessionId: this.id,
      proxyId: id,
      applied: this.#appliedProxyId === id,
      scheme: record.scheme ?? null,
      line: line ?? null
    };
  }

  /** The profile that owns this session's proxy reservation. The installation root is its own owner. */
  #ownerKey() {
    return this.#localProfileId ?? 'root';
  }

  /** Gives this session's reservation back, so another profile may use that proxy. */
  #releaseProxy() {
    if (!this.#proxyId) return { ok: true, released: null };
    return this.#proxy.release(this.#proxyId, this.#ownerKey());
  }

  /**
   * MOVES THIS SESSION TO ANOTHER EGRESS, AFTER ITS OWN ONE FAILED TO CONNECT.
   *
   * The order is the whole point, and every step is a refusal rather than a guess:
   *
   *   1. the failure must really be the proxy's (`isProxyFailure`) — a site decision is never retried;
   *   2. a bounded number of attempts: when they are spent the ORIGINAL failure is reported unchanged, so
   *      the operator sees the reason the browser actually gave;
   *   3. the failed reservation is RELEASED (only this session's — `release` refuses another owner's), so
   *      the proxy becomes available to whoever can use it, and this session can never be sent back to it:
   *      it stays in `consumedProxyIds`, which the next choice excludes;
   *   4. the next proxy is the PROXY COMPONENT's choice (`nextFor`), never invented here, and it can never
   *      be one another live session holds;
   *   5. `selectProxy` reserves it atomically — a proxy taken in the meantime is a refusal, not a share.
   *
   * When nothing else is available the answer is a structured `no_available_proxy` naming the last real
   * failure, which is what a surface shows instead of an unexplained start.
   */
  #retryWithAnotherProxy({ failure, retriesLeft }) {
    const classified = isProxyFailure({
      code: failure?.error ?? failure?.code ?? null,
      message: failure?.message ?? null,
      hasProxy: Boolean(this.#proxyId)
    });
    if (classified !== true) return { ok: false, retry: false, ...failure };
    if (retriesLeft <= 0) return { ok: false, retry: false, exhausted: true, ...failure };

    const failed = this.#proxyId;
    this.#releaseProxy();
    this.#proxyId = null;

    const next =
      typeof this.#proxy.nextFor === 'function'
        ? this.#proxy.nextFor(this.#ownerKey(), failed, {
            // THE FAILED EGRESS IS EXCLUDED TOO, even if it was never recorded as consumed (a proxy selected
            // outside `selectProxy` cannot exist today, but the rule must not depend on that).
            exclude: [...this.#consumedProxyIds, ...(failed ? [failed] : [])],
            sessionId: this.id
          })
        : null;

    if (!next) {
      this.#log.warn('session', { step: 'proxy-retry-exhausted', sessionId: this.id, proxyId: failed });
      return {
        ok: false,
        error: 'no_available_proxy',
        message: `no alternative proxy is available for this session; the last attempt failed with: ${
          failure?.message ?? failure?.error ?? 'an unknown error'
        }`,
        failedProxyId: failed ?? null,
        exhausted: true
      };
    }

    const selected = this.selectProxy(next.id);
    if (selected.ok !== true) return { ok: false, ...selected };

    this.#log.warn('session', { step: 'proxy-retry', sessionId: this.id, from: failed, to: next.id });
    return { ok: true, proxyId: next.id, previous: failed ?? null };
  }

  // ---- the stream ----------------------------------------------------------

  /**
   * Opens the stream.
   *
   * ORDER, and it matters: the proxy is applied first (a session must not run through the wrong
   * egress), then the page is opened through Playwright, and only then is the state OPEN. A failure
   * anywhere leaves the session IDLE with the reason recorded — including a refusal by the SITE, which
   * additionally holds the session for a cooldown so the next click cannot hammer it.
   */
  async start({ url = null } = {}) {
    /**
     * AN OPEN SESSION WITH NO BROWSER IS STARTABLE AGAIN.
     *
     * `isOpen` is the lifecycle state the server persists; the browser behind it is a separate fact. A browser that
     * died (a crash, a reconcile at boot, or a handoff whose relaunch was refused) leaves the state OPEN with no
     * context, and answering "already open" would leave the operator with a session that cannot be started and has
     * nothing on screen. The state is still respected whenever a browser really is open.
     */
    if (this.isOpen && this.#runtime?.isOpen !== false) {
      return { ok: true, alreadyOpen: true, sessionId: this.id, state: this.#state };
    }
    if (this.#transitioning()) return refusal(SESSION_ERRORS.session_busy, 'a start or stop is already in progress');

    // THE SITE'S COOLDOWN IS ENFORCED HERE, before anything is launched: the one behaviour a portal that
    // answers "unusual activity detected" punishes hardest is a client that immediately tries again.
    const hold = this.#cooldown();
    if (hold !== null) return hold;

    // STARTING DOES NOT ERASE WHAT THE PAYLOAD ALREADY REPORTED. A finished run is reopened for a new
    // start (so later reports can be accepted), but its steps stay on the card.
    this.#reopenProgress();
    // A NEW RUN MAY WIN THE GROUP AGAIN: the "already reported" guard belongs to the run, not to the session.
    this.#completionReported = false;
    // THE OLD DOCUMENT'S BUTTONS DO NOT SURVIVE ITS BROWSER: the new document registers its own, and a
    // card must never offer a button whose handler died with the previous page.
    this.clearActions({ reason: 'starting' });

    const target = typeof url === 'string' && url.trim() ? url.trim() : this.#defaultTarget();
    if (!target) {
      /**
       * THE MANIFEST DECIDES THE TARGET, so a missing one is reported as the manifest's problem, with the field
       * that has to be added — never as a mystery, and never by falling back to a local default.
       *
       * AND IT IS RECORDED AND ANNOUNCED, like every other reason a start can fail: a start that answers "no
       * target" while leaving the session looking untouched is indistinguishable from a start that never happened —
       * the card stays IDLE with no reason, its parent keeps counting it as idle, and the operator sees a button
       * that does nothing. `noteError` puts the reason on the card (and in the group's per-child result) without
       * pretending the lifecycle moved.
       */
      const code = SESSION_ERRORS.no_target;
      const message =
        'the active payload manifest declares no page `target` to open, and this session has no url of its own';
      this.noteError({ code, message });
      return { ok: false, error: code, message, sessionId: this.id };
    }

    const attempt = newAttempt();
    /** WHAT THE SESSION WAS BEFORE THIS START, so a failure restores it instead of inventing one. */
    const previousState = this.#state;
    this.#starting = true;
    this.#error = null;
    // Announced as an UPDATE (not a state): the card shows that a start is in flight, while the
    // persisted lifecycle state stays exactly what it was until the stream really opens.
    this.#touch();
    try {
      /**
       * ONE START, WITH A BOUNDED PROXY RETRY.
       *
       * The loop exists for exactly one situation: the session's EGRESS cannot carry a connection. That is
       * a fact about the proxy, not about the site — the portal has not been reached at all — so the one
       * useful response is to release that proxy and try another one, up to `#proxyRetries` times.
       *
       * It deliberately does NOT retry anything the SITE said. A blocked browser, a region refusal, a rate
       * limit, an access denial or a CAPTCHA is a decision about this browser/account, and rotating the
       * egress to get round it would be using proxies to bypass the target's own rules. Those failures end
       * the start exactly as they always did (`#noteRefusal` still records any cooldown).
       */
      let retriesLeft = this.#proxyRetries;
      let retried = 0;
      /** The FIRST failure of this start, kept so a bounded retry can still report the original reason. */
      const original = { error: null, message: null };
      const remember = (failure) => {
        if (original.error === null) {
          original.error = failure.error ?? null;
          original.message = failure.message ?? null;
        }
      };

      for (;;) {
        // A STOP THAT ARRIVED WHILE THIS START WAS IN FLIGHT WINS. It has already been recorded, its browser
        // (if it got that far) has been closed, and the lifecycle is STOP — so this start reports itself as
        // cancelled instead of launching anything, and it never puts a state back.
        if (this.#cancelRequested !== null) return await this.#cancelledStart({ attempt, retried });

        const applied = await this.applyProxy();
        if (this.#cancelRequested !== null) return await this.#cancelledStart({ attempt, retried });
        if (applied.ok !== true) {
          const failure = { error: applied.error, message: applied.message };
          remember(failure);
          /**
           * A SELECTION THAT CANNOT BE RESOLVED IS NOT AN EGRESS FAILURE.
           *
           * The retry below exists for a proxy that could not CARRY a connection; it releases that proxy and
           * picks another one. Here there is nothing to release and nothing to blame — the session's own
           * `proxyId` no longer resolves — so rotating would silently move the session to a different address,
           * which is a decision the operator did not make. The launch is refused by name instead, and the
           * session stays exactly as it was so the fault can be fixed and started again.
           */
          if (applied.reason === 'proxy_unresolved') {
            this.#log.problem('session', {
              step: 'start-refused-egress',
              sessionId: this.id,
              proxyId: applied.proxyId ?? this.#proxyId,
              reason: applied.reason
            });
            return {
              ...this.#fail({ error: applied.error, message: applied.message }, { state: previousState }),
              attempt,
              retried,
              proxyId: this.#proxyId,
              reason: applied.reason
            };
          }
          const next = await this.#retryWithAnotherProxy({ failure, retriesLeft });
          if (next.ok !== true) {
            const reported = next.error === 'no_available_proxy' ? next : original;
            return {
              ...this.#fail(reported, { state: previousState }),
              attempt,
              retried,
              ...(next.error === 'no_available_proxy' ? { original } : {})
            };
          }
          retriesLeft -= 1;
          retried += 1;
          continue;
        }

        const outcome = await this.#controls.start({ url: target });
        // THE DOCUMENT MAY HAVE BEEN CLOSED UNDER THIS START, so a result that arrived after the cancel is
        // not a result this session keeps.
        if (this.#cancelRequested !== null) return await this.#cancelledStart({ attempt, retried });
        if (outcome.ok === true) {
          // A run that got through means the site is answering this browser again: the hold is over.
          this.#blockedUntil = null;
          this.#url = outcome.url ?? target;
          this.#startedAt = this.#iso();
          this.#stoppedAt = null;
          this.#setState(store.SESSION_STATES.open);
          this.#log.info('session', { step: 'open', sessionId: this.id, attempt, url: this.#url, retried });
          return { ...outcome, sessionId: this.id, attempt, state: this.#state, proxyId: this.#appliedProxyId, retried };
        }

        // A REFUSAL BY THE SITE ITSELF is recorded as a cooldown, so the next click cannot hammer it.
        this.#noteRefusal(outcome.error ?? outcome.reason);
        const failure = { error: outcome.error ?? outcome.reason, message: outcome.message };
        remember(failure);

        const next = await this.#retryWithAnotherProxy({ failure, retriesLeft });
        if (next.ok !== true) {
          const reported = next.error === 'no_available_proxy' ? next : original;
          return {
            ...outcome,
            ...this.#fail(reported, { state: previousState }),
            attempt,
            retried,
            ...(next.error === 'no_available_proxy' ? { original } : {})
          };
        }
        retriesLeft -= 1;
        retried += 1;
      }
    } finally {
      this.#starting = false;
      // A cancellation belongs to the start it cancelled: the NEXT start is a fresh decision.
      this.#cancelRequested = null;
      // The transition is over: announced once more so EVERY surface drops its "Starting…" indicator,
      // including when the attempt failed and the state was restored to what it already was.
      this.#touch();
    }
  }

  /**
   * THE END OF A START THAT A STOP CANCELLED.
   *
   * It answers `session_stopped` — not a failure of the session — and it restores NOTHING: the lifecycle is
   * already STOP because the operator asked for it, and a `#fail(...)` here would put IDLE back on a session
   * the operator has closed. The browser is closed once more, because a context that came up while the stop
   * was running is that session's browser and a STOP session must not leave one behind.
   */
  async #cancelledStart({ attempt = null, retried = 0 } = {}) {
    try {
      await this.#runtime.close();
    } catch {
      // Already gone — that is the outcome this wants.
    }
    this.#log.info('session', {
      step: 'start-cancelled',
      sessionId: this.id,
      attempt,
      reason: this.#cancelRequested?.reason ?? null
    });
    return {
      ok: false,
      cancelled: true,
      error: SESSION_ERRORS.session_stopped,
      message: 'the session was stopped while it was starting',
      sessionId: this.id,
      attempt,
      retried,
      state: this.#state
    };
  }

  /**
   * Closes the stream. Idempotent, and it deletes nothing.
   *
   * A STOP ALWAYS WINS, INCLUDING OVER A START. `force: true` is what the panel sends, and it means the
   * operator does not have to wait for a launch to finish:
   *
   *   - a start IN FLIGHT is CANCELLED (it returns `session_stopped` at its next checkpoint and never
   *     touches the lifecycle again), so the state it would have set is not set;
   *   - the BROWSER IS CLOSED even if that start already brought it up — a session that is STOP must not
   *     leave a Chrome process running behind a state that says it is closed;
   *   - the lifecycle ends at STOP, which is the state the answer reports.
   *
   * The proxy is removed from Chrome (UNSET — live, through the session's relay), the run coordinator is
   * stopped, and the state becomes STOP. The record, its variables and its profile stay.
   */
  async stop({ reason = 'stopped', force = false } = {}) {
    const cancelling = force === true && this.#starting === true;
    if (cancelling) {
      // THE CANCEL IS RECORDED FIRST, before the first `await`, so a start that settles in the meantime
      // already knows it lost.
      this.#cancelRequested = { reason, at: this.#iso() };
    } else if (this.#transitioning()) {
      return refusal(SESSION_ERRORS.session_busy, 'a stop is already in progress');
    }
    // Nothing to do only when the session really is STOP and no start is being cancelled underneath it.
    if (this.#state === store.SESSION_STATES.stop && !cancelling) {
      return { ok: true, alreadyStopped: true, sessionId: this.id, state: this.#state };
    }

    this.#stopping = true;
    // Announced before the work starts, so a surface shows "Stopping…" instead of an unchanged card.
    this.#touch();
    try {
      // A UNSET that fails must not leave the session looking open: the stream is closed either way, and
      // the reason is kept in the log rather than turning the stop into a refusal.
      const cleared = await this.#clearProxy();
      if (cleared.ok !== true) {
        this.#log.warn('session', { step: 'unset-failed', sessionId: this.id, code: cleared.error ?? null });
      }
      try {
        this.#controls.stop({ reason });
      } catch {
        // Nothing was open.
      }
      try {
        await this.#runtime.close();
      } catch {
        // Already gone.
      }

      this.#appliedProxyId = null;
      this.#stoppedAt = this.#iso();
      // THE DOCUMENT IS GONE, SO ITS BUTTONS ARE TOO: a registration is a fact about a page that no longer
      // exists, and a card that kept offering it would be offering a handler nothing can reach.
      this.clearActions({ reason: 'stopped' });
      this.#setState(store.SESSION_STATES.stop);
      // STOPPING THE STREAM DOES NOT ERASE THE AUTOMATION'S RECORD. The progress state and its steps stay
      // on the card; the persisted row keeps them with the session.
      this.#log.info('session', {
        step: 'stop',
        sessionId: this.id,
        reason,
        cancelledStart: cancelling
      });
      return {
        ok: true,
        sessionId: this.id,
        state: this.#state,
        reason,
        /** True when a start was in flight and this stop ended it. */
        cancelledStart: cancelling
      };
    } finally {
      this.#stopping = false;
      // Same reason as a start: the "Stopping…" indicator must clear for every surface, not only for
      // the caller that is holding the response.
      this.#touch();
    }
  }

  /** Alias for the manager's shutdown paths: closing a session IS stopping it, and deletes nothing. */
  async close({ reason = 'stopped' } = {}) {
    return this.stop({ reason });
  }

  /**
   * SHOWS THIS SESSION'S OPEN BROWSER IN A WINDOW — the `Open` action of a completed child.
   *
   * WHAT IT IS NOT. It is not a start, a restart or a stop: the lifecycle state, the persisted row, the assigned
   * proxy, the recorded progress, the completion outcome and the group's winner record are all untouched. Nothing is
   * deleted, and no new session is created. The session stays exactly the completed session it was; only the browser's
   * PRESENTATION changes (headless → a window), which Chromium can only do by replacing the browser process — the
   * handoff is `runtime.reveal()`, and the profile directory, cookies, proxy and url survive it.
   *
   * WHY IT REQUIRES AN OPEN SESSION: there is no browser to show otherwise. A completed session whose browser was
   * closed has nothing on screen to reveal, and saying so (`session_not_open`) is the honest answer — the operator can
   * start it again, which is a normal start of the same session.
   *
   * @returns {Promise<object>} `{ ok, sessionId, visibility: 'headful', url, alreadyVisible, handoff }` or a refusal.
   */
  async reveal() {
    if (this.#revealing === true) {
      return refusal(SESSION_ERRORS.reveal_in_progress, 'this browser is already being opened');
    }
    // A LOOK IS NOT A TRANSITION, but it cannot run UNDER one: a start/stop owns the browser process while it runs.
    if (this.#transitioning() || this.#restarting) {
      return refusal(SESSION_ERRORS.session_busy, 'a start or stop is already in progress');
    }
    if (!this.isOpen) {
      return refusal(SESSION_ERRORS.session_not_open, 'this session has no open browser to show');
    }

    this.#revealing = true;
    try {
      const shown = await this.#runtime.reveal();
      if (shown.ok !== true) {
        this.#log.warn('session', {
          step: 'reveal-failed',
          sessionId: this.id,
          code: shown.error ?? null
        });
        return {
          ok: false,
          error: shown.error ?? SESSION_ERRORS.reveal_failed,
          message:
            shown.message ??
            'the browser could not be shown; it was closed, and the session can be started again',
          sessionId: this.id
        };
      }

      // THE SESSION IS TOLD, AND ITS STATE IS NOT: `#touch` announces the new browser snapshot (a window is open)
      // without moving the lifecycle, so a card and its parent update in place.
      this.#touch();
      this.#log.info('session', {
        step: shown.alreadyVisible === true ? 'reveal-already-visible' : 'revealed',
        sessionId: this.id,
        url: shown.url ?? null
      });
      return {
        ok: true,
        sessionId: this.id,
        visibility: 'headful',
        headless: false,
        alreadyVisible: shown.alreadyVisible === true,
        handoff: shown.handoff === true,
        url: shown.url ?? this.#url ?? null,
        proxyId: this.#proxyId,
        state: this.#state,
        completed: isCompleteSuccess(this.#progress)
      };
    } finally {
      this.#revealing = false;
    }
  }

  /**
   * Re-establishes the stream — stop, then start.
   *
   * THIS IS NOT HOW A ROTATION WORKS ANY MORE. A rotation moves the egress under the running browser
   * (`applyProxy` → the session's relay), so nothing is stopped for it; the stop→start survives for the
   * FALLBACK of a browser whose egress cannot be moved, and for an operator who explicitly restarts a
   * session. The session is OPEN only if the new stream was actually established; otherwise it stays IDLE
   * and the reason is kept.
   */
  async restart({ reason = 'proxy_changed', url = null } = {}) {
    if (this.#restarting) return refusal(SESSION_ERRORS.session_busy, 'a restart is already in progress');
    this.#restarting = true;
    try {
      const target = url ?? this.#url ?? this.#defaultTarget();
      const stopped = await this.stop({ reason });
      if (stopped.ok !== true) return { ...stopped, restarted: false };

      const started = await this.start({ url: target });
      this.#log.info('session', {
        step: started.ok === true ? 'restarted' : 'restart-failed',
        sessionId: this.id,
        reason
      });
      return { ...started, restarted: started.ok === true, reason };
    } finally {
      this.#restarting = false;
    }
  }

  /** Navigates the session's page, under the session's own proxy and run rules. */
  async navigate(url) {
    const outcome = await this.#runtime.navigate(url);
    if (outcome.ok === true) {
      this.#url = outcome.url ?? url;
      this.#touch();
    }
    return outcome;
  }

  // ---- proxy plumbing ------------------------------------------------------

  /**
   * APPLIES THE SELECTED PROXY — the ONE place a session asks its browser to go out through an egress.
   *
   * TWO ANSWERS, both honest:
   *
   *   `live: true`            the browser is up and its relay now dials the new upstream. Nothing was stopped,
   *                           restarted or closed — this is what a payload's rotation gets;
   *   `appliesTo: 'next_start'` nothing was running, so the choice is recorded and the next launch dials it.
   *
   * `force` asks for the apply even when the session believes the selection is already in effect (a caller
   * that has just re-seeded the egress, a retry after a failure).
   *
   * No proxy selected means nothing to apply — removing one is `clearProxy`, which the stop path owns.
   */
  async applyProxy({ force = false } = {}) {
    if (!this.#proxyId) return { ok: true, applied: null };
    if (!force && this.#appliedProxyId === this.#proxyId) {
      return { ok: true, applied: this.#appliedProxyId, unchanged: true };
    }

    const applied = await this.#runtime.applyProxy({ force: true });
    if (applied.ok !== true) {
      /**
       * THE RUNTIME'S REFUSAL TRAVELS WHOLE — the code, the reason and the proxy it is about. `reason` is what
       * the start path reads to tell "this egress could not carry a connection" (retry another proxy) from
       * "this session's proxy no longer exists" (refuse the launch; rotating would move the session somewhere
       * the operator never chose).
       */
      return refusal(
        applied.error ?? SESSION_ERRORS.proxy_unavailable,
        applied.message ?? 'the proxy could not be applied in Chrome',
        {
          ...(applied.reason ? { reason: applied.reason } : {}),
          ...(applied.proxyId ? { proxyId: applied.proxyId } : {})
        }
      );
    }
    /**
     * WHAT IS IN EFFECT, AND ONLY THAT.
     *
     * `live` means the running browser is already out through it; a session with no browser applies the choice
     * on its next start, which is a real application of the selection. A running browser whose egress could
     * NOT be moved (`restartRequired`) is the one case that must not be recorded: the browser is still on the
     * old address, and a snapshot that claimed otherwise would show an egress the site never sees.
     */
    const live = applied.live === true;
    const pending = applied.restartRequired === true;
    if (!pending) this.#appliedProxyId = this.#proxyId;
    // THE SESSION'S SNAPSHOT IS UPDATED WITHOUT MOVING ITS STATE: the egress changed, the lifecycle did not.
    this.#touch();
    return {
      ok: true,
      applied: this.#appliedProxyId,
      scope: applied.scope ?? 'session-relay',
      /** True when the running browser is ALREADY out through it — no restart needed. */
      live,
      restartRequired: pending,
      relayPort: applied.relayPort ?? null
    };
  }

  /** Removes the applied proxy from Chrome (UNSET). Live when the browser is up. */
  async #clearProxy() {
    if (this.#appliedProxyId === null) return { ok: true, applied: null, unchanged: true };
    /**
     * A SESSION THAT STILL HAS A PROXY IS NEVER MOVED TO DIRECT BY A SIDE EFFECT.
     *
     * This runs from the stop path, and the relay is closed with the browser a few lines later — so there is
     * nothing to unset and nothing to gain. What there IS to lose is the invariant: a clear that reaches
     * `setEgress(key, null)` turns a proxy session into a direct one, and a stop that raced a relaunch would
     * leave a browser dialling out of this machine while its card still named a proxy.
     */
    if (this.#proxyId) return { ok: true, applied: this.#appliedProxyId, kept: true };
    const cleared = await this.#runtime.clearProxy();
    if (cleared.ok !== true) {
      return refusal(
        cleared.error ?? SESSION_ERRORS.proxy_unavailable,
        cleared.message ?? 'the proxy could not be removed from Chrome'
      );
    }
    this.#appliedProxyId = null;
    return { ok: true, applied: null, live: cleared.live === true };
  }

  // ---- dynamic actions -----------------------------------------------------

  /**
   * THE PAYLOAD'S OWN BUTTON, ON ITS OWN CARD.
   *
   * The registration belongs to the RUN that asked for it. A payload that renders the same id twice
   * UPDATES the button instead of adding a second one; a registration that arrives from a DIFFERENT run
   * is a different document, so the old document's buttons are dropped first — that is how a replaced
   * document never leaves a stale button behind, without waiting for anything to be re-read.
   *
   * @param {{id: string, label: string, disappear: 'on'|'off', executionId?: string|null}} input
   */
  registerAction({ id, label, disappear = 'off', executionId = null } = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) return refusal('action_id_required', 'an action needs an id');
    const text = typeof label === 'string' ? label.trim() : '';
    if (!text) return refusal('action_label_required', 'an action needs a label');
    if (disappear !== 'on' && disappear !== 'off') return refusal('invalid_disappear', 'disappear is "on" or "off"');

    const run = typeof executionId === 'string' && executionId ? executionId : null;
    const replaced = run !== this.#actionsRun;
    if (replaced) {
      this.#actions.clear();
      this.#actionsRun = run;
      this.#triggering.clear();
    }

    const existing = this.#actions.get(key) ?? null;
    const action = {
      id: key,
      label: text,
      disappear,
      at: this.#iso()
    };
    this.#actions.set(key, action);

    // The card is patched, not rebuilt: an `updated` snapshot carrying the actions is all a surface needs.
    this.#touch();
    this.#log.info('session', {
      step: existing ? 'action-updated' : 'action-registered',
      sessionId: this.id,
      actionId: key,
      disappear,
      count: this.#actions.size
    });
    return {
      ok: true,
      sessionId: this.id,
      action: { id: action.id, label: action.label, disappear: action.disappear },
      created: existing === null,
      replaced,
      actions: this.actions()
    };
  }

  /** Every dynamic action this session currently shows, in registration order. */
  actions() {
    return [...this.#actions.values()].map((entry) => ({
      id: entry.id,
      label: entry.label,
      disappear: entry.disappear
    }));
  }

  /** One registered action, or null. The trigger path checks this before anything is delivered. */
  actionOf(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    return key ? this.#actions.get(key) ?? null : null;
  }

  /**
   * Forgets registrations — the document is gone, or the session is.
   *
   * `keepRun` is how a DOCUMENT REPLACEMENT is told apart from a teardown: the set a run registered stays
   * when that run is the one that is here now (the new document has already re-rendered it), and every
   * older set goes. `announce` publishes the new snapshot, so a card drops the buttons it must not offer.
   */
  clearActions({ reason = 'cleared', keepRun = null, announce = false } = {}) {
    if (keepRun !== null && this.#actionsRun === keepRun) {
      return { ok: true, sessionId: this.id, cleared: 0, reason };
    }
    const count = this.#actions.size;
    this.#actions.clear();
    this.#actionsRun = null;
    this.#triggering.clear();
    if (announce === true && count > 0) this.#touch();
    return { ok: true, sessionId: this.id, cleared: count, reason };
  }

  /**
   * ONE OPERATOR CLICK, DELIVERED TO THIS SESSION'S PAYLOAD.
   *
   * ORDER, and every step of it is a guard:
   *   1. the id must be one THIS session registered — a surface cannot invoke an action the payload never
   *      asked for, and cannot reach another session's document;
   *   2. the session must be open, because the handler lives in the page;
   *   3. one trigger per id at a time — the same button twice is refused, other buttons are not;
   *   4. the document answers (or refuses); only a handler that really ran can remove a `disappear: 'on'`
   *      button, so a failed delivery never leaves the card and the registry disagreeing.
   *
   * @param {{id: string, requestedBy?: string}} input
   */
  async triggerAction({ id, requestedBy = 'cpanel' } = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) return refusal('action_id_required', 'a trigger needs the action id');

    const action = this.actionOf(key);
    if (!action) {
      return refusal('action_not_found', 'this session has no dynamic action with that id', { sessionId: this.id, actionId: key });
    }
    if (this.isOpen !== true) {
      return refusal('session_not_open', 'the session is not running, so its payload cannot be triggered', {
        sessionId: this.id,
        actionId: key
      });
    }
    if (this.#triggering.has(key)) {
      return refusal('action_in_progress', 'this action is already being handled', { sessionId: this.id, actionId: key });
    }

    this.#triggering.add(key);
    try {
      const delivered = await this.#runtime.triggerAction({ id: key, action });
      if (delivered?.ok !== true) {
        return refusal(delivered?.error ?? 'action_undelivered', delivered?.message ?? 'the payload did not accept the trigger', {
          sessionId: this.id,
          actionId: key
        });
      }
      if (delivered.handled !== true) {
        return refusal('action_unhandled', 'this session’s payload has no handler for that action', {
          sessionId: this.id,
          actionId: key
        });
      }

      // THE BUTTON GOES ONLY AFTER THE HANDLER RAN. `off` keeps it, which is what a repeatable action wants.
      const removed = action.disappear === 'on';
      if (removed) {
        this.#actions.delete(key);
        this.#touch();
      }

      this.#log.info('session', {
        step: 'action-triggered',
        sessionId: this.id,
        actionId: key,
        requestedBy,
        removed,
        count: this.#actions.size
      });

      return {
        ok: true,
        sessionId: this.id,
        actionId: key,
        delivered: true,
        handled: true,
        removed,
        result: Array.isArray(delivered.results) && delivered.results.length > 0 ? delivered.results[0] : null,
        actions: this.actions()
      };
    } finally {
      this.#triggering.delete(key);
    }
  }

  /**
   * DELIVERS ONE SERVER-BUILT `actions` ENVELOPE INTO THIS SESSION'S DOCUMENT.
   *
   * THIS IS THE DIRECTION THE DOCUMENT DOES NOT START. The main session decided something and the local
   * server routes it, so the only things checked here are that this session is open (the handler lives in the
   * page) and that its runtime still holds the page. The envelope is built by the caller — the runtime adds
   * the document's own `sessionId`, `pageId` and `executionId`, because those are facts about this page and
   * never something a caller may claim.
   *
   * WHAT IT DOES NOT DO: it does not decide WHO may be told (the session manager owns the main-session
   * relationship), and it does not pass the payload's answer back to anyone — only whether a handler ran and
   * how many answered, so one child never receives another child's data. `deliverAction` is the counterpart
   * of `triggerAction`: same channel, same hook, different caller.
   *
   * @param {object} envelope - `{ lan, action, data, context? }`
   * @returns {Promise<object>} `{ ok, sessionId, delivered, handled, responses, actionId }` or a named refusal
   */
  async deliverAction(envelope = {}) {
    if (this.isOpen !== true) {
      return refusal('session_not_open', 'the session is not running, so its payload cannot be delivered to', {
        sessionId: this.id
      });
    }

    const delivered = await this.#runtime.deliverAction(envelope);
    if (delivered?.ok !== true) {
      return refusal(delivered?.error ?? 'action_undelivered', delivered?.message ?? 'the payload did not receive the delivery', {
        sessionId: this.id
      });
    }

    const results = Array.isArray(delivered.results) ? delivered.results : [];
    return {
      ok: true,
      sessionId: this.id,
      delivered: true,
      handled: delivered.handled === true,
      responses: results.length,
      actionId: delivered.actionId ?? null
    };
  }

  // ---- snapshots -----------------------------------------------------------

  /** The non-secret snapshot a surface shows. Never a proxy password, never a credential. */
  status() {
    const runs = typeof this.#controls.status === 'function' ? this.#controls.status() : { counts: {} };
    /**
     * WHICH PROXY THE CARD SHOWS: THE ONE IN FORCE.
     *
     * `proxy` describes the APPLIED egress (`#appliedProxyId`) whenever there is one, and falls back to the
     * selection only for a session that has not started yet (where the selection is what the next start will
     * dial). A rotation that has not reached the relay — a live move that failed, or a scheduled relaunch that
     * has not happened — therefore never makes the card claim an address the browser is not using: the card
     * keeps showing the egress that is really carrying the traffic, and `selectedProxy` is the one waiting to
     * be applied (the card's "restart to apply" note says exactly that).
     */
    const inForceId = this.#appliedProxyId ?? this.#proxyId;
    const proxy = inForceId ? this.#proxy.describe?.(inForceId) ?? null : null;
    const selectedProxy = this.#proxyId ? this.#proxy.describe?.(this.#proxyId) ?? null : null;
    let variables = 0;
    try {
      variables = (this.#data?.sessionValues(this.id)?.values ?? []).length;
    } catch {
      variables = 0;
    }

    return {
      id: this.id,
      label: this.#label,
      state: this.#state,
      busy: this.isBusy,
      /** `starting` / `stopping` / `restarting` while a transition runs; null otherwise. */
      transition: this.transition,
      mode: this.#mode,
      tabId: this.#tabId,
      payloadId: this.#payloadId,
      profileId: this.#profileId,
      localProfileId: this.#localProfileId,
      /**
       * THE PARENT CONTAINER this session was created under (`GROUP-*`), or null when it stands alone.
       * A group is a management grouping only: the browser, the proxy and the run are this session's.
       */
      groupId: this.#groupId,
      /**
       * THE BROWSER THIS SESSION OWNS, as the runtime reports it: `driver: 'playwright'`,
       * `channel: 'chrome'`, `profile: 'session'` (one directory per session), whether it is open and
       * whether it is headed. Never a path, never a credential, never a cookie.
       */
      browser: this.browserInfo,
      // WHICH proxy this session runs through, as a person reads it — the egress IN FORCE. `null` when none.
      proxy: proxy ? { id: proxy.id, label: proxy.label ?? '', scheme: proxy.scheme, host: proxy.host, port: proxy.port } : null,
      /**
       * THE PROXY THIS SESSION WOULD USE NEXT, when it differs from the one in force (a selection recorded
       * while the browser still runs on the old egress, or a rotation waiting for its relaunch). `null` when
       * the two agree. A surface shows `proxy` and, for a pending change, this one beside it.
       */
      selectedProxy:
        selectedProxy && selectedProxy.id !== (proxy?.id ?? null)
          ? {
              id: selectedProxy.id,
              label: selectedProxy.label ?? '',
              scheme: selectedProxy.scheme,
              host: selectedProxy.host,
              port: selectedProxy.port
            }
          : null,
      proxyId: this.#proxyId,
      appliedProxyId: this.#appliedProxyId,
      /**
       * HOW MUCH OF THE POOL THIS SESSION HAS SPENT. Ids, never credentials: a card shows "2 of 5 used"
       * from exactly this, and the rotation ask is what consumes them.
       */
      proxiesUsed: this.consumedProxyIds,
      open: this.isOpen,
      url: this.#url,
      variables,
      startedAt: this.#startedAt,
      createdAt: this.#createdAt,
      updatedAt: this.#updatedAt,
      stoppedAt: this.#stoppedAt,
      error: this.#error,
      /**
       * THE SITE'S COOLDOWN, when one is in force: the instant before which this session will not navigate
       * again. `null` means no hold — never "unknown".
       */
      blockedUntil: this.#blockedUntil,
      /**
       * THE PROGRESS RECORD the payload reported, or null. `null` is the absence of a report, so a card
       * renders no progress region at all — never an empty one. The value includes the accumulated step
       * outcomes and is persisted with this session.
       */
      progress: this.#progress,
      /**
       * THE PROXY THAT CREATED THIS ACCOUNT'S APPOINTMENT — and the appointment it produced.
       *
       * `session.proxy` below is where the browser goes out NOW; a rotation changes it. THIS value is the egress
       * the booking went out through, and it is only written by a report of a confirmed booking, so it stays put
       * while the Proxy row moves. It is a SNAPSHOT: the exact proxy string is never carried here (only its masked
       * form) — the copy route answers the exact value, and no list, stream frame or page ever holds it.
       */
      appointment: appointmentView(this.#appointment),

      /**
       * WHETHER THE WHOLE WORKFLOW FINISHED SUCCESSFULLY, derived from the recorded progress by the ONE
       * definition (`progress.isCompleteSuccess`).
       *
       * It describes the RUN, never the browser: a session that completed and was then stopped still reports
       * `completed: true`, which is what keeps a surface from classifying a finished workflow as a failure
       * because its Chrome was closed afterwards.
       */
      completed: isCompleteSuccess(this.#progress),
      /**
       * THE PAYLOAD'S OWN BUTTONS for THIS document, `[]` when it asked for none. Never persisted: they
       * belong to the running document, and a card shows exactly what the live payload asked for.
       */
      actions: this.actions(),
      runs: {
        counts: runs.counts ?? {},
        sessions: (runs.sessions ?? []).filter((entry) => entry?.tabId === this.#tabId).slice(0, 10),
        skips: (runs.skips ?? []).filter((entry) => entry?.tabId === this.#tabId).slice(0, 10)
      }
    };
  }

  // ---- progress ------------------------------------------------------------

  /**
   * Merges ONE payload report into this session's progress and announces it on the observer the page
   * already reads.
   *
   * THE STEP LIST ACCUMULATES, the banner follows the latest report. `progress.js` owns the merge: a
   * `success`/`fail`/`skip` status records the step at `current`, a `stop` marks the remaining declared
   * steps `skip` and finishes the display, and an arbitrary status updates only the text/numbers. Audio is a
   * logical name the payload asked for; the page decides whether it has a sound for it.
   *
   * The merged value is PERSISTED with the session, so the card is identical after a repaint or restart.
   * A finished run ignores a later step report — the next start reopens it.
   *
   * @param {object} progress - a value `session/progress.js` has already normalized.
   * @param {{executionId?: string|null, at?: string|null}} [options]
   */
  setProgress(progress, { executionId = null, at = null, appointment = null } = {}) {
    const instant = typeof at === 'string' && at ? at : this.#iso();
    const wasFinished = this.#progress?.finished === true;

    if (!wasFinished) {
      const merged = mergeProgress(this.#progress, progress);
      this.#progress = {
        ...merged,
        executionId: typeof executionId === 'string' && executionId ? executionId : this.#progress?.executionId ?? null,
        at: instant
      };
    }

    /**
     * THE APPOINTMENT IS RECORDED EVEN WHEN THE RUN IS FINISHED.
     *
     * Progress is the HISTORY of the run, and a finished run accepts no later step — but the appointment's proxy is
     * a fact about the ACCOUNT's appointment, and a confirmation that arrives after the last step (a resumed page,
     * a late booking, a stop that raced the report) must not be thrown away. The record's own rules still apply
     * (a duplicate, a stale or a failed report changes nothing), so nothing is accepted twice or out of order.
     */
    const recorded = appointment ? this.#noteAppointment(appointment, { at: instant }) : null;
    const appointmentApplied = recorded?.ok === true && recorded.applied === true;

    if (!wasFinished || appointmentApplied) {
      this.#persist();
      // A progress update is not a LIFECYCLE change: persist it without announcing `session.updated`, so the
      // page patches the progress row in place instead of rebuilding the card.
      this.#emitProgress();
      this.#noteProgress();
    }
    if (!wasFinished) this.#noteCompletion();

    return {
      ok: true,
      sessionId: this.id,
      ...(wasFinished && !appointmentApplied ? { ignored: wasFinished } : {}),
      progress: { ...(this.#progress ?? {}) },
      ...(recorded ? { appointment: recorded } : {})
    };
  }

  /**
   * RECORDS AN APPOINTMENT REPORT ON ITS OWN — for a confirmation that arrives when the run is no longer live.
   *
   * THE PROBLEM THIS SOLVES. `setProgress` is the payload's step stream, and a step report from a session that is not
   * OPEN is refused (there is no run to progress). But an appointment is a fact about the ACCOUNT, not about the
   * run: a booking confirmed a moment after the run finished, a member the main session's completion stopped, or a
   * confirmed report delivered late must still be recorded — otherwise the successful appointment proxy is lost and
   * the main session's card says "not reported" for an appointment that really exists.
   *
   * The record's own rules still decide (duplicate, stale, success-only-on-`created`, failures never touch the
   * success), and the frame is announced exactly as a progress report would announce it, so a surface patches the
   * same field.
   *
   * @param {object} report - one `normalizeAppointment(...).report`
   * @param {{at?: string|null}} [options]
   * @returns {object} the recorded outcome, or the record's own refusal
   */
  recordAppointment(report, { at = null } = {}) {
    const recorded = this.#noteAppointment(report, { at });
    if (recorded?.ok !== true) return recorded;
    if (recorded.applied === true) {
      this.#persist();
      this.#emitProgress();
      this.#noteProgress();
    }
    return {
      ok: true,
      sessionId: this.id,
      late: true,
      appointment: recorded,
      progress: { ...(this.#progress ?? {}) }
    };
  }
  /**
   * RECORDS WHAT THE PAYLOAD REPORTED ABOUT THE APPOINTMENT'S PROXY — without persisting or announcing.
   *
   * TWO VALIDATIONS, each refusing by name instead of trusting the claim:
   *
   *   1. THE PROXY IS ONE THIS SESSION ACTUALLY RAN THROUGH. An id that is not the applied proxy, the selected
   *      one, or one it has already spent is not a proxy this browser used, so it cannot be the one that created
   *      an appointment here (`proxy_not_used`). A session that runs direct accepts no proxy at all.
   *   2. THE EXACT PROXY STRING IS RESOLVED HERE, from the proxy component, at report time — so the copy route can
   *      answer the address the payload really used even after the record is edited or removed.
   *
   * The record is attributed to THIS session and THIS session's profile/account: the member session is the trusted
   * context the bridge built, never a field the payload chose.
   *
   * @param {object} report - one `normalizeAppointment(...).report`
   * @param {{at?: string|null}} [options]
   * @returns {object} `{ ok: true, applied, duplicate, stale, established, success, appointment }` or a refusal
   */
  #noteAppointment(report, { at = null } = {}) {
    if (!report || typeof report !== 'object') return { ok: true, applied: false, ignored: true };

    /**
     * THE PROXIES THIS BROWSER HAS REALLY BEEN LEAVING BY.
     *
     * Three facts, all authoritative and all this server's own: the egress applied to the browser, the one assigned
     * to the session, and the ones it has already spent. The RELAY'S UPSTREAM is added from the runtime, because a
     * rotation moves the relay first and the session's record a moment later — and a payload that reports the
     * upstream it is actually dialling (the only thing it can truly observe) must be believed, not refused as
     * "a proxy this session never used". Without it, a booking made immediately after a rotation was recorded as
     * `proxy_not_used` and the main session's card fell back to "not reported".
     */
    const used = new Set(
      [this.#appliedProxyId, this.#proxyId, this.#currentUpstreamId(), ...this.#consumedProxyIds].filter(Boolean)
    );
    if (report.proxyId && used.has(report.proxyId) !== true) {
      this.#log.warn('session', { step: 'appointment-proxy-refused', sessionId: this.id, proxyId: report.proxyId });
      return refusal(
        'proxy_not_used',
        'that proxy is not one this session ran through, so it cannot be the one that created its appointment'
      );
    }

    const account = {
      profileId: this.#profileId,
      localProfileId: this.#localProfileId,
      email: typeof report.account === 'string' && report.account ? report.account : null
    };

    const exact =
      report.proxyId && typeof this.#proxy.lineUrl === 'function' ? this.#proxy.lineUrl(report.proxyId) : null;

    /** WHAT THE SUCCESS LOOKED LIKE BEFORE THIS REPORT, so only a REAL movement is reported to the parent. */
    const before =
      this.#appointment !== null && typeof this.#appointment === 'object' && !Array.isArray(this.#appointment)
        ? this.#appointment
        : null;

    const merged = mergeAppointment(this.#appointment, report, {
      at: at ?? this.#iso(),
      sessionId: this.id,
      groupId: this.#groupId,
      account,
      proxy: exact ?? report.proxyUrl ?? null
    });
    this.#appointment = merged.record;

    if (merged.established === true) {
      this.#log.info('session', {
        step: 'appointment-proxy',
        sessionId: this.id,
        groupId: this.#groupId,
        proxyId: merged.record.proxyId,
        appointment: merged.record.appointment?.id ?? null
      });
    }

    /**
     * THE MAIN SESSION IS TOLD WHEN THE SUCCESS MOVED — never when only an attempt moved.
     *
     * A second successful booking through another egress replaces the account's successful proxy (the merge rules
     * decide that), and the parent's remembered reference must move with it. A failed or pending report leaves the
     * success untouched, so NOTHING is reported for it: the parent's reference — and the timestamp it states — can
     * never be written by an attempt.
     */
    const moved =
      merged.success === true &&
      (merged.established === true ||
        (before?.proxyId ?? null) !== (merged.record.proxyId ?? null) ||
        (before?.proxy ?? null) !== (merged.record.proxy ?? null) ||
        (before?.appointment?.id ?? null) !== (merged.record.appointment?.id ?? null) ||
        (before?.usedAt ?? null) !== (merged.record.usedAt ?? null));
    if (moved && this.#groupId) {
      this.#noteAppointmentSuccess({ established: merged.established === true, at: at ?? this.#iso() });
    }

    return {
      ok: true,
      applied: merged.applied,
      duplicate: merged.duplicate,
      stale: merged.stale,
      established: merged.established,
      success: merged.success,
      appointment: appointmentView(this.#appointment)
    };
  }

  /**
   * TELLS THE REGISTRY that this session now holds its account's appointment through a specific egress.
   *
   * Guarded exactly like the progress notice: the parent's bookkeeping must never be able to fail the report the
   * payload is waiting for. The MASKED view travels (never the exact string), plus the account this session
   * authenticated as and the appointment it produced.
   */
  #noteAppointmentSuccess({ established = false, at = null } = {}) {
    if (this.#onAppointment === null) return false;
    if (!this.#groupId) return false;
    try {
      this.#onAppointment({
        sessionId: this.id,
        groupId: this.#groupId,
        profileId: this.#profileId,
        localProfileId: this.#localProfileId,
        established: established === true,
        at,
        appointment: appointmentView(this.#appointment)
      });
      return true;
    } catch (error) {
      this.#log.problem('session', {
        step: 'appointment-listener',
        sessionId: this.id,
        message: String(error?.message ?? error).slice(0, 160)
      });
      return false;
    }
  }

  /**
   * THE PROXY THE RELAY IS DIALING RIGHT NOW, when the runtime knows it — the egress a payload can observe even
   * while the session's own record still names the previous one.
   */
  #currentUpstreamId() {
    try {
      const status = typeof this.#runtime?.status === 'function' ? this.#runtime.status() : null;
      const egress = status?.browser?.egress ?? null;
      const id = egress?.upstreamId ?? egress?.proxyId ?? null;
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * THE EXACT PROXY STRING that created this account's appointment, for the operator's clipboard.
   *
   * THE ONE ACCESSOR THAT ANSWERS A CREDENTIAL, in the URL form the payload used
   * (`scheme://user:pass@host:port`) — the same narrow contract `proxyRow()` has for the session's own egress.
   * The route that serves it (`GET /api/sessions/:id/appointment-proxy`) is owner-authenticated and `no-store`,
   * and nothing here is logged. A record whose proxy the server could not resolve answers the id alone, so a
   * surface can say what it knows instead of pretending to have a line.
   */
  appointmentProxyRow() {
    const record = this.#appointment;
    if (!record || record.hasSuccess !== true || (!record.proxyId && !record.proxy)) {
      return refusal('no_appointment_proxy', 'no confirmed appointment proxy has been reported for this session');
    }
    return {
      ok: true,
      sessionId: this.id,
      groupId: this.#groupId,
      proxyId: record.proxyId ?? null,
      /**
       * THE EXACT STRING. `proxy` is what the server resolved at report time; a record that only ever carried an
       * id falls back to the id, which is the only thing known.
       */
      proxy: record.proxy ?? record.proxyId ?? null,
      masked: appointmentView(record)?.proxy ?? null,
      appointment: record.appointment ?? null,
      account: record.account ?? null,
      result: record.result ?? null,
      usedAt: record.usedAt ?? null,
      updatedAt: record.updatedAt ?? null
    };
  }




  /**
   * TELLS THE REGISTRY that this session's progress moved, so a main session's aggregate is refreshed.
   *
   * Only a session that BELONGS to a parent has anything to say about a group; a standalone session reports
   * nothing here (its own card is the whole story). The listener is guarded: the group's display must never be
   * able to break the report that arrived from the payload.
   */
  #noteProgress() {
    if (this.#onProgress === null) return false;
    if (!this.#groupId) return false;
    try {
      this.#onProgress({ sessionId: this.id, groupId: this.#groupId, progress: this.#progress });
      return true;
    } catch (error) {
      this.#log.problem('session', {
        step: 'progress-callback',
        sessionId: this.id,
        message: String(error?.message ?? error).slice(0, 160)
      });
      return false;
    }
  }

  /**
   * REPORTS A COMPLETED WORKFLOW — once per run, and only when the recorded result really is a completion.
   *
   * The test is `isCompleteSuccess` (the one definition, in `progress.js`): an explicit `success` as the last
   * report, every step successful, and the position reached the declared total. A partial run, a stopped run, a
   * failed step, or a success-shaped message with no step list are NOT completions, and none of them is
   * reported — which is what keeps the group rule from firing on anything but the real end of the workflow.
   */
  #noteCompletion() {
    if (this.#completionReported === true) return false;
    if (this.#onCompleted === null) return false;
    if (isCompleteSuccess(this.#progress) !== true) return false;

    this.#completionReported = true;
    try {
      this.#onCompleted({ sessionId: this.id, groupId: this.#groupId, localProfileId: this.#localProfileId });
    } catch (error) {
      this.#log.problem('session', {
        step: 'completion-callback',
        sessionId: this.id,
        message: String(error?.message ?? error).slice(0, 160)
      });
    }
    this.#log.info('session', { step: 'completed', sessionId: this.id, groupId: this.#groupId });
    return true;
  }

  /**
   * Reopens a finished progress display for a new start WITHOUT dropping any step.
   *
   * Starting or stopping a session must never hide, reset or remove the display; only a new run needs the
   * terminal guard lifted so its own reports can be recorded. This is a BOOKKEEPING change, not something
   * the payload said, so it is announced `silent`: the card repaints and no sound is played.
   */
  #reopenProgress() {
    if (!this.#progress || this.#progress.finished !== true) return;
    this.#progress = { ...this.#progress, finished: false, stopped: false };
    this.#persist();
    this.#emitProgress({ silent: true });
  }

  /**
   * Drops the progress state, because the record it described is being cleared explicitly.
   *
   * This is NOT part of start, stop or failure any more: those transitions keep the automation's record.
   * The observer event carries `progress: null`, which is how a surface removes the region.
   */
  clearProgress() {
    if (this.#progress === null) return { ok: true, sessionId: this.id, cleared: false };
    this.#progress = null;
    this.#persist();
    this.#emitProgress({ silent: true });
    return { ok: true, sessionId: this.id, cleared: true };
  }

  /**
   * Announces the progress state exactly once, in the same shape the page's stream already carries.
   *
   * `silent` separates the TWO reasons this can be published: `setProgress` forwards what the payload
   * REPORTED (its attached sound is played on every event, even a repeated status), while a reopen or a
   * clear is the record changing shape. A surface plays audio only for a non-silent frame, so a repaint —
   * including the initial one, a reconnect or a page reload — is never heard twice.
   */
  #emitProgress({ silent = false } = {}) {
    try {
      this.#observer?.publish?.({
        type: OBSERVED.progress,
        sessionId: this.id,
        progress: this.#progress,
        /**
         * THE APPOINTMENT RIDES THE SAME FRAME. A surface patches one session record, so the value it shows for
         * "the proxy that created the appointment" must arrive with the report that changed it — never through a
         * second channel that could be missed or applied in a different order.
         */
        appointment: appointmentView(this.#appointment),
        silent: silent === true,
        session: this.status()
      });
    } catch {
      // An observer that cannot be told must never break the update it was told about.
    }
  }

  // ---- internals -----------------------------------------------------------

  /**
   * THE ACTIVE HOLD, or null.
   *
   * A cooldown that has expired is DROPPED here (and persisted as dropped), because the record must never
   * keep claiming a wait that is over. The refusal names the instant, so an operator learns when to come
   * back instead of guessing at a disabled button.
   */
  /**
   * THE SITE'S OWN COOLDOWN, when one is in force — the instant it ends, or null. A surface shows it so an
   * operator waits instead of pressing start against a portal that has already refused this browser.
   */
  #cooldown() {
    if (this.#blockedUntil === null) return null;
    const until = Date.parse(this.#blockedUntil);
    if (!Number.isFinite(until)) {
      this.#blockedUntil = null;
      return null;
    }
    const now = this.#now().getTime();
    if (now >= until) {
      this.#blockedUntil = null;
      this.#persist();
      return null;
    }
    const seconds = Math.ceil((until - now) / 1000);
    return {
      ok: false,
      error: SESSION_ERRORS.site_cooldown,
      message: `the site refused this browser; this session will not try again for ${seconds}s (until ${new Date(until).toISOString()})`,
      sessionId: this.id,
      blockedUntil: this.#blockedUntil,
      retryAfterMs: until - now
    };
  }

  /**
   * Records the cooldown a SITE REFUSAL carries. Any other failure (a missing Chrome, a refused proxy) is
   * not the site speaking, and must not keep the session from starting again.
   */
  #noteRefusal(code) {
    if (!isSiteRefusal(code)) return null;
    const window_ = cooldownFor(code);
    if (!Number.isFinite(window_) || window_ <= 0) return null;
    this.#blockedUntil = new Date(this.#now().getTime() + window_).toISOString();
    this.#log.warn('session', { step: 'site-cooldown', sessionId: this.id, code, until: this.#blockedUntil });
    return this.#blockedUntil;
  }

  /**
   * A failed transition: the state is RESTORED to what it was before the attempt (never OPEN), and the
   * reason is kept beside it.
   *
   * The restore matters: a refused start must not silently rewrite the lifecycle. A session that was
   * IDLE is IDLE again; a session that was STOP stays STOP. Either way the error code and message stay
   * on the snapshot, so the failure is visible instead of looking like a completed transition.
   */
  #fail({ error, message }, { state = store.SESSION_STATES.idle } = {}) {
    this.#error = {
      code: typeof error === 'string' && error ? error : 'session_failed',
      message: typeof message === 'string' && message ? message : 'the session could not be started'
    };
    this.#setState(state);
    // A FAILED TRANSITION DOES NOT ERASE WHAT THE PAYLOAD ALREADY REPORTED. The progress record belongs to
    // the session card, not to the lifecycle transition that failed.
    this.#log.warn('session', { step: 'failed', sessionId: this.id, code: this.#error.code });
    return { ok: false, error: this.#error.code, message: this.#error.message, sessionId: this.id };
  }

  /**
   * Records an OPERATIONAL error without touching the lifecycle state.
   *
   * This is what a caller uses when the session itself did not transition — for example, its extension
   * is temporarily unreachable and the start could not even be attempted. The session keeps the state
   * it had (so it stays recoverable), and the reason is announced on the same observer the card already
   * listens to.
   */
  noteError({ code = 'session_error', message = 'the session hit an error' } = {}) {
    this.#error = {
      code: typeof code === 'string' && code ? code : 'session_error',
      message: typeof message === 'string' && message ? message : 'the session hit an error'
    };
    this.#touch();
    return this.status();
  }

  #setState(state) {
    const changed = this.#state !== state;
    this.#state = state;
    this.#touch();
    if (changed) this.#emit(OBSERVED.state);
    return state;
  }

  /** Announces a change to the observer, so a surface is told instead of asking. */
  #emit(type) {
    try {
      this.#observer?.publish?.({ type, sessionId: this.id, session: this.status() });
    } catch {
      // An observer that cannot be told must never break the transition it was told about.
    }
  }

  #touch() {
    this.#updatedAt = this.#iso();
    this.#persist();
    this.#emit(OBSERVED.updated);
  }

  #persist() {
    try {
      store.save({
        id: this.id,
        label: this.#label,
        mode: this.#mode,
        state: this.#state,
        proxyId: this.#proxyId,
        payloadId: this.#payloadId,
        profileId: this.#profileId,
        localProfileId: this.#localProfileId,
        groupId: this.#groupId,
        tabId: this.#tabId,
        url: this.#url,
        startedAt: this.#startedAt,
        createdAt: this.#createdAt,
        updatedAt: this.#updatedAt,
        stoppedAt: this.#stoppedAt,
        error: this.#error,
        progress: this.#progress,
        appointment: this.#appointment,
        blockedUntil: this.#blockedUntil

      });
    } catch (error) {
      this.#log.problem('session', { step: 'persist', message: error?.message ?? String(error) });
    }
  }

  #iso() {
    return this.#now().toISOString();
  }
}

export { store as sessionStore };
