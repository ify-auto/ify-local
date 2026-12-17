/**
 * The session registry — several independent automation sessions, each with its OWN browser.
 *
 * WHAT A SESSION IS. One local profile, one target, one proxy policy, one run at a time, carried out by
 * one persistent Playwright-controlled Google Chrome. The server owns the session (its id, its profile,
 * its variables, its runs, its lifecycle); `../browser/*` owns the browser, the injection and the bridge.
 *
 * WHY EVERY SESSION HAS ITS OWN BROWSER PROFILE. A proxy is a launch option and browser storage belongs
 * to one browser at a time, so isolation comes from the PROFILE: `<profile root>/<session id>`. Two
 * sessions of the same IFY profile therefore run side by side, with their own cookies, their own egress
 * and their own process — and a stopped session keeps its data for the next start.
 *
 * NOTHING HERE IS GLOBAL MUTABLE STATE: every operation names its session, and every lookup answers for
 * the page key it was asked about (`activeFor`/`ownerFor`), so two sessions can never answer for each
 * other's frames.
 */

import { createBrowserRuntime } from '../browser/runtime.js';
import { createSessionController } from './controller.js';
import { AutomationSession } from './session.js';
import { groupProgress, isCompleteSuccess, normalizeProgress } from './progress.js';
import { groupAppointments, normalizeAppointment, appointmentView, successKeyOf, successfulSessions } from './appointment.js';


import {
  assignmentForStep,
  applyAuthReport,
  authenticate,
  beginExecution,
  createTeam,
  applyWorkReport,
  memberAssignmentView,
  memberAuthView,
  memberOf,
  normalizePlan,
  planSignature,
  releaseFor,
  resumeStep,
  rollbackAssignment,
  schedule,
  syncMembers,
  teamView,
  waitingReason
} from './team.js';
import * as store from './store.js';
import { OBSERVED, createSessionObserver } from './observer.js';
import { readAccount } from '../auth/account-store.js';

/** A structured refusal. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * A child that could not be built, with the index it occupied in the batch.
 *
 * It exists so the rollback can say WHICH session of the batch failed and why, instead of flattening a batch
 * failure into one sentence an operator cannot act on.
 */
class BatchFailure extends Error {
  constructor(index, error, message) {
    super(message || error || 'the session could not be created');
    this.name = 'BatchFailure';
    this.index = Number.isInteger(index) ? index : 0;
    this.error = typeof error === 'string' && error ? error : 'creation_failed';
  }
}

/**
 * HOW LONG A ROTATION WAITS BEFORE IT STOPS THE SESSION.
 *
 * The caller of a rotation is usually the document the stop is about to destroy, so the answer has to
 * reach it FIRST. Playwright resolves the binding's promise over the connection that is already open, so
 * this budget is only there to make the ordering a fact rather than a hope: a quarter of a second is
 * several orders of magnitude more than that round trip, and it is short enough that an operator never
 * notices it.
 */
export const ROTATION_GRACE_MS = 250;

/** How long a rotation waits for an in-flight start/stop to settle before it may stop the session. */
export const ROTATION_IDLE_MS = 20000;

/** How often that wait looks again. */
const ROTATION_POLL_MS = 25;

/**
 * HOW MANY TIMES A GROUP STOP READS THE GROUP AGAIN.
 *
 * A start reaches its "starting" checkpoint a tick after it was issued, so a sweep that used one snapshot could
 * miss a child whose browser came up behind the operator's Stop. Three passes with a short pause between them
 * cover that window; nothing loops on a state, because a group that keeps producing new starts would be a bug
 * of its own (and `start()` refuses while `#groupStops` holds the group).
 */
const STOP_PASSES = 3;

/** The pause between two stop passes — long enough for a start in flight to reach a checkpoint. */
const STOP_SETTLE_MS = 120;

/** The pause between two stop passes, unref'd so a process waiting only for it can exit. */
const settleStop = () =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, STOP_SETTLE_MS);
    timer?.unref?.();
  });

/**
 * WHAT A CREATION DOES WHEN THE CALLER SAYS NOTHING.
 *
 * A batch is meant to be a set of independent, unattended browsers: each one runs through its own egress, in the
 * background, so one click produces working sessions rather than a pile of Chrome windows on the operator's desktop.
 * These are DEFAULTS, not policy — `includeProxy: false` and `mode: 'headful'` are honoured exactly, and nothing here
 * touches a session that already exists.
 */
export const DEFAULT_INCLUDE_PROXY = true;
export const DEFAULT_MODE = 'headless';

/**
 * THE ORGANIZER'S LEDGER, PER MAIN SESSION — a routing table, not a journal.
 *
 * The statuses that END a step: a later `running` report for a step already terminal is a STALE arrival, and
 * it never resurrects the step (see `docs/organizer-contract.md` §6). The bounds are what keeps a routing
 * table from becoming memory: the newest events, ids and step states are kept, and the whole ledger goes when
 * the main session's row does. Nothing is persisted — a report is about a live document, and the run's own
 * record is the session's progress.
 */
const ORGANIZER_TERMINAL = Object.freeze(['success', 'fail', 'skip', 'stopped']);
const ORGANIZER_LEDGER_LIMIT = 200;
const ORGANIZER_SEEN_LIMIT = 500;
const ORGANIZER_STEP_LIMIT = 200;

/**
 * THERE IS NO APPLICATION-LEVEL MAXIMUM FOR A BATCH.
 *
 * The old `SESSION_BATCH_MAX = 10` is gone: how many sessions an operator needs is the operator's business, and a
 * silently smaller batch is a different operation from the one that was asked for. The count is validated as a SAFE
 * POSITIVE WHOLE NUMBER, and the resources are the answer to a large request: the proxies are reserved atomically
 * (all of them or none), a failure part-way rolls the whole batch back, and a second submission is refused. If the
 * environment cannot serve the request, the operator is told so with numbers — never given fewer sessions.
 */


/**
 * Builds the session registry.
 *
 * @param {object} options
 * @param {object} options.payloads - the payload pipeline (gate + active payload).
 * @param {object} options.auth - the account state the runs are authorized against.
 * @param {object} options.proxy - the proxy manager (`connection`, `claim`, `release`, `nextFor`, `describe`).
 * @param {object} options.browser - the browser manager (`open`, `close`, `createProfile`, `removeProfile`).
 * @param {(input: object) => object} options.bridge - the payload bridge factory (see `../browser/bridge.js`).
 * @param {(input: {sessionId: string}) => object} [options.variablesFor] - the declared-variable values the
 *   session's profile holds (read by the panel, never sent to a browser command).
 * @param {object} [options.data] - the data controller, for per-session override counts.
 * @param {(profileId: string) => boolean} [options.localProfileExists] - whether a LOCAL profile exists.
 * @param {() => object} [options.settings] - `{ defaultMode, runOnNavigation }`.
 * @param {() => string|null} [options.defaultTarget] - the manifest's first declared target.
 * @param {() => object[]} [options.manifestTargets] - every page that declares a `target`.
 * @param {() => object} [options.browserSettings] - `{ payloadTimeoutMs, navigationTimeoutMs }`.
 * @param {(url: string) => boolean} [options.supported] - whether this client may run a url.
 * @param {(run: () => void, ms: number) => unknown} [options.schedule] - how a deferred rotation restart
 *   is scheduled (a test supplies its own, so "the answer came first" is asserted instead of timed).
 * @param {number} [options.rotationGraceMs] - how long a rotation waits before it stops the session.
 * @param {number} [options.rotationIdleMs] - how long it waits for an in-flight start/stop to settle.
 */
export class SessionManager {
  #payloads;
  #auth;
  #proxy;
  #data;
  #browser;
  #bridge;
  #localProfileExists;
  #variablesFor;
  #settings;
  #defaultTarget;
  #browserSettings;
  #manifestTargets;
  #supported;
  #log;
  #now;
  #schedule;
  #rotationGraceMs;
  #rotationIdleMs;

  /** id -> AutomationSession. */
  #sessions = new Map();
  /** tabId -> AutomationSession. A page key is allocated once and never reused. */
  #byTab = new Map();
  #nextTabId = 1;
  #generation;
  #observer;
  /** True while a batch creation owns the creation path — the guard against duplicate submissions. */
  #creating = false;
  /** groupId -> the group-wide operation in flight (`start` | `stop` | `rotate`). */
  #groupOps = new Map();
  /**
   * groupId -> a STOP the operator has requested that is still running.
   *
   * A stop OUTRANKS a start, so it is not queued behind one and not refused because one is in flight; it is
   * recorded here instead, which is what keeps a start from slipping into the window a stop is sweeping (a
   * child whose start had not reached its first checkpoint answers `group_stopping` rather than opening a
   * browser the operator has already said no to).
   */
  #groupStops = new Set();
  /**
   * mainSessionId -> the Organizer ledger of that main session (`{ position, events, seen, steps }`).
   *
   * THE MAIN SESSION OWNS ITS CHILDREN'S ORGANIZER EVENTS, so this map is keyed by the MAIN SESSION and never
   * by a child: one ledger per parent, dropped when the parent's row goes. See `#organizerLedger`.
   */
  #organizers = new Map();
  /**
   * mainSessionId -> the TEAM of that main session (`session/team.js`): its plan, its shared steps, its
   * members and its assignments.
   *
   * IT IS KEYED BY THE MAIN SESSION for the same reason the ledger is: the workflow belongs to the parent,
   * not to each child. It exists only after a coordinator declared a plan — a group that declared none keeps
   * exactly the routing behaviour it always had — and it goes when the parent's row goes. Nothing here is
   * persisted: after a restart the plan must be declared again (see `docs/organizer-contract.md` §20).
   */
  #teams = new Map();
  /**
   * sessionId -> the rotation that session has in flight (its proxy, the one it replaced, when).
   *
   * It is the LOCK and the STATE at once. A live rotation is over the moment it answers, so the entry is
   * released with the answer; the entry survives past the answer only for the FALLBACK stop→start, which has
   * not run yet — and a second request in that window must be refused rather than queueing a second move the
   * first one would collide with.
   */
  #rotations = new Map();

  /**
   * groupId → the last aggregate this registry ANNOUNCED for that parent.
   *
   * A payload may report the same record twice (a retried step, a re-sent banner), and each report is a real
   * event for the child's own card. The PARENT, however, would be repainted for nothing: this keeps the last
   * announced `steps`/`current`/`total`/`status` per group, so a duplicate progress report cannot produce a
   * duplicate group frame. It is a cache of what was SAID, never a source of truth — the next real change
   * recomputes the aggregate from the children.
   */
  #groupProgressSeen = new Map();


  constructor({
    payloads,
    auth,
    proxy,
    browser,
    bridge,
    variablesFor = () => ({ ok: true, variables: {} }),
    data = null,
    localProfileExists = () => false,
    settings = () => ({ defaultMode: 'headful', runOnNavigation: true }),
    defaultTarget = () => null,
    browserSettings = () => ({}),
    manifestTargets = () => [],
    supported = () => true,
    now = () => new Date(),
    schedule = (run, ms) => {
      const timer = setTimeout(run, ms);
      timer?.unref?.();
      return timer;
    },
    rotationGraceMs = ROTATION_GRACE_MS,
    rotationIdleMs = ROTATION_IDLE_MS,
    log = { info() {}, warn() {}, problem() {} }
  } = {}) {
    if (!payloads || typeof payloads.status !== 'function') {
      throw new Error('the session manager needs the payload pipeline');
    }
    if (!browser || typeof browser.open !== 'function') {
      throw new Error('the session manager needs the browser manager');
    }
    if (typeof bridge !== 'function') throw new Error('the session manager needs the payload bridge factory');
    if (!proxy || typeof proxy.connection !== 'function') {
      throw new Error('the session manager needs the proxy manager');
    }

    this.#payloads = payloads;
    this.#auth = auth;
    this.#proxy = proxy;
    this.#browser = browser;
    this.#bridge = bridge;
    this.#data = data;
    this.#localProfileExists = localProfileExists;
    this.#variablesFor = variablesFor;
    this.#settings = settings;
    this.#defaultTarget = defaultTarget;
    this.#browserSettings = browserSettings;
    this.#manifestTargets = manifestTargets;
    this.#supported = supported;
    this.#now = now;
    this.#schedule = typeof schedule === 'function' ? schedule : (run, ms) => setTimeout(run, ms);
    this.#rotationGraceMs = Number.isFinite(rotationGraceMs) ? Math.max(0, rotationGraceMs) : ROTATION_GRACE_MS;
    this.#rotationIdleMs = Number.isFinite(rotationIdleMs) ? Math.max(0, rotationIdleMs) : ROTATION_IDLE_MS;
    this.#log = log;
    this.#generation = `GEN-${this.#now().getTime().toString(36)}`;

    // THE OBSERVER. One per registry, so a session's transition, a proxy change and a browser state
    // reach every surface through the same subscription — a surface is TOLD rather than re-reading the
    // collection on a timer.
    this.#observer = createSessionObserver({
      onError: (error) => this.#log.problem('session', { step: 'observer', message: error?.message ?? String(error) })
    });

    // A BROWSER DOES NOT SURVIVE A PROCESS RESTART: every session left OPEN is closed once, with the
    // reason, so the list never claims a session is running when it is not. The profile DIRECTORIES are
    // untouched — and any lock a killed Chrome left behind is released before the next launch needs it.
    store.closeAbandoned({ at: this.#iso() });
    try {
      this.#browser.reconcile({ sessionIds: store.list().map((row) => row.id) });
    } catch (error) {
      this.#log.problem('session', { step: 'browser-reconcile', message: error?.message ?? String(error) });
    }
  }


  get generation() {
    return this.#generation;
  }

  /** The observer every surface subscribes to (see `./observer.js`). */
  get observer() {
    return this.#observer;
  }

  /** Listens to every session change. Returns the unsubscribe function — the caller owns the cleanup. */
  subscribe(listener) {
    return this.#observer.subscribe(listener);
  }

  /** Announces one change. A session publishes its own; the registry publishes creation and deletion. */
  #emit(type, session = null, extra = {}) {
    this.#observer.publish({
      type,
      ...(session ? { sessionId: session.id, session: session.status() } : {}),
      ...extra
    });
  }

  /** Every live session, oldest first. */
  list() {
    return [...this.#sessions.values()];
  }

  /** One session, or null. */
  get(id) {
    return this.#sessions.get(String(id ?? '')) ?? null;
  }

  /** The session that owns one page key, or null. */
  byTab(tabId) {
    return this.#byTab.get(tabId) ?? null;
  }

  /**
   * Applies ONE progress notification to the session it belongs to.
   *
   * THE CONTEXT IS THE AUTHORIZATION. The session id comes from the trusted context the bridge built —
   * the document's own call, resolved by the local server — never from a field the page chose. The
   * session must be OPEN (or starting: the payload runs while the start is still in flight), because a
   * run that is not running cannot be progressing. When the notification names an execution and the
   * session knows its runs, the execution must be one of them; a stale run is refused instead of
   * overwriting a live bar.
   *
   * `data` is normalized by `progress.js`: no closed vocabulary for banner words, every field optional,
   * malformed fields dropped. The payload's `success`/`fail`/`skip` status is recorded as a STEP OUTCOME
   * at `current`, and a `stop`/`stopped` status skips the remaining steps and finishes the display. The
   * merged record is stored on the session and persisted with its row.
   *
   * @param {{sessionId: string, executionId?: string|null, data?: unknown}} input
   */
  progress({ sessionId = null, executionId = null, data = null } = {}) {
    const session = this.get(sessionId);
    if (!session) {
      return refusal('session_unknown', 'this client holds no session with that id', { sessionId: sessionId ?? null });
    }
    const starting = session.transition === 'starting';
    if (!session.isOpen && !starting) {
      /**
       * A CONFIRMED APPOINTMENT IS STILL ACCEPTED WHEN THE RUN IS NOT.
       *
       * The step stream belongs to a live run, so it is refused here exactly as before. The APPOINTMENT does not: it
       * is a fact about the authenticated account, and the report that carries it can arrive a moment after the run
       * finished — a member the main session's completion stopped, a page that resumed, a booking the portal
       * confirmed late. Dropping it is what left a main session's card saying "not reported" for an appointment that
       * really existed, so the appointment alone is recorded (through the record's own merge rules) and the step
       * report is still refused by name.
       */
      const late = normalizeAppointment(data);
      if (late.ok === true) {
        const recorded = session.recordAppointment(late.report);
        if (recorded?.ok === true) {
          return {
            ...recorded,
            ignored: 'session_not_open',
            message: 'the session is not open, so only its appointment record was accepted'
          };
        }
        return recorded;
      }
      // A START IS THE RUN'S FIRST MOMENT: the payload runs while the start request is still in flight,
      // so progress that arrives then belongs to this session and is accepted. Anything else — IDLE,
      // STOP, a failed start — is refused rather than displayed as live work.
      return refusal('session_not_open', 'the session is not open, so progress is not accepted');
    }


    const runId = typeof executionId === 'string' && executionId.trim() ? executionId.trim() : null;
    const status = session.status();
    // THE LIVE RUN FIRST. `runs.sessions` is a bounded history (the newest ten RUNS of the whole
    // client), so a busy installation could push this session's own run out of it; the frame's active
    // run is not bounded, and it is the execution a payload actually reports progress from.
    const active = this.activeFor({ tabId: status.tabId, frameId: 0 });
    const known = [
      active?.executionId ?? null,
      ...(status.runs?.sessions ?? []).map((entry) => entry.executionId ?? null)
    ].filter((id) => typeof id === 'string' && id);
    // THE RUN THE SERVER MINTED IS ADOPTED WHEN THE START RETURNS, so during `starting` the new
    // execution is not in the history yet: the id is accepted then (it came from this start's own context)
    // and validated normally once the session is OPEN.
    if (runId && !starting && known.length > 0 && !known.includes(runId)) {
      return refusal('execution_unknown', 'that execution does not belong to this session', { executionId: runId });
    }

    const normalized = normalizeProgress(data);
    if (normalized.ok !== true) return normalized;

    /**
     * THE APPOINTMENT'S OWN FIELDS TRAVEL ON THE SAME EVENT.
     *
     * A payload reports the proxy it used for a successful booking on its progress stream (the existing carrier),
     * so the local server reads them here with their OWN rules (`session/appointment.js`) and hands the result to
     * the session that owns the document. The appointment is not a step: a malformed one is answered as a refusal
     * BESIDE the accepted progress, so a bad result word never costs the step report the operator is reading.
     */
    const appointment = normalizeAppointment(data);
    const result = session.setProgress(normalized.progress, {
      executionId: runId,
      appointment: appointment.ok === true ? appointment.report : null
    });
    if (appointment.ok !== true && appointment.error !== 'no_appointment') {
      return { ...result, appointment: { ok: false, error: appointment.error, message: appointment.message } };
    }
    return result;
  }


  /**
   * Creates a session. It does NOT open a browser: a session is configured first and started when the
   * operator (or the API) asks, so creating one cannot open a window by surprise. What it DOES do is
   * establish the session's own persistent browser profile directory — the home its cookies will live in.
   */
  create({
    mode = null,
    proxyId = undefined,
    label = '',
    payloadId = null,
    profileId = null,
    localProfileId = null,
    /** THE PARENT CONTAINER this session belongs to, or null when it stands alone. */
    groupId = null
  } = {}) {
    const settings = this.#settings();
    const wantedMode = mode ?? settings.defaultMode;
    if (!store.SESSION_MODES.includes(wantedMode)) {
      return refusal('invalid_mode', 'a session mode is "headful" or "headless"');
    }

    // The CONTRACT profile: this client is authorized for exactly one, and a session must say which
    // it runs as. A requested profile that is not the authorized one is refused.
    const accountProfile = readAccount()?.profileId ?? null;
    if (profileId !== null && accountProfile !== null && profileId !== accountProfile) {
      return refusal('profile_not_active', 'that profile is not the one this client is signed in as');
    }
    const sessionProfile = profileId ?? accountProfile;

    // The LOCAL profile decides which declared-variable values the payload reads, and whose mailbox it
    // may read. Explicit, and refused when it names nothing.
    let sessionLocalProfile = null;
    if (localProfileId !== null && localProfileId !== undefined) {
      if (typeof localProfileId !== 'string' || !localProfileId.trim()) {
        return refusal('invalid_profile', 'a local profile id must be a non-empty string, or null');
      }
      if (this.#localProfileExists(localProfileId) !== true) {
        return refusal('profile_not_found', 'that local profile does not exist');
      }
      sessionLocalProfile = localProfileId;
    }

    // The proxy: an explicit id wins, `null` means none, `undefined` means "not chosen yet".
    const selection = proxyId === undefined ? null : proxyId;
    if (selection && !this.#proxy.connection(selection)) {
      return refusal('proxy_not_found', 'that proxy is not configured');
    }

    const tabId = this.#nextTabId;
    this.#nextTabId += 1;

    // THE SESSION'S OWN BROWSER PROFILE IS ESTABLISHED HERE — before anything can start, so a session
    // always has the directory its browser data will live in, and a refusal below leaves nothing behind.
    const sessionId = store.newSessionId();
    const prepared = this.#browser.createProfile(sessionId);
    if (prepared.ok !== true) return prepared;

    const built = this.#build({
      sessionId,
      tabId,
      mode: wantedMode,
      label,
      payloadId,
      record: {
        profileId: sessionProfile,
        localProfileId: sessionLocalProfile,
        // A GROUP ID IS NOT TRUSTED FROM THE CALLER ALONE: only a batch creation passes one, and the row it
        // names exists by the time a child is built, so a session can never claim a parent that is not there.
        groupId: typeof groupId === 'string' && store.getGroup(groupId) ? groupId : null
      }
    });
    if (built.ok !== true) {
      // A profile directory whose session could not be built is discarded: it names a session that
      // does not exist, and leaving it would be an orphan no surface could explain.
      this.#browser.discardProfile(sessionId);
      return built;
    }

    if (selection) built.session.selectProxy(selection);

    this.#register(built.session);
    this.#emit(OBSERVED.created, built.session);
    this.#log.info('session', {
      step: 'created',
      sessionId: built.session.id,
      mode: wantedMode,
      tabId,
      profileDir: prepared.dir ?? null
    });
    return { ok: true, session: built.session.status() };
  }

  /**
   * CREATES A BATCH OF SESSIONS FOR A PROFILE — one, or several under one parent container.
   *
   * This is ORCHESTRATION over the existing `create()`, never a second creation path: the same method, the
   * same ids, the same persistence, observers, SSE events and lifecycle are used for every child. What is
   * added is the BATCH: how many sessions the operator asked for, whether each of them gets its own proxy,
   * and the parent row that keeps them together.
   *
   * THE PARENT IS A MANAGEMENT ROW AND NOTHING ELSE. It owns no browser, no proxy and no run; every session
   * it holds is a full session in its own right, with its own Chrome profile directory, its own egress and
   * its own lifecycle. `count: 1` (the default, and what every existing caller sends) creates exactly the
   * standalone session it always did — no parent row — so nothing about the single-session path changes.
   *
   * PROXIES ARE ALL-OR-NOTHING. With `includeProxy`, the WHOLE batch of proxies is reserved atomically
   * before a single session is built: too few is a structured `insufficient_proxies` refusal carrying the
   * requested and available counts, and NOTHING is created — no parent, no child, no reservation.
   *
   * A FAILURE PART-WAY THROUGH ROLLS BACK. Every child created so far is removed through the normal
   * `remove()` (which stops it, deletes its profile directory, releases its proxy and deletes its row), the
   * parent row goes, and any leftover owner-level reservation is released — so a failed creation leaves the
   * database and the proxy pool exactly as they were, and the answer still says which child failed and why.
   *
   * ONE CREATION AT A TIME. A second, concurrent creation is refused (`creation_in_progress`) rather than
   * racing the first for the same proxies: a double submission must not build two batches.
   *
   * @param {object} input
   * @param {string} [input.label] - optional; applied to every session it creates
   * @param {string} input.localProfileId - the required local profile
   * @param {boolean} [input.includeProxy] - when true, ONE DISTINCT proxy is reserved per session
   * @param {string|null} [input.mode] - `headful` | `headless`; omitted means `headless`
   * @param {string|null} [input.proxyId] - an EXACT proxy for a SINGLE session, or null for none
   * @param {number} [input.count] - how many sessions to create; any safe positive integer
   */
  async createFromProfile({
    label = '',
    localProfileId = null,
    includeProxy = DEFAULT_INCLUDE_PROXY,
    mode = DEFAULT_MODE,
    proxyId = undefined,
    count = 1
  } = {}) {
    const profileId = typeof localProfileId === 'string' && localProfileId.trim() ? localProfileId.trim() : null;
    if (!profileId) {
      return refusal('profile_required', 'Select a profile before creating a session.', { field: 'localProfileId' });
    }

    /**
     * ---- HOW MANY SESSIONS. THERE IS NO APPLICATION MAXIMUM.
     *
     * The count is the operator's, and it stays theirs: it is never clamped, never rounded and never silently
     * reduced. What is enforced is that it is a REAL count — a safe, positive whole number — because a fraction, a
     * negative, a string or a number beyond `Number.MAX_SAFE_INTEGER` is not a request this server can honour.
     *
     * The resource question is answered where the resources are: the batch's proxies are reserved ATOMICALLY
     * (`insufficient_proxies` with the requested/available numbers, nothing created), every failure part-way rolls
     * back to nothing, and a second submission is refused (`creation_in_progress`). No second ceiling is invented
     * here to stand in for that.
     */
    const requested = count === null || count === undefined || count === '' ? 1 : Number(count);
    if (!Number.isSafeInteger(requested) || requested < 1) {
      return refusal('invalid_count', 'A session count must be a whole number of 1 or more.', {
        field: 'count',
        requested: Number.isFinite(requested) ? requested : null
      });
    }

    // AN EXPLICIT CHOICE WINS. `undefined` means the caller said nothing about the proxy, and only then is
    // `includeProxy` consulted; `null` is the caller saying "no proxy", which is a decision, not an absence.
    const explicitProxy = typeof proxyId === 'string' && proxyId.trim() ? proxyId.trim() : null;
    // ONE PROXY IS ONE EGRESS, so an exact proxy can only ever be given to ONE session: a batch asking for
    // both is refused rather than silently sharing an address across children.
    if (explicitProxy && requested > 1) {
      return refusal(
        'invalid_count',
        'An exact proxy can only be given to a single session; include proxies instead so each session gets its own.',
        { field: 'proxyId', requested }
      );
    }
    if (explicitProxy && !this.#proxy.connection(explicitProxy)) {
      return refusal('proxy_not_found', 'The selected proxy is not configured.', {
        field: 'proxyId',
        proxyId: explicitProxy
      });
    }
    if (explicitProxy) {
      // A proxy another session is holding right now is refused HERE, with that reason, instead of failing
      // later inside `selectProxy()` after the session was already built.
      const reserved = (this.#proxy.owners?.() ?? []).find((entry) => entry.proxyId === explicitProxy);
      if (reserved && reserved.ownerKey !== profileId) {
        return refusal('proxy_reserved', 'That proxy is already in use by another profile.', {
          field: 'proxyId',
          proxyId: explicitProxy
        });
      }
    }
    if (!this.#localProfileExists(profileId)) {
      return refusal('profile_not_found', 'That profile does not exist.', { field: 'localProfileId' });
    }

    // ---- THE DUPLICATE-SUBMISSION GUARD, taken BEFORE the first await. --------------------------------
    if (this.#creating === true) {
      return refusal('creation_in_progress', 'Another creation is already running; wait for it to finish.', {
        requested
      });
    }
    this.#creating = true;
    try {
      return await this.#createBatch({
        label,
        profileId,
        mode,
        requested,
        includeProxy: includeProxy === true && !explicitProxy,
        explicitProxy
      });
    } finally {
      this.#creating = false;
    }
  }

  /**
   * The body of one creation, run under the creation lock.
   *
   * It reserves the proxies it needs FIRST (atomically), then builds the parent (when there is more than one
   * child), then the children — and rolls the whole thing back if any step fails, so a batch is never left
   * half-made.
   */
  async #createBatch({ label, profileId, mode, requested, includeProxy, explicitProxy }) {
    const chosen = [];
    /** The batch reservation: `{ records }` on success, released for whatever no child claims. */
    let batch = { ok: true, records: [] };

    if (explicitProxy) {
      chosen.push(this.#proxy.connection(explicitProxy));
    } else if (includeProxy) {
      // ATOMIC, AND THE SERVER'S DECISION: the proxy component looks at what is stored, enabled and NOT
      // reserved, and either hands over exactly `requested` DISTINCT proxies or hands over nothing.
      batch =
        typeof this.#proxy.reserveBatch === 'function'
          ? this.#proxy.reserveBatch({ ownerKey: profileId, count: requested })
          : { ok: false, error: 'proxy_unavailable', message: 'this client cannot reserve proxies' };
      if (batch.ok !== true) {
        this.#log.problem('session', {
          step: 'created-from-profile-refused',
          profileId,
          reason: batch.error,
          requested,
          available: batch.available ?? null
        });
        return {
          ok: false,
          error: batch.error ?? 'insufficient_proxies',
          message: batch.message ?? 'Not enough proxies are available for that many sessions.',
          profileId,
          requested,
          available: batch.available ?? 0,
          created: 0,
          results: []
        };
      }
      chosen.push(...(batch.records ?? []));
    }

    // ---- THE PARENT. Only a real batch gets one; a single session stays exactly what it always was. ----
    const groupId = requested > 1 ? store.newGroupId() : null;
    if (groupId) {
      const at = this.#iso();
      store.saveGroup({
        id: groupId,
        label,
        mode: mode ?? DEFAULT_MODE,
        localProfileId: profileId,
        includeProxy: includeProxy === true,
        createdAt: at,
        updatedAt: at
      });
    }
    const results = [];
    const created = [];
    const reserved = (batch.records ?? []).map((record) => record.id);
    const takenProxyIds = [];

    try {
      for (let index = 0; index < requested; index += 1) {
        const wantedProxy = chosen[index] ?? null;
        // THE VISIBILITY TRAVELS WITH THE CREATION: `create()` validates it in the store's vocabulary and the
        // session keeps it, so the card can report what the browser will do at its next start.
        const answer = this.create({
          label,
          localProfileId: profileId,
          proxyId: wantedProxy ? wantedProxy.id : null,
          mode,
          groupId
        });
        if (answer.ok !== true) throw new BatchFailure(index, answer.error, answer.message);

        const session = this.get(answer.session?.id);
        if (!session) throw new BatchFailure(index, 'creation_failed', 'The session could not be built.');

        // The claim inside `create()` is the proxy component's, and it may have been taken since the batch
        // reservation: a session without the proxy it was promised is a failure, not a direct session.
        if (wantedProxy && session.proxyId !== wantedProxy.id) {
          throw new BatchFailure(index, 'proxy_lost', 'The proxy could not be reserved for the session.');
        }

        if (wantedProxy) takenProxyIds.push(wantedProxy.id);
        created.push(session);
        results.push({ index, sessionId: session.id, ok: true, error: null, message: null });

        // THE GROUP'S HISTORY GROWS WITH ITS CHILDREN: the egress a child was created on is spent for the whole
        // group, so no sibling — and no later rotation — can be handed it. It is a row, so a restart keeps it.
        if (groupId && wantedProxy) {
          store.recordGroupProxy(groupId, wantedProxy.id, { sessionId: session.id, at: this.#iso() });
        }
      }
    } catch (error) {
      return await this.#rollbackBatch({
        error,
        created,
        results,
        groupId,
        reserved,
        takenProxyIds,
        profileId,
        requested
      });
    }

    const group = groupId ? store.getGroup(groupId) : null;
    if (groupId) {
      // A PARENT'S SNAPSHOT IS DERIVED, never stored: it is announced with its children in place, so a
      // surface that missed the creation answer still learns the grouping from the stream.
      this.#emit(OBSERVED.group, null, { groupId, group: this.groupStatus(groupId) });
    }

    this.#log.info('session', {
      step: 'created-from-profile',
      profileId,
      count: created.length,
      groupId,
      proxyIds: chosen.map((record) => record.id)
    });

    return {
      ok: true,
      count: created.length,
      created: created.map((session) => session.status()),
      group,
      profileId,
      proxyIds: chosen.map((record) => record.id)
    };
  }

  /**
   * UNDOES A CREATION THAT COULD NOT FINISH — all of it, in the order that leaves nothing behind.
   *
   * Each child is removed through the normal `remove()` (stop, delete its Chrome profile, release its proxy,
   * delete its row), the parent row goes, and any owner-level reservation no child ever claimed is released.
   * The answer reports what the attempt did (`results`) and the step that failed (`failedAt`), which is what
   * a surface shows: the truth about the attempt, and the fact that NOTHING was kept.
   */
  async #rollbackBatch({ error, created, results, groupId, reserved, takenProxyIds, profileId, requested }) {
    const failure =
      error instanceof BatchFailure
        ? error
        : new BatchFailure(
            created.length,
            error?.error ?? 'creation_failed',
            error?.message ?? 'The session could not be created.'
          );

    results.push({
      index: failure.index,
      sessionId: null,
      ok: false,
      error: failure.error,
      message: failure.message
    });

    for (const session of created) {
      try {
        await this.remove(session.id, { reason: 'creation_failed' });
      } catch (removalError) {
        this.#log.problem('session', {
          step: 'rollback-failed',
          sessionId: session.id,
          message: String(removalError?.message ?? removalError).slice(0, 160)
        });
      }
    }
    if (groupId) store.removeGroup(groupId);
    // ...and the Organizer ledger of a main session that never came to be goes with it.
    if (groupId) this.#releaseOrganizer(groupId);
    // Release whatever of the batch no child ever claimed (a child's own proxy went with its removal).
    const leftovers = reserved.filter((id) => !takenProxyIds.includes(id));
    if (leftovers.length > 0) this.#proxy.releaseBatch?.(leftovers, profileId);

    this.#log.problem('session', {
      step: 'created-from-profile-failed',
      profileId,
      requested,
      created: created.length,
      reason: failure.error
    });
    if (groupId) this.#emit(OBSERVED.group, null, { groupId, group: null, removed: true });

    return {
      ok: false,
      error: failure.error,
      message: `${failure.message ?? 'The session could not be created.'} Nothing was created.`,
      profileId,
      requested,
      created: 0,
      rolledBack: true,
      failedAt: { index: failure.index, error: failure.error, message: failure.message },
      results
    };
  }

  /** Builds one session object plus its browser runtime and run coordinator. */
  #build({ sessionId, tabId, mode, label, payloadId, record = {} }) {
    /** Assigned below; the runtime's closures read it at CALL time, never at build time. */
    let session = null;

    const runtime = createBrowserRuntime({
      payloads: this.#payloads,
      browser: this.#browser,
      bridge: (input) =>
        this.#bridge({
          ...input,
          // THE SESSION ID IS THE TRUSTED ONE: the bridge serves the session it was built for, and a
          // document cannot name another.
          sessionId: session?.id ?? null
        }),
      mode,
      startingTabId: tabId,
      sessionId: () => session?.id ?? null,
      // THE SESSION'S PROXY IS READ AT CALL TIME, so a selection made after the session was built is
      // the one the next launch applies.
      proxyConnection: () => (session?.proxyId ? this.#proxy.connection(session.proxyId) : null),
      /**
       * THE SELECTION, SEPARATE FROM ITS RESOLUTION. `proxyConnection` answers `null` for two different facts — no
       * proxy, and a proxy that is gone — and the runtime needs to tell them apart: the first runs direct (by
       * contract), the second must refuse the launch instead of dialling direct behind a card that names a proxy.
       */
      proxySelection: () => session?.proxyId ?? null,
      // THE ACTIVE MANIFEST'S OWN PAGES, read at CALL time: a navigation that arrives after a payload
      // update must be decided against the manifest that is active NOW.
      targets: () => this.#manifestTargets(),
      settings: () => {
        const current = this.#browserSettings();
        return {
          payloadTimeoutMs: current.payloadTimeoutMs,
          navigationTimeoutMs: current.navigationTimeoutMs
        };
      },
      now: this.#now,
      log: this.#log
    });

    /** THE SOCKET LANE IS GONE: the browser is this process's own, not a remote instance's. */
    const controls = createSessionController({
      payloads: this.#payloads,
      runtime,
      auth: this.#auth,
      proxy: this.#proxy,
      supported: this.#supported,
      // THE FRAME KEY IS THE SESSION'S PAGE KEY, here and in `pageNavigation()`: a run is recorded
      // under the key a payload's own request names, never under a Chrome tab id.
      startingTabId: tabId,
      now: this.#now,
      log: this.#log
    });

    try {
      session = new AutomationSession({
        id: sessionId,
        tabId,
        mode,
        label,
        browser: runtime,
        controls,
        proxy: this.#proxy,
        data: this.#data,
        payloadId,
        profileId: record.profileId ?? null,
        localProfileId: record.localProfileId ?? null,
        // THE PARENT SURVIVES A RESTART: a resumed session is the child of the group it was created under.
        groupId: record.groupId ?? null,
        // The row's own timestamps: a resumed session keeps the creation and start times it already had.
        createdAt: record.createdAt ?? null,
        startedAt: record.startedAt ?? null,
        // ...and the progress record it already reported, restored so the card renders the same state.
        progress: record.progress ?? null,
        // ...and any cooldown the site imposed, so a restart does not turn a wait into a fresh attempt.
        blockedUntil: record.blockedUntil ?? null,
        // ...and the appointment proxy it already reported: the egress that created the account's appointment
        // survives a restart exactly as the progress record does.
        appointment: record.appointment ?? null,

        defaultTarget: this.#defaultTarget,
        /**
         * THE GROUP RULE'S ONE INPUT. The session reports a completed workflow; the registry decides what that
         * means for the group (claim the winner, stop the siblings). The session never touches the group.
         */
        onCompleted: (notice) => this.#onChildCompleted(notice),
        /** A child's progress moved: the main session's own aggregate is recomputed from it. */
        onProgress: (notice) => this.#onChildProgress(notice),
        /**
         * A CHILD'S APPOINTMENT BECAME A SUCCESS: the main session remembers WHICH member session did it, per
         * authenticated account, so the card can open that exact session long after the group finished.
         */
        onAppointment: (notice) => this.#onChildAppointment(notice),
        observer: this.#observer,
        now: this.#now,
        log: this.#log
      });
    } catch (error) {
      this.#log.problem('session', {
        step: 'build-failed',
        message: String(error?.message ?? error).slice(0, 160)
      });
      return refusal('session_create_failed', 'the session could not be created');
    }

    return { ok: true, session };
  }

  /** Registers a built session in both indexes. */
  #register(session) {
    this.#sessions.set(session.id, session);
    this.#byTab.set(session.tabId, session);
  }

  /**
   * Starts one session at `url` (or at the configured target) — through the ONE stable start path.
   *
   * There is nothing to "reach" any more: the browser belongs to this process and to this session, so a
   * start is exactly `session.start()`, and everything downstream (proxy application, the runtime's
   * open, the injection, the observer, the persisted row) is the path it always was.
   *
   * A GROUP THAT IS ALREADY DECIDED STARTS NOTHING NEW. When one of a parent's children has completed the
   * workflow, the group is over: a sibling that is asked to start (by the parent's Start, or individually) is
   * refused by name, which is what stops the losing browsers from being brought back up behind the winner.
   */
  async start(id, { url = null } = {}) {
    let session = this.get(id);
    const known = session?.groupId ?? store.get(id)?.groupId ?? null;
    /**
     * NOTHING IS STARTED INSIDE A GROUP THAT IS BEING STOPPED.
     *
     * A parent's Stop cancels the children it can see; a child whose start had not reached its first checkpoint
     * is not one of them yet, and letting it through would open a browser seconds after the operator said no —
     * the exact race that made a group look unstoppable. It is refused by name instead, so the answer says why.
     */
    if (known && this.#groupStops.has(known)) {
      return refusal('group_stopping', 'this group is being stopped, so nothing may be started in it', {
        sessionId: String(id),
        groupId: known
      });
    }
    if (known) {
      const winner = store.groupWinner(known);
      if (winner && winner.sessionId !== String(id)) {
        return refusal('group_completed', 'another session of this group has already completed the workflow', {
          sessionId: String(id),
          groupId: known,
          winnerSessionId: winner.sessionId
        });
      }
    }

    if (!session) {
      const resumed = this.#resume(id);
      if (resumed.ok !== true) return resumed;
      session = resumed.session;
    }
    const started = await session.start({ url });
    // A MEMBER THAT REOPENED IS A NEW RUN: the team resets its authentication and releases anything the
    // previous execution still held. A group without a plan is untouched.
    if (started?.ok === true && known) {
      this.#teamSync(known);
      /**
       * AND THE PASS RUNS NOW: a member that opened AFTER the plan was declared still has to be handed its own
       * AUTH assignment, and the scheduler is the only thing that creates one. Without this kick a late joiner
       * would sit at its gate until some other member happened to report.
       */
      this.#teamKick(known);
    }
    return started;
  }

  /**
   * Rebuilds ONE stopped session from its record.
   *
   * Everything that belongs to the session is restored from the row: its id, its profile, its local
   * profile and its proxy selection. Everything that belongs to the PROCESS is new: the page key, the
   * runtime and the run coordinator. The browser's PROFILE DIRECTORY belongs to the session, so the
   * browser this rebuild launches is the same one the session used before.
   */
  #resume(id) {
    const key = String(id ?? '');
    const row = store.get(key);
    if (!row) return refusal('unknown_session', 'that session does not exist');

    const tabId = this.#nextTabId;
    this.#nextTabId += 1;

    const built = this.#build({
      sessionId: key,
      tabId,
      mode: row.mode,
      label: row.label,
      payloadId: row.payloadId ?? null,
      record: row
    });
    if (built.ok !== true) return built;

    /**
     * THE RECORDED EGRESS IS RESTORED, AND IT IS NOT ALLOWED TO VANISH QUIETLY.
     *
     * `selectProxy` reserves and refuses; a refused selection used to be IGNORED here, which left the rebuilt
     * session with no proxy at all — so its next start dialled DIRECT while its card named an address. Two
     * different situations, answered differently:
     *
     *   - the row cannot be resolved (deleted, replaced by an import): the ID IS KEPT (`restoreProxy`), so the
     *     next start refuses by name (`proxy_unresolved`, `proxy_unavailable`) and the operator can point the
     *     session at another proxy instead of silently losing its egress;
     *   - the row exists but cannot be taken (another profile holds it): the resume is REFUSED with that reason,
     *     because starting there would share one egress between two profiles.
     */
    if (row.proxyId) {
      const selected = built.session.selectProxy(row.proxyId);
      if (selected.ok !== true) {
        const exists = Boolean(this.#proxy.connection(row.proxyId));
        if (exists) return { ...selected, sessionId: key };
        built.session.restoreProxy(row.proxyId);
        this.#log.problem('session', {
          step: 'resume-proxy-unresolved',
          sessionId: key,
          proxyId: row.proxyId,
          code: selected.error ?? null
        });
      }
    }

    this.#register(built.session);
    this.#log.info('session', { step: 'resumed', sessionId: key, tabId });
    return { ok: true, session: built.session, resumed: true };
  }


  /** Navigates one session: records the url the next PAYLOAD command opens. */
  navigate(id, url) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return session.navigate(url);
  }

  /**
   * ROTATES ONE SESSION'S PROXY TO THE NEXT AVAILABLE ONE — LIVE, WHILE THE BROWSER KEEPS RUNNING.
   *
   * The payload's `actions / proxy / rotation` event and any local caller take this ONE path:
   *
   *   1. the PROXY COMPONENT chooses (`nextFor`) — this method never invents an egress, and the proxies the
   *      session has ALREADY run through are excluded, so every ask walks the pool without repeating one.
   *      The proxies another SESSION of this profile currently holds are skipped as well, because two
   *      browsers on one address is what a per-address limit punishes;
   *   2. the session SELECTS it, which reserves it for the session's profile and records it as spent;
   *   3. the session APPLIES it — and a browser that is running applies it FOR REAL: every launch is pointed at
   *      the session's own egress relay (`browser/relay.js`), so the apply is a swap of the relay's upstream,
   *      and the tunnels opened on the OLD one are drained. That drain is not a detail: a browser POOLS its
   *      connections, so a swap that left them open would have the asking document leave through the egress it
   *      was just refused on until Chrome felt like closing that socket. NOTHING IS STOPPED, RESTARTED OR
   *      RELAUNCHED: the document that asked keeps running, and a HEADFUL WINDOW STAYS OPEN exactly like a
   *      headless process stays up. The answer is `restart: 'live'`, `resume: 'none'`;
   *   4. a session that is NOT running is rotated without being started: the new proxy is the session's from
   *      that moment and the operator's next start dials it (`appliesTo: 'next_start'`);
   *   5. A RUNNING BROWSER WHOSE EGRESS COULD NOT BE MOVED (a context from an older wiring, a relay that is
   *      gone) is STOPPED AND STARTED AGAIN ON THE SAME PERSISTENT PROFILE. Playwright cannot give a running
   *      context another proxy, so the only way to make the rotation real is the one the operator asked for —
   *      the same directory (so cookies, storage and the reservation survive) with the new proxy as a launch
   *      option. The answer is returned FIRST, because the caller is usually the document this relaunch
   *      destroys, and it says `restart: 'scheduled'`, `resume: 'document_start'`.
   *
   * NO PROXY LEFT MEANS NO SESSION — but the ROTATION does not stop it. When the pool is spent
   * (`proxy_exhausted`, or `no_available_proxy` for a child of a parent) or empty (`proxy_unavailable`) the ask
   * is REFUSED with `restart: 'none'`, `stopping: false` and the session KEEPS RUNNING on its current egress:
   * an egress that was refused is not a reason to close a browser, and only the operator (or the payload's own
   * choice) ends a run.
   *
   * ONE ROTATION PER SESSION AT A TIME: a second request in that window is refused with
   * `rotation_in_progress` instead of queueing a second move the first one would collide with.
   */
  async rotateProxy(id, { reason = null, requestedBy = 'payload' } = {}) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return this.#rotate(session, { reason, requestedBy });
  }

  /** The rotation a session has in flight (its proxy, the one it replaced, when), or null. */
  rotationOf(id) {
    const entry = this.#rotations.get(String(id ?? ''));
    return entry ? { ...entry } : null;
  }

  /**
   * THE EGRESS ROW of one session, for the operator's clipboard: `host:port:user:pass`.
   *
   * The session decides which proxy it really runs through (`appliedProxyId` first), and the proxy component
   * owns the record, so this is a name lookup rather than a second source of truth. The route that serves it
   * is the ONLY caller, and it is an owner-authenticated local route that answers `no-store`.
   */
  proxyRow(id) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return session.proxyRow();
  }

  /**
   * THE PROXY THAT CREATED ONE SESSION'S APPOINTMENT, for the operator's clipboard (the EXACT string).
   *
   * The session owns both facts this needs — the record and the egress the payload used — so the manager is a name
   * lookup, exactly like `proxyRow()`. The routes that serve it are the ONLY callers: the member session's own copy
   * control, and the main session's (which names the MEMBER that holds the account's appointment, never a
   * group-wide guess).
   */
  appointmentProxyRow(id) {
    const session = this.get(id);
    if (session) return session.appointmentProxyRow();

    /**
     * A CHILD THIS PROCESS HAS NOT LOADED — a session that was stopped before a restart. Its stored record is the
     * same authority, so the answer is built from the row rather than refused: a reloaded page must still be able
     * to copy the proxy that created the appointment it shows.
     */
    const row = store.get(id);
    if (!row) return refusal('unknown_session', 'that session does not exist');
    const record = row.appointment;
    if (!record || record.hasSuccess !== true || (!record.proxyId && !record.proxy)) {
      return refusal('no_appointment_proxy', 'no confirmed appointment proxy has been reported for this session');
    }
    return {
      ok: true,
      sessionId: row.id,
      groupId: row.groupId ?? null,
      proxyId: record.proxyId ?? null,
      proxy: record.proxy ?? record.proxyId ?? null,
      masked: appointmentView(record)?.proxy ?? null,
      appointment: record.appointment ?? null,
      account: record.account ?? null,
      result: record.result ?? null,
      usedAt: record.usedAt ?? null,
      updatedAt: record.updatedAt ?? null,
      stored: true
    };
  }

  /**
   * REGISTERS ONE dynamic action on a session's own card (`actions / ui / render`).
   *
   * The session is named by the TRUSTED context the caller supplies — the bridge's own binding for a
   * payload, the route's own id for a surface — never by a field an event carries.
   */
  registerAction(id, { id: actionId, label, disappear, executionId = null } = {}) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return session.registerAction({ id: actionId, label, disappear, executionId });
  }

  /** One registered action of one session, or null. */
  actionOf(id, actionId) {
    return this.get(id)?.actionOf(actionId) ?? null;
  }

  /** DELIVERS one operator click to the session that registered the action (`actions / ui / trigger`). */
  async triggerAction(id, { id: actionId, requestedBy = 'cpanel' } = {}) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return session.triggerAction({ id: actionId, requestedBy });
  }

  // ---- the organizer: one main session routes its children ------------------

  /**
   * ONE ORGANIZER REPORT, RECORDED UNDER THE CHILD'S OWNING MAIN SESSION.
   *
   * THE CHILD IS RESOLVED FROM THIS SERVER'S OWN RECORDS: the caller passes the session the bridge belongs to,
   * and the main session is that session's `groupId` — a row this registry already keeps. A session that
   * stands alone cannot report (`not_a_child_session`): it has no main session to route anything through, and
   * inventing one would be inventing a relationship the operator never created.
   *
   * WHAT IT RECORDS: the event, in arrival order, with the duplicate and staleness rules of the contract
   * (§6). WHAT IT NEVER DOES: it does not forward, broadcast or decide. A report is a statement.
   *
   * WITH A TEAM (a plan was declared, §14), the same event is ALSO the input to the team's coordination:
   *   - the `auth` step is every member's own gate (`authenticate`), never an assignment;
   *   - an ordinary step must belong to an OPEN assignment THIS member holds (`not_authenticated`,
   *     `no_assignment`, `assignment_closed`);
   *   - the step is attempt-scoped, so a retry is not stale while a late report inside one attempt is;
   *   - the answer carries the member's authentication, its assignment and the team view, and the scheduling
   *     pass runs AFTER the report was applied — newly eligible work is discovered by the report itself.
   *
   * @param {string} sessionId - the trusted emitting session (the bridge's own binding)
   * @param {{event: object, executionId?: string|null}} input - the validated standard event
   * @returns {Promise<object>} the main session's own record of the event, or a named refusal
   */
  async organizerReport(sessionId, { event = null, executionId = null } = {}) {
    const scope = this.#organizerScope(sessionId);
    if (scope.ok !== true) return scope;
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return refusal('invalid_event_data', 'an organizer report needs the event it is reporting');
    }

    const team = this.#teams.get(scope.mainSessionId) ?? null;
    const ledger = this.#organizerLedger(scope.mainSessionId);
    /** The step map's scope: one attempt of one step, so a retry never inherits a terminal state. */
    let scopeKey = null;
    let applied = null;

    if (team) {
      this.#teamSync(scope.mainSessionId);

      // A DUPLICATE IS NEVER APPLIED TWICE — not even once more to the team: a repeated `fail` would spend a
      // second retry budget, and a repeated `success` would close an attempt that no longer exists. The ledger
      // is asked first (it holds the `from|id` keys), the event is recorded as the duplicate it is, and the
      // team state the first arrival produced stands untouched.
      if (ledger.seen.has(`${event.from}|${event.id}`) === true) {
        const known = this.#record(ledger, event, { kind: 'report' });
        return {
          ok: true,
          mainSessionId: scope.mainSessionId,
          childId: scope.child.id,
          event: { ...event },
          accepted: known.accepted,
          duplicate: known.duplicate,
          stale: known.stale,
          position: known.position,
          step: known.step,
          previous: known.previous,
          children: this.#organizerRoster(scope.mainSessionId),
          auth: memberAuthView(team, scope.child.id),
          assignment: memberAssignmentView(team, scope.child.id),
          team: teamView(team, { at: this.#iso() }),
          at: this.#iso()
        };
      }

      // A REPORT FROM A NEW EXECUTION IS A NEW RUN: the previous document's authentication and assignment
      // are void before anything is applied, so a stale document can never mutate the current team.
      const member = memberOf(team, scope.child.id);
      const claim = typeof executionId === 'string' && executionId ? executionId : null;
      if (member && claim && member.executionId && member.executionId !== claim) {
        beginExecution(team, member.id, { executionId: claim, at: this.#iso() });
        this.#log.info('session', {
          step: 'organizer-new-execution',
          sessionId: member.id,
          mainSessionId: scope.mainSessionId,
          executionId: claim
        });
        /**
         * A NEW EXECUTION IS A NEW GATE, AND THE GATE IS AN ASSIGNMENT: the member must be handed one before it can
         * authenticate again, or a restarted document would wait for work the server never created. The tick runs
         * here — after the reset, before the event is applied — so a new document's first `auth` report has an
         * assignment to resolve against.
         */
        await this.#teamTick(scope.mainSessionId);
      }

      if (event.step === team.plan.auth) {
        // THE GATE IS AN ASSIGNMENT NOW: the report is resolved against the AUTH assignment this member holds, so
        // its `running`/`success`/`fail` is scoped to one attempt of one member — and a member that was never
        // handed its gate has nothing to report against (`auth_not_assigned`).
        applied = applyAuthReport(team, scope.child.id, event, { executionId: claim, at: this.#iso() });
        if (applied.ok !== true) return applied;
        scopeKey = '#auth';
      } else {
        const held = assignmentForStep(team, scope.child.id, event.step);
        if (held.assignment) scopeKey = `#${held.assignment.id}`;
        applied = applyWorkReport(team, scope.child.id, event, { at: this.#iso() });
        if (applied.ok !== true) return applied;
      }
    }

    const recorded = this.#record(ledger, event, { kind: 'report', scope: scopeKey });

    this.#log.info('session', {
      step: recorded.duplicate ? 'organizer-duplicate' : 'organizer-report',
      sessionId: scope.child.id,
      mainSessionId: scope.mainSessionId,
      eventId: event.id,
      stepName: event.step,
      status: event.status,
      target: event.target,
      stale: recorded.stale,
      position: recorded.position,
      executionId: executionId ?? null
    });

    // A DUPLICATE IS RECORDED, NEVER APPLIED TWICE: the ledger answers it with the first arrival's position,
    // and the team state it already produced stands as it is.
    if (team && recorded.duplicate !== true) {
      await this.#teamTick(scope.mainSessionId);
      /**
       * THE MAIN SESSION IS TOLD THE WORKFLOW MOVED. A report changes the team's own step records too (a retry, a
       * reassignment, a step that now needs a person), and a card that only heard about the CHILD would keep showing
       * the state of the previous attempt. `#onChildProgress` is the one emitter, and it is idempotent by fingerprint.
       */
      this.#onChildProgress({ groupId: scope.mainSessionId });
    }

    return {
      ok: true,
      mainSessionId: scope.mainSessionId,
      childId: scope.child.id,
      event: { ...event },
      accepted: recorded.accepted,
      duplicate: recorded.duplicate,
      stale: recorded.stale,
      position: recorded.position,
      step: recorded.step,
      previous: recorded.previous,
      children: this.#organizerRoster(scope.mainSessionId),
      auth: team ? memberAuthView(team, scope.child.id) : null,
      assignment: team ? memberAssignmentView(team, scope.child.id) : null,
      team: team ? teamView(team, { at: this.#iso() }) : null,
      at: this.#iso()
    };
  }

  /**
   * ONE DECISION, ROUTED FROM A MEMBER OF THE MAIN SESSION TO ONE OF ITS CHILDREN.
   *
   * BOTH ENDS ARE CHECKED AGAINST THE SAME MAIN SESSION, from this server's own records: the caller must be a
   * child of it, and the recipient must be a child of the SAME one (`cross_group_routing` otherwise — a
   * session of another main session, or a standalone session, is never reachable). A child therefore cannot
   * reach another child directly: it asks the server, the server resolves the relationship, and what leaves
   * the process is an envelope addressed to the recipient's own document.
   *
   * THE DELIVERY IS THE SESSION'S OWN (`deliverAction` → the runtime's delivery hook), recorded in the ledger
   * as a decision. A delivery that failed is NOT recorded, so the same id may be retried; a delivered one is
   * idempotent, so the same id is never delivered twice.
   *
   * @param {string} sessionId - the trusted emitting session (the initiator)
   * @param {{to: string, event: object, correlates?: string|null, requestedBy?: string}} input
   * @returns {Promise<object>} the delivery's outcome, or a named refusal
   */
  async organizerDecision(sessionId, { to, event = null, correlates = null, requestedBy = 'payload' } = {}) {
    const scope = this.#organizerScope(sessionId);
    if (scope.ok !== true) return scope;

    const team = this.#teams.get(scope.mainSessionId) ?? null;
    if (team && team.coordinatorId !== scope.child.id) {
      // A TEAM HAS ONE VOICE. Members report and receive assignments; only the coordinator — the member that
      // declared the plan, which speaks for the main session — may route an instruction to a sibling.
      return refusal(
        'not_coordinator',
        'only the team’s coordinator may route a decision inside a main session that declared a plan',
        { sessionId: scope.child.id, coordinator: team.coordinatorId, mainSessionId: scope.mainSessionId }
      );
    }

    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return refusal('invalid_event_data', 'an organizer decision needs the event it carries');
    }

    const recipient = typeof to === 'string' ? to.trim() : '';
    if (!recipient) return refusal('recipient_required', 'an organizer decision needs the child it is for');
    if (recipient === scope.child.id) {
      // NOT ROUTING, and not a delivery: a session that wants to change its own course already has the event
      // in its hand. Going through the server would make one document its own authority — the thing the main
      // session's routing exists to prevent.
      return refusal('self_routing', 'a member of a main session cannot route a decision to itself', {
        sessionId: scope.child.id
      });
    }

    const roster = this.#organizerRoster(scope.mainSessionId);
    if (roster.some((child) => child.id === recipient) !== true) {
      // IT IS NOT THIS MAIN SESSION'S CHILD. A session that exists SOMEWHERE is a cross-group attempt and is
      // named as one; an id that names nothing at all is simply unknown.
      const known = this.get(recipient) ?? store.get(recipient);
      return known
        ? refusal('cross_group_routing', 'that session belongs to another main session, so it is not this one’s to address', {
            sessionId: recipient,
            mainSessionId: scope.mainSessionId
          })
        : refusal('unknown_recipient', 'this client holds no session with that id', { sessionId: recipient });
    }

    const target = this.get(recipient);
    if (!target || target.isOpen !== true) {
      return refusal('session_not_open', 'the recipient is not running, so its payload cannot be reached', {
        sessionId: recipient,
        mainSessionId: scope.mainSessionId
      });
    }

    const ledger = this.#organizerLedger(scope.mainSessionId);
    const recorded = this.#record(ledger, event, { kind: 'decision' });
    if (recorded.duplicate) {
      return {
        ok: true,
        mainSessionId: scope.mainSessionId,
        childId: recipient,
        routedBy: scope.child.id,
        delivered: false,
        handled: false,
        responses: 0,
        duplicate: true,
        position: recorded.position,
        event: { ...event },
        correlates: correlates ?? null,
        at: this.#iso()
      };
    }

    const delivered = await target.deliverAction({
      lan: 'organizer',
      action: 'decision',
      data: { ...event },
      context: {
        mainSessionId: scope.mainSessionId,
        routedBy: scope.child.id,
        requestedBy,
        correlates: correlates ?? null,
        at: this.#iso()
      }
    });

    if (delivered?.ok !== true) {
      // NOT DELIVERED, NOT REMEMBERED: an id that never reached a document must stay usable, or a receiver
      // that raced a stop could never be retried.
      this.#forget(ledger, event);
      return refusal(delivered?.error ?? 'action_undelivered', delivered?.message ?? 'the decision did not reach the child', {
        sessionId: recipient,
        mainSessionId: scope.mainSessionId
      });
    }

    this.#log.info('session', {
      step: 'organizer-decision',
      sessionId: scope.child.id,
      mainSessionId: scope.mainSessionId,
      childId: recipient,
      eventId: event.id,
      stepName: event.step,
      status: event.status,
      target: event.target,
      position: recorded.position,
      handled: delivered.handled === true
    });

    return {
      ok: true,
      mainSessionId: scope.mainSessionId,
      childId: recipient,
      routedBy: scope.child.id,
      delivered: true,
      handled: delivered.handled === true,
      responses: delivered.responses ?? 0,
      duplicate: false,
      position: recorded.position,
      event: { ...event },
      correlates: correlates ?? null,
      at: this.#iso()
    };
  }

  /**
   * THE ONE MEMBER THE SERVER LETS DECLARE THIS MAIN SESSION'S PLAN, before any plan exists.
   *
   * THE ELECTION IS THE SERVER'S, and it is a fact of the roster — not of launch order, not of who reports first,
   * and never of anything the payload claims. The designated member is the FIRST OPEN CHILD of the main session,
   * in creation order; when none is open, the first child in creation order, so a group whose pages have not loaded
   * yet still has exactly one answer. Ordering is (`createdAt`, `id`): total, stable across restarts, and independent
   * of the registry's iteration order.
   *
   * WHY IT MATTERS: `plan` used to be first-come-first-served, so EVERY child offered the workflow and all but one
   * were refused `not_coordinator` — a refusal a member had to recognise as "not a failure". A child that got it
   * wrong killed its own run. With a designated member there is one offerer from the start, and the refusals that
   * remain are genuine (a member claiming a voice that is not its own).
   *
   * Once a plan exists this answer is unused: the plan's own `coordinatorId` is the authority, and every other
   * member is a member (§15).
   */
  #coordinatorOf(mainSessionId) {
    const key = String(mainSessionId ?? '');
    if (!key) return null;
    /**
     * CREATION ORDER IS THE STORED ROW ORDER (`created_at`, `rowid`) — the one order this server keeps for a
     * parent's children and the one a restart preserves. A live child and a stored one therefore take their places
     * by the SAME rule, which is why two children created in the same millisecond still have a fixed order.
     */
    const position = new Map(store.childrenOf(key).map((row, index) => [row.id, index]));
    const roster = this.#childrenOf(key)
      .filter((child) => child.state !== store.SESSION_STATES.removed && child.state !== 'removed')
      .sort((left, right) => {
        const lp = position.has(left.id) ? position.get(left.id) : Number.MAX_SAFE_INTEGER;
        const rp = position.has(right.id) ? position.get(right.id) : Number.MAX_SAFE_INTEGER;
        if (lp !== rp) return lp - rp;
        const at = String(left.createdAt ?? '');
        const bt = String(right.createdAt ?? '');
        if (at !== bt) return at < bt ? -1 : 1;
        return String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0;
      });
    const open = roster.find((child) => child.open === true);
    return (open ?? roster[0])?.id ?? null;
  }

  /**
   * THE TEAM'S PLAN — the payload declares the shared workflow ONCE, for the whole main session.
   *
   * THE DECLARER IS THE SERVER'S DESIGNATED COORDINATOR (`#coordinatorOf`): the designated member's offer is
   * accepted and recorded as the team's voice; an offer from anybody else is refused with `not_coordinator` and the
   * id of the member that speaks for the main session, so a member never mistakes itself for the coordinator and
   * never has to guess.
   *
   * THE PLAN CANNOT BE REWRITTEN. The same plan again from the coordinator is idempotent (`duplicate: true`); a
   * different one is refused with `plan_locked`, because a plan swapped mid-run would silently reinterpret every
   * assignment already delivered. The final objective and the shared workflow are the main session's, and a workflow
   * is declared before the team works, not negotiated while it does.
   *
   * The scheduling pass runs immediately, so a team whose members already authenticated starts working
   * without waiting for anything else.
   *
   * @param {string} sessionId - the trusted emitting session (the would-be coordinator)
   * @param {{plan: object, executionId?: string|null}} input
   * @returns {Promise<object>} the plan record, the team view and this member's assignment, or a refusal
   */
  async organizerPlan(sessionId, { plan = null, executionId = null } = {}) {
    const scope = this.#organizerScope(sessionId);
    if (scope.ok !== true) return scope;

    const parsed = normalizePlan(plan);
    if (parsed.ok !== true) return parsed;

    const existing = this.#teams.get(scope.mainSessionId) ?? null;
    if (existing) {
      if (existing.coordinatorId !== scope.child.id) {
        return refusal('not_coordinator', 'this main session’s plan was declared by another member', {
          sessionId: scope.child.id,
          coordinator: existing.coordinatorId,
          mainSessionId: scope.mainSessionId
        });
      }
      if (planSignature(existing.plan) !== planSignature(parsed.plan)) {
        return refusal('plan_locked', 'this main session’s plan is already declared, and a plan is not rewritten mid-run', {
          planId: existing.planId,
          mainSessionId: scope.mainSessionId
        });
      }

      this.#teamSync(scope.mainSessionId);
      await this.#teamTick(scope.mainSessionId);
      return {
        ok: true,
        duplicate: true,
        mainSessionId: scope.mainSessionId,
        planId: existing.planId,
        coordinator: existing.coordinatorId,
        childId: scope.child.id,
        plan: existing.plan,
        planDeclared: true,
        role: existing.coordinatorId === scope.child.id ? 'coordinator' : 'member',
        team: teamView(existing, { at: this.#iso() }),
        assignment: memberAssignmentView(existing, scope.child.id),
        waiting: waitingReason(existing),
        at: this.#iso()
      };
    }

    /**
     * THE FIRST DECLARATION BELONGS TO THE DESIGNATED MEMBER. Any other child is answered `not_coordinator` with
     * the id of the member that speaks for this main session — before a team exists, so nothing to synchronise.
     */
    const designated = this.#coordinatorOf(scope.mainSessionId);
    if (designated && designated !== scope.child.id) {
      this.#log.info('session', {
        step: 'organizer-plan-refused',
        sessionId: scope.child.id,
        mainSessionId: scope.mainSessionId,
        reason: 'not_coordinator',
        coordinator: designated
      });
      return refusal(
        'not_coordinator',
        'this main session’s workflow is declared by its coordinator, not by this member',
        { sessionId: scope.child.id, coordinator: designated, mainSessionId: scope.mainSessionId }
      );
    }

    const team = createTeam({
      mainSessionId: scope.mainSessionId,
      coordinatorId: scope.child.id,
      plan: parsed.plan,
      at: this.#iso()
    });
    this.#teams.set(scope.mainSessionId, team);
    this.#log.info('session', {
      step: 'organizer-plan',
      sessionId: scope.child.id,
      mainSessionId: scope.mainSessionId,
      planId: team.planId,
      steps: team.plan.steps.length,
      targets: team.plan.targets.length,
      executionId: executionId ?? null
    });

    this.#teamSync(scope.mainSessionId);
    await this.#teamTick(scope.mainSessionId);

    return {
      ok: true,
      duplicate: false,
      mainSessionId: scope.mainSessionId,
      planId: team.planId,
      coordinator: team.coordinatorId,
      childId: scope.child.id,
      plan: team.plan,
      planDeclared: true,
      role: 'coordinator',
      team: teamView(team, { at: this.#iso() }),
      assignment: memberAssignmentView(team, scope.child.id),
      waiting: waitingReason(team),
      at: this.#iso()
    };
  }

  /**
   * THE TEAM, AS ONE MEMBER MAY READ IT.
   *
   * A READ, and a reconciliation point: the roster is synchronised, assignments of members that closed are
   * released, and the scheduling pass runs — so a member that asks after a restart or a reconnect sees the
   * truth rather than a frozen picture. The answer is scoped to the caller's own main session by this method,
   * never by the caller.
   *
   * A main session that has not declared a plan answers `team: null` — the group is still a plain group, and
   * nothing here invents a workflow for it.
   */
  async organizerTeam(sessionId, { executionId = null } = {}) {
    const scope = this.#organizerScope(sessionId);
    if (scope.ok !== true) return scope;

    const team = this.#teams.get(scope.mainSessionId) ?? null;
    if (!team) {
      /**
       * NO PLAN YET. The answer still says everything a document needs to start correctly: whether IT is the
       * member the server expects to declare the workflow (`role`), who that is (`coordinator`), and why nothing is
       * running (`waiting`) — never a bare `team: null` a member has to guess about.
       */
      this.#teamSync(scope.mainSessionId);
      const designated = this.#coordinatorOf(scope.mainSessionId);
      const mine = designated !== null && designated === scope.child.id;
      return {
        ok: true,
        team: null,
        planDeclared: false,
        role: mine ? 'coordinator' : 'member',
        mainSessionId: scope.mainSessionId,
        childId: scope.child.id,
        coordinator: designated,
        planId: null,
        auth: null,
        assignment: null,
        waiting: mine ? 'plan_required' : 'plan_not_declared',
        at: this.#iso()
      };
    }

    this.#teamSync(scope.mainSessionId);
    const member = memberOf(team, scope.child.id);
    const claim = typeof executionId === 'string' && executionId ? executionId : null;
    if (member && claim && member.executionId && member.executionId !== claim) {
      beginExecution(team, member.id, { executionId: claim, at: this.#iso() });
    }
    await this.#teamTick(scope.mainSessionId);

    return {
      ok: true,
      team: teamView(team, { at: this.#iso() }),
      planDeclared: true,
      role: team.coordinatorId === scope.child.id ? 'coordinator' : 'member',
      mainSessionId: scope.mainSessionId,
      childId: scope.child.id,
      coordinator: team.coordinatorId,
      planId: team.planId,
      auth: memberAuthView(team, scope.child.id),
      assignment: memberAssignmentView(team, scope.child.id),
      waiting: waitingReason(team),
      at: this.#iso()
    };
  }

  /** The ONE rotation path, shared by the payload's call and an operator's request. */
  async #rotate(session, { reason = null, requestedBy = 'operator' } = {}) {
    const key = session.id;
    if (this.#rotations.has(key)) {
      return refusal('rotation_in_progress', 'a proxy rotation is already running for this session', {
        sessionId: key,
        proxyId: this.#rotations.get(key)?.proxyId ?? null
      });
    }

    const ownerKey = session.localProfileId ?? 'root';
    const previous = session.proxyId;
    /**
     * A CHILD OF A PARENT MAY NOT COME OUT THROUGH AN EGRESS ITS GROUP HAS ALREADY SPENT.
     *
     * The history is the group's own rows (creation and every rotation of every child), NOT the live
     * reservations: a proxy another child used an hour ago may be free again and must still be excluded, or the
     * group would keep presenting the same address to the portal. It is read here and now, so a rotation that
     * ran a moment ago already counts, and it survives a restart because it is a table row.
     */
    const groupHistory = session.groupId ? store.groupProxyHistory(session.groupId) : [];
    const spent = [...new Set([...session.consumedProxyIds, ...groupHistory])];

    // THE LOCK IS TAKEN BEFORE THE FIRST AWAIT: two documents of one session cannot both rotate.
    this.#rotations.set(key, {
      proxyId: null,
      previous,
      requestedBy,
      reason: reason ?? null,
      restart: 'choosing',
      at: this.#iso()
    });

    let deferred = false;
    try {
      // THE POOL IS WALKED ONCE. A rotation exists because this session's egress was refused, so the
      // proxies it has already run through are excluded — and when nothing is left, the session cannot go
      // on: it is stopped rather than sent round the same egresses again.
      //
      // AND AN EGRESS A PEER IS OUT THROUGH IS NOT A TARGET. Two sessions of one profile share a pool, so the
      // walk names this SESSION (`sessionId`) and skips the proxies another session of the same profile holds
      // — two browsers out through one address is what a per-address limit punishes, and a rotation that
      // arranges it has bought the session nothing. The skip is a PREFERENCE, never a reason to stop: when
      // every remaining proxy is a peer's, this session takes one anyway (the pool is what it is) and the
      // collision is logged as `proxy-shared`, so it is visible rather than silent.
      //
      // FOR A CHILD OF A PARENT IT IS NOT A PREFERENCE ANY MORE: the whole group's history is excluded, and the
      // peer-collision fallback is not used — a sibling's address is exactly what the group must not repeat.
      const walk = (sessionId) =>
        this.#proxy.nextFor(ownerKey, previous, { exclude: spent, sessionId });
      let next = walk(key);
      if (!next && !session.groupId) {
        next = walk(null);
        if (next) {
          this.#log.warn('session', {
            step: 'proxy-shared',
            sessionId: key,
            proxyId: next.id,
            reason: 'every remaining proxy is held by another session'
          });
        }
      }
      if (!next) {
        const usable = (this.#proxy.availableFor(ownerKey) ?? []).filter((record) => record.enabled === true);
        const exhausted = usable.length > 0;
        // A ROTATION NEVER STOPS THE SESSION. When the pool has nothing left the ask is REFUSED and the
        // session keeps running on its current egress; only the operator (or the payload's own choice) stops
        // it. The lock is released by the `finally` below.
        this.#log.warn('session', {
          step: exhausted ? 'proxy-exhausted' : 'proxy-unavailable',
          sessionId: key,
          groupId: session.groupId,
          used: spent.length,
          available: usable.length
        });
        // A GROUPED SESSION REPORTS THE GROUP'S OWN REASON: every egress it may use (its own spent ones and the
        // group's) has been used, so there is no available proxy — not "this profile has none".
        const code = session.groupId ? 'no_available_proxy' : exhausted ? 'proxy_exhausted' : 'proxy_unavailable';
        return refusal(
          code,
          session.groupId
            ? `no available proxy: this group has already used every eligible egress (${spent.length} spent) — the session stays on its current proxy`
            : exhausted
              ? `every proxy this session may use has already been tried (${session.consumedProxyIds.length}) — the session stays on its current proxy`
              : 'this profile has no proxy to rotate in — the session stays on its current proxy',
          {
            sessionId: key,
            groupId: session.groupId,
            proxyId: previous,
            used: spent.length,
            available: usable.length,
            restart: 'none',
            stopping: false
          }
        );
      }

      const selected = session.selectProxy(next.id);
      if (selected.ok !== true) return selected;

      // THE GROUP REMEMBERS WHERE IT HAS BEEN — recorded the moment the reservation is real, so a crash between
      // here and the restart cannot leave an egress that was used but not remembered.
      if (session.groupId) {
        store.recordGroupProxy(session.groupId, next.id, { sessionId: session.id, at: this.#iso() });
      }

      /**
       * THE EGRESS MOVES HERE — AND A RUNNING BROWSER MOVES WITH IT.
       *
       * The session asks its browser to apply the selection, and a browser that is up answers `live: true`:
       * its own relay now dials the new upstream, so the very next connection leaves through the new proxy.
       * Nothing is stopped, nothing is restarted, and a HEADFUL WINDOW STAYS OPEN exactly like a headless
       * process stays up — the two modes take the same path, because the rotation never touches the browser.
       *
       * A session with no browser records the choice and its next start dials it (`appliesTo: 'next_start'`).
       * And if a browser is up but its egress could not be moved, the change still falls back to the
       * stop→start this method used to always perform, so a rotation is never silently lost.
       */
      const applied = await session.applyProxy({ force: true });
      if (applied.ok !== true) {
        /**
         * THE CARD NEVER NAMES AN EGRESS THE BROWSER IS NOT USING.
         *
         * `selectProxy(next)` has already moved this session's selection and released the previous
         * reservation, but the relay REFUSED to take the new upstream — so the browser is still out through
         * the old address. The selection is rolled back to the egress that is actually in force (and
         * re-claimed for this profile, so nobody else takes it), and the refusal names the proxy that failed
         * while the snapshot keeps showing the one that is carrying the traffic. A session that had no
         * previous egress is put back the way it was (direct) rather than left pointing at a proxy it never
         * reached: nothing about that is a silent move, because the relay never changed either.
         */
        const restored = session.selectProxy(previous && previous !== next.id ? previous : null);
        this.#log.warn('session', {
          step: 'proxy-rotation-rolled-back',
          sessionId: key,
          failed: next.id,
          restored: previous ?? null
        });
        this.#emit(OBSERVED.proxy, session, {
          proxyId: session.proxyId,
          previous,
          failed: next.id,
          requestedBy,
          reason: reason ?? null,
          restart: 'none',
          applied: false,
          live: false,
          rolledBack: previous ?? null,
          restored: restored.ok === true
        });
        return refusal(
          applied.error ?? 'proxy_unavailable',
          applied.message ?? 'Chrome did not accept the proxy configuration',
          {
            sessionId: key,
            proxyId: next.id,
            failedProxyId: next.id,
            previous,
            applied: session.proxyId,
            restored: restored.ok === true,
            restart: 'none'
          }
        );
      }

      const live = applied.live === true;
      // A live session is one that is OPEN — or one whose start is IN FLIGHT, which is the case a payload
      // actually asks from: at `document_start` the start that launched its document has not finished yet.
      const restarting = !live && (session.isOpen || session.transition === 'starting');
      const rotation = {
        proxyId: next.id,
        previous,
        requestedBy,
        reason: reason ?? null,
        restart: live ? 'live' : restarting ? 'scheduled' : 'not_running',
        at: this.#iso()
      };
      this.#rotations.set(key, rotation);

      // THE PANEL IS TOLD NOW. The snapshot carries the new proxy, so a card shows the new egress while
      // the session still reports the state it is in.
      this.#emit(OBSERVED.proxy, session, {
        proxyId: next.id,
        previous,
        requestedBy,
        reason: rotation.reason,
        restart: rotation.restart,
        live
      });

      // ---- THE LIVE ROTATION: answered, in effect, and nothing interrupted.
      if (live) {
        this.#log.info('session', {
          step: 'proxy-rotated',
          sessionId: key,
          proxyId: next.id,
          previous,
          restart: 'live',
          relayPort: applied.relayPort ?? null
        });
        return {
          ok: true,
          sessionId: key,
          proxyId: next.id,
          previous,
          applied: applied.scope ?? 'session-relay',
          // THE CONTRACT A PAYLOAD WRITES AGAINST: its document is STILL THE ONE RUNNING. Nothing after the
          // call was lost, so there is no `document_start` to resume from and no stop to wait for.
          restart: 'live',
          resume: 'none',
          live: true,
          relayPort: applied.relayPort ?? null,
          appliesTo: 'current',
          state: session.state,
          requestedBy
        };
      }

      if (!restarting) {
        this.#log.info('session', { step: 'proxy-rotated', sessionId: key, proxyId: next.id, previous, restart: 'not_running' });
        return {
          ok: true,
          sessionId: key,
          proxyId: next.id,
          previous,
          applied: applied.scope ?? 'session-profile',
          appliesTo: 'next_start',
          restart: 'not_running',
          state: session.state,
          requestedBy
        };
      }

      // A RUNNING BROWSER WHOSE EGRESS COULD NOT BE MOVED LIVE — Playwright cannot hand a running context a new
      // proxy, and this browser was not launched at a relay this client can move, so nothing about `upstream`
      // would reach the wire. The rotation then takes the only path that is still honest, and the one the
      // operator asked for: the browser is STOPPED AND STARTED AGAIN ON THE SAME PERSISTENT PROFILE — same
      // directory, so cookies, storage and the proxy reservation survive — and the new proxy travels as a launch
      // option, so the very FIRST request leaves through it.
      //
      // THE ANSWER GOES FIRST, because the caller is usually the document this relaunch destroys;
      // `resume: 'document_start'` is the contract that tells a payload to run again once the browser is back.
      // The lock stays held (`deferred`) until the relaunch is over, so a second rotation in that window is
      // refused instead of colliding with it.
      this.#log.info('session', {
        step: 'proxy-rotated',
        sessionId: key,
        proxyId: next.id,
        previous,
        restart: 'scheduled',
        reason: 'the egress could not be moved live'
      });
      deferred = true;
      // THE GRACE IS THE POINT: the payload's answer travels back over the connection of a document this
      // relaunch is about to destroy, so the browser is not touched until the answer has had its quarter second.
      this.#schedule(() => this.#restartRotated(session, rotation), this.#rotationGraceMs);
      return {
        ok: true,
        sessionId: key,
        proxyId: next.id,
        previous,
        applied: applied.scope ?? 'session-profile',
        appliesTo: 'current',
        restart: 'scheduled',
        resume: 'document_start',
        restartRequired: true,
        state: session.state,
        requestedBy
      };
    } finally {
      // A refusal, or a rotation with no restart to wait for, releases the lock here; the deferred
      // restart releases it when it is done.
      if (deferred !== true) this.#rotations.delete(key);
    }
  }

  /**
   * THE STOP→START a rotation needs WHEN THE EGRESS COULD NOT BE MOVED LIVE — the fallback path.
   *
   * A rotation normally never reaches this: the browser is pointed at its own relay, so applying a new
   * upstream is enough (`restart: 'live'`), and the tunnels made on the old one are drained so the next
   * request really leaves through the new egress. This runs only for a context whose egress cannot be moved
   * (Playwright gives a running context no new proxy; an older wiring, a relay that is gone), and then it is
   * a REAL relaunch: `session.restart()` stops the browser and starts it again **on the same persistent
   * profile** — the same directory, so cookies, storage, extension state and the proxy reservation survive —
   * with the new proxy applied as a launch option, so the very first request leaves through it.
   *
   * The ordering is the whole point: the caller was answered FIRST (the rotation's grace has already passed),
   * and it waits for the session to settle (`#untilIdle`) before it replaces the browser. The lock the answer
   * deferred is released here, when the relaunch is over.
   *
   * A session that was stopped while the rotation was pending is NOT started again: a rotation changed an
   * egress, it did not schedule a run. The new proxy is already the session's, and the operator's next
   * start uses it.
   */
  async #restartRotated(session, rotation) {
    const key = session.id;
    let outcome = { ...rotation, restart: 'skipped', state: session.state };
    try {
      if ((await this.#untilIdle(session)) !== true) {
        this.#log.warn('session', { step: 'rotation-restart-skipped', sessionId: key, reason: 'the session never settled' });
      } else if (!session.isOpen) {
        this.#log.info('session', { step: 'rotation-restart-skipped', sessionId: key, reason: 'the session is no longer open' });
      } else {
        const restarted = await session.restart({ reason: rotation.reason ?? 'proxy_rotation' });
        outcome = { ...rotation, restart: restarted.ok === true ? 'done' : 'failed', state: session.state };
        if (restarted.ok === true) {
          this.#log.info('session', {
            step: 'rotation-restarted',
            sessionId: key,
            proxyId: rotation.proxyId,
            previous: rotation.previous
          });
        } else {
          this.#log.problem('session', {
            step: 'rotation-restart-failed',
            sessionId: key,
            code: restarted.error ?? null,
            message: String(restarted.message ?? '').slice(0, 200)
          });
        }
      }
    } catch (error) {
      outcome = { ...rotation, restart: 'failed', state: session.state };
      this.#log.problem('session', {
        step: 'rotation-restart-crashed',
        sessionId: key,
        message: String(error?.message ?? error).slice(0, 200)
      });
    } finally {
      this.#rotations.delete(key);
    }

    // THE SECOND ANNOUNCEMENT: the rotation is over, and this is the state the session ended in — so a
    // surface that showed "rotating" clears it from the server's own word, not from a local guess.
    this.#emit(OBSERVED.proxy, session, outcome);
    return outcome;
  }

  /**
   * Whether the session has no transition in flight, waiting at most the configured budget.
   *
   * A rotation asked for at `document_start` is asked for WHILE the start is in flight, and the start only
   * finishes once the document's own scripts have. This is what lets the two be correct together: the
   * payload is answered, its script finishes, the start settles, and only then is the browser replaced.
   */
  async #untilIdle(session) {
    const deadline = Date.now() + this.#rotationIdleMs;
    while (session.isBusy) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ROTATION_POLL_MS);
        timer?.unref?.();
      });
    }
    return true;
  }

  /**
   * A proxy the component changed, announced to the sessions that use it.
   *
   * Every OPEN session of that profile restarts — the request that changed the proxy has already
   * applied it, and a session that kept running would be reporting an egress Chrome no longer uses.
   * Sessions of other profiles are untouched.
   */
  async restartForOwner(ownerKey, { reason = 'proxy_changed' } = {}) {
    const key = String(ownerKey ?? 'root');
    const affected = this.list().filter(
      (session) => (session.localProfileId ?? 'root') === key && session.state === store.SESSION_STATES.open
    );
    const results = [];
    for (const session of affected) results.push({ sessionId: session.id, ...(await session.restart({ reason })) });
    this.#log.info('session', { step: 'proxy-restart', ownerKey: key, sessions: results.length, reason });
    return { ok: true, restarted: results.length, results };
  }

  /** Selects a session's proxy. While its stream is open the choice is applied by a restart. */
  selectProxy(id, proxyId) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    return session.selectProxy(proxyId);
  }

  /**
   * Stops one session: its stream closes and its state becomes STOP. Nothing is deleted, and the
   * session stays registered so a later Start reopens the same session.
   *
   * `force: true` is the panel's own click and it never has to wait: a start in flight is cancelled, the
   * browser that start opened is closed, and the state ends at STOP (see `AutomationSession#stop`).
   */
  async stop(id, { reason = 'stopped', force = false } = {}) {
    const session = this.get(id);
    if (!session) return refusal('unknown_session', 'that session does not exist');
    const stopped = await session.stop({ reason, force });
    // A MEMBER THAT STOPPED IS RECONCILED AT THE MOMENT IT STOPPED: whatever assignment it held goes back
    // to the shared workflow before anyone is scheduled onto it. A group without a plan is untouched.
    if (stopped?.ok === true) this.#teamMemberChanged(session.id, { reason: 'stopped' });
    return stopped;
  }

  /**
   * Deletes ONE session.
   *
   * DELETING A SESSION REMOVES ITS BROWSER PROFILE, and nothing else.
   *
   * The order matters: the session is STOPPED first (its browser closes, its profile is flushed), then
   * its own directory is removed, then its record, its variable overrides, its proxy usage and its
   * reservation go. The path is derived from the session id, and `removeSessionProfile()` refuses
   * anything that is not a session directory under the configured root — so deleting one session can
   * never touch another session's browser data. The local profile, its Gmail configuration and its
   * variables are NOT this session's to delete.
   */
  async remove(id, { reason = 'removed' } = {}) {
    const key = String(id ?? '');
    const session = this.get(key);
    const row = store.get(key);
    if (!session && !row) return refusal('unknown_session', 'that session does not exist');

    // A MEMBER THAT IS BEING DELETED RELEASES ITS WORK BEFORE IT GOES, so the step it held is schedulable
    // again while the member itself is still visible in the team's accounting.
    this.#teamMemberChanged(key, { reason: 'removed' });
    const teamOf = row?.groupId ?? session?.groupId ?? null;

    if (session) {
      const stopped = await session.stop({ reason });
      if (stopped.ok !== true) {
        this.#log.problem('session', { step: 'remove-busy', sessionId: key });
        return refusal('session_busy', 'the session could not be stopped; try again', { sessionId: key, retryable: true });
      }
      this.#releaseProxyOf(session);
      this.#sessions.delete(session.id);
      this.#byTab.delete(session.tabId);
    } else if (row.proxyId) {
      // A session that is not in memory still holds a reservation if it was started by this process.
      this.#proxy.release(row.proxyId, row.localProfileId ?? 'root');
    }

    // THE BROWSER PROFILE OF THIS SESSION, AND ONLY THIS ONE.
    const profile = await this.#browser.removeProfile(key);
    if (profile.ok !== true) {
      this.#log.warn('session', { step: 'profile-remove-failed', sessionId: key, code: profile.error ?? null });
    }

    store.remove(key);
    // A PARENT WITH NO CHILDREN IS NOT A PARENT: the last child's removal takes the (now empty) row, so the
    // listing never carries a container that holds nothing — and a rollback's `removeGroup` is unaffected,
    // because it runs before this.
    const parentId = row?.groupId ?? session?.groupId ?? null;
    const pruned = this.#pruneGroup(parentId);
    /**
     * A PARENT WHOSE CHILD WENT IS RE-ANNOUNCED — its roster, its counts and its PROGRESS all just changed, and
     * the panel must not keep a total that names a session which no longer exists. `#pruneGroup` has already
     * announced a parent that is now empty (with `removed: true`), so only a surviving one is announced here.
     */
    if (!pruned && parentId) {
      const group = this.groupStatus(parentId);
      if (group) {
        this.#groupProgressSeen.delete(parentId);
        this.#emit(OBSERVED.group, null, { groupId: parentId, group });
      }
    }
    // THE TEAM'S ROSTER IS THE REGISTRY'S, and it just changed: a removed member becomes `removed` here, and
    // any step it still named is schedulable again.
    if (teamOf) this.#teamSync(teamOf);
    this.#emit(OBSERVED.removed, null, { sessionId: key });
    this.#log.info('session', { step: 'removed', sessionId: key, profileRemoved: profile.ok === true });
    return { ok: true, removed: key, profile: profile.ok === true };
  }


  // ---- the parent containers ------------------------------------------------

  /**
   * THE CHILDREN OF ONE PARENT, live first and then the stored-but-not-loaded ones.
   *
   * A session created by this process is in the registry and answers with its own live snapshot (its
   * browser, its proxy, its progress). A session of a PREVIOUS process is only a row — and it still belongs
   * to the group, so the parent card must show it (with the state the row kept) instead of pretending the
   * group shrank. Both are reported in the SAME shape, so a surface has one thing to render.
   */
  // ---- the organizer's own bookkeeping --------------------------------------

  /**
   * THE MAIN SESSION ONE CHILD BELONGS TO, resolved from THIS server's own records.
   *
   * `groupId` is the whole relationship: it is written when the batch is created (`createFromProfile`), it
   * survives a restart because it is a row, and nothing an event carries may change it. The three refusals
   * here are the three ways a child can fail to have a main session: it does not exist, it stands alone, or
   * its parent row is gone.
   */
  #organizerScope(sessionId) {
    const child = this.get(String(sessionId ?? ''));
    if (!child) return refusal('unknown_child_session', 'this client holds no live session with that id');
    if (!child.groupId) {
      return refusal('not_a_child_session', 'this session belongs to no main session, so it has nothing to route', {
        sessionId: child.id
      });
    }
    const group = store.getGroup(child.groupId);
    if (!group) {
      return refusal('unknown_main_session', 'this session’s main session no longer exists', { sessionId: child.id });
    }
    return { ok: true, child, mainSessionId: group.id, group };
  }

  /**
   * THE LEDGER OF ONE MAIN SESSION, created on first use.
   *
   * `position` counts arrivals; `events` keeps the newest arrivals in order; `seen` is the duplicate key
   * (`from|id`) with the position it was accepted at; `steps` is the newest observed state per (`from|step`).
   * All three are bounded, because a main session may run for days while this table is a routing aid and not
   * a record of the run.
   */
  #organizerLedger(mainSessionId) {
    const key = String(mainSessionId ?? '');
    let ledger = this.#organizers.get(key);
    if (!ledger) {
      ledger = { position: 0, events: [], seen: new Map(), steps: new Map() };
      this.#organizers.set(key, ledger);
    }
    return ledger;
  }

  /** The children of one main session, as a reporter may address them — ids, labels and states, nothing secret. */
  #organizerRoster(mainSessionId) {
    return this.#childrenOf(mainSessionId).map((child) => ({
      id: child.id,
      label: child.label ?? '',
      state: child.state ?? null
    }));
  }

  /**
   * RECORDS ONE ORGANIZER EVENT in one main session's ledger, and reports what that meant.
   *
   * THE THREE RULES, in the order they are applied (contract §6):
   *   1. a repeated `from|id` is a DUPLICATE — the first occurrence stands, and nothing is written;
   *   2. an accepted event takes the next POSITION, so arrival order is a fact this table holds;
   *   3. a TERMINAL step state is not cleared by a later `running` report: the event is recorded and reported
   *      as STALE instead of moving the step backwards. The rule is for REPORTS only — a decision is an
   *      instruction, and a `running` decision after a terminal one is a legitimate "try again".
   *
   * WITH A TEAM the step key is ATTEMPT-SCOPED (`scope`, §16): `fail` then a retry then `running` are two
   * attempts, and the second `running` is not stale. Within one attempt the sticky rule is unchanged, which is
   * what keeps a late `running` from reopening a step that already failed.
   */
  #record(ledger, event, { kind, scope = null }) {
    const key = `${event.from}|${event.id}`;
    const known = ledger.seen.get(key);
    if (known) {
      return { accepted: false, duplicate: true, position: known.position ?? null, stale: false, previous: null, step: null };
    }

    const position = ledger.position + 1;
    ledger.position = position;
    ledger.events.push({
      kind,
      position,
      id: event.id,
      from: event.from,
      step: event.step,
      status: event.status,
      target: event.target,
      at: this.#iso()
    });
    if (ledger.events.length > ORGANIZER_LEDGER_LIMIT) ledger.events.shift();
    ledger.seen.set(key, { position, at: this.#iso() });
    if (ledger.seen.size > ORGANIZER_SEEN_LIMIT) ledger.seen.delete(ledger.seen.keys().next().value);

    if (kind !== 'report') {
      return { accepted: true, duplicate: false, position, stale: false, previous: null, step: null };
    }

    const stepKey = `${event.from}|${event.step}${scope ?? ''}`;
    const previous = ledger.steps.get(stepKey) ?? null;
    if (previous && ORGANIZER_TERMINAL.includes(previous.status) && event.status === 'running') {
      return { accepted: true, duplicate: false, position, stale: true, previous, step: previous };
    }

    const step = { status: event.status, target: event.target, position, at: this.#iso() };
    ledger.steps.set(stepKey, step);
    if (ledger.steps.size > ORGANIZER_STEP_LIMIT) ledger.steps.delete(ledger.steps.keys().next().value);
    return { accepted: true, duplicate: false, position, stale: false, previous, step };
  }

  /**
   * TAKES BACK ONE EVENT — used for a decision whose delivery failed.
   *
   * A decision that never reached a document must leave no trace: the id has to stay usable, or a receiver
   * that raced a stop could never be told anything. The POSITION is deliberately NOT rolled back — a gap in
   * the arrival counter is the record of a delivery that did not happen, which is a fact worth keeping.
   */
  #forget(ledger, event) {
    const key = `${event.from}|${event.id}`;
    if (ledger.seen.has(key) !== true) return false;
    ledger.seen.delete(key);
    const at = ledger.events.findIndex((entry) => entry.kind === 'decision' && `${entry.from}|${entry.id}` === key);
    if (at >= 0) ledger.events.splice(at, 1);
    return true;
  }

  /** THE LEDGER GOES WITH THE PARENT: its events belong to a main session that no longer exists. */
  #releaseOrganizer(groupId) {
    const key = String(groupId ?? '');
    return key ? this.#organizers.delete(key) : false;
  }

  // ---- the team: one shared workflow, many members --------------------------

  /**
   * SYNCHRONISES ONE MAIN SESSION'S TEAM WITH THE REGISTRY, AND RECONCILES WHAT THAT CHANGED.
   *
   * THE ROSTER IS `#childrenOf` — the same answer the parent's card already shows — so team membership is
   * never a second registry: a child exists in the team because the session manager says it exists. A child
   * that closed becomes `unavailable`, one whose row went becomes `removed`, and either way its held work is
   * RELEASED before anybody can be scheduled onto those steps. That is the whole reconciliation rule: close the
   * assignment, return its unresolved steps to the shared workflow, then let the next pass decide.
   */
  #teamSync(mainSessionId) {
    const team = this.#teams.get(String(mainSessionId ?? ''));
    if (!team) return null;

    const roster = this.#childrenOf(team.mainSessionId).map((child) => ({
      id: child.id,
      label: typeof child.label === 'string' ? child.label : '',
      open: child.open === true
    }));
    const synced = syncMembers(team, roster, { at: this.#iso() });

    for (const member of team.members.values()) {
      if (member.open === true) continue;
      if (member.assignmentId === null) continue;
      const reason = member.state === 'removed' ? 'removed' : member.state === 'stopped' ? 'stopped' : 'unavailable';
      releaseFor(team, member.id, { reason, at: this.#iso() });
      this.#log.info('session', {
        step: 'organizer-assignment-released',
        sessionId: member.id,
        mainSessionId: team.mainSessionId,
        reason
      });
    }

    return synced;
  }

  /**
   * ONE SCHEDULING PASS, AND THE DELIVERIES IT PRODUCED.
   *
   * The server — not a child — gives out work: `schedule` applies the plan's dependencies, exclusivity and
   * seats, and every assignment it creates is DELIVERED into the owning member's document as
   * `organizer / assignment`. An assignment whose document could not be reached is TAKEN BACK
   * (`rollbackAssignment`), so a closed browser never holds a step that no one is working on.
   *
   * A delivery is a push, not a request: the payload's `IFY.events.on('actions', …)` handler runs in its page
   * and its answer is only read for "a listener ran" — its content never travels to another member.
   */
  async #teamTick(mainSessionId) {
    const team = this.#teams.get(String(mainSessionId ?? ''));
    if (!team) return null;

    const created = schedule(team, { at: this.#iso() });
    const delivered = [];

    for (const assignment of created) {
      const envelope = {
        lan: 'organizer',
        action: 'assignment',
        data: {
          assignmentId: assignment.id,
          target: assignment.target,
          steps: [...assignment.steps],
          attempt: assignment.attempt,
          planId: team.planId,
          teamTarget: { id: team.plan.target.id, requires: [...team.plan.target.requires] }
        },
        context: {
          mainSessionId: team.mainSessionId,
          assignedBy: 'server',
          coordinator: team.coordinatorId,
          planId: team.planId,
          at: this.#iso()
        }
      };

      const member = this.get(assignment.memberId);
      /**
       * THE GATE IS ENFORCED AT THE DELIVERY, TOO — the last moment before a browser sees work.
       *
       * `schedule` already refuses to hand ordinary work to a member whose own gate is not recorded, but the delivery
       * is the boundary the rest of the system trusts: an assignment found here for an unauthenticated member (a
       * member that closed and reopened between the two steps, a state restored from a row) is TAKEN BACK rather than
       * delivered. A gate assignment is the one thing an unauthenticated member may receive.
       */
      const ownerTeam = this.#teams.get(mainSessionId);
      const owner = ownerTeam ? memberOf(ownerTeam, assignment.memberId) : null;
      const gated = assignment.auth === true ? owner?.authenticated === true : owner?.authenticated !== true;
      if (gated) {
        rollbackAssignment(ownerTeam, assignment.id, { reason: 'not_authenticated', at: this.#iso() });
        this.#log.warn('session', {
          step: 'organizer-assignment-gated',
          sessionId: assignment.memberId,
          mainSessionId,
          assignmentId: assignment.id,
          target: assignment.target,
          auth: assignment.auth === true,
          authenticated: owner?.authenticated === true
        });
        continue;
      }
      let answer;
      try {
        answer =
          member && member.isOpen === true
            ? await member.deliverAction(envelope)
            : refusal('session_not_open', 'the member is not running, so its payload cannot be reached');
      } catch (error) {
        answer = refusal('action_undelivered', String(error?.message ?? error));
      }

      /**
       * A DELIVERY IS A LISTENER RUNNING, NOT A SOCKET ACCEPTING.
       *
       * `deliverAction` answers `handled: false` when no handler in the document took the envelope — the page is
       * up, the bridge works, and the payload has not subscribed (it is still loading, or its run ended and it
       * unsubscribed). Treating that as delivered left the assignment OWNED by a member that never saw it: the
       * server showed it as assigned, no other member could take the step, and the member itself could only
       * recover by reading the team — a path that was itself broken (see the payload's assignment validator).
       *
       * So an unhandled delivery is TAKEN BACK, exactly like an unreachable document: the step returns to the
       * workflow and the next pass decides again. Nothing is accepted on the strength of a transport-level `ok`.
       */
      const handled = answer?.ok === true && answer.handled === true;
      if (handled !== true) {
        const code = answer?.ok === true ? 'action_unhandled' : answer?.error ?? 'action_undelivered';
        rollbackAssignment(team, assignment.id, { reason: 'undelivered', at: this.#iso() });
        this.#log.warn('session', {
          step: 'organizer-assignment-undelivered',
          sessionId: assignment.memberId,
          mainSessionId: team.mainSessionId,
          assignmentId: assignment.id,
          code
        });
        continue;
      }

      delivered.push({
        assignmentId: assignment.id,
        memberId: assignment.memberId,
        target: assignment.target,
        handled: answer.handled === true
      });
      this.#log.info('session', {
        step: 'organizer-assignment',
        sessionId: assignment.memberId,
        mainSessionId: team.mainSessionId,
        assignmentId: assignment.id,
        target: assignment.target,
        steps: assignment.steps.length
      });
    }

    if (created.length > 0) {
      this.#log.info('session', {
        step: 'organizer-schedule',
        mainSessionId: team.mainSessionId,
        created: created.length,
        delivered: delivered.length,
        state: teamView(team, { at: this.#iso() }).state
      });
    }

    return { created: created.length, delivered };
  }

  /**
   * RECONCILES ONE MEMBER THE REGISTRY JUST LOST — a stop, a removal, a browser that closed.
   *
   * Called from the lifecycle methods rather than inferred later, so the assignment is released at the moment
   * the session stopped being usable: the step goes back to the shared workflow and a replacement can be
   * scheduled without ever duplicating work that might still be running.
   */
  #teamMemberChanged(sessionId, { reason = 'unavailable' } = {}) {
    const key = String(sessionId ?? '');
    const session = this.get(key);
    const groupId = session?.groupId ?? store.get(key)?.groupId ?? null;
    if (!groupId) return null;
    const team = this.#teams.get(groupId);
    if (!team) return null;

    const member = memberOf(team, key);
    if (!member) return null;
    const released = releaseFor(team, key, { reason, at: this.#iso() });
    if (released) {
      this.#log.info('session', {
        step: 'organizer-assignment-released',
        sessionId: key,
        mainSessionId: groupId,
        assignmentId: released.id,
        reason
      });
      // THE RELEASED STEP IS SCHEDULABLE NOW, so the pass runs now: the replacement is chosen by the plan,
      // not by whoever happens to report next.
      this.#teamKick(groupId);
    }
    return released;
  }

  /**
   * RUNS ONE SCHEDULING PASS OUT OF BAND.
   *
   * The lifecycle hooks are synchronous (a stop, a completion), and a scheduling pass delivers into documents,
   * so it is a promise. Its failure is REPORTED, never thrown into the transition that triggered it, and it
   * never runs for a main session that has no team.
   */
  #teamKick(groupId) {
    if (this.#teams.has(String(groupId ?? '')) !== true) return null;
    return Promise.resolve()
      .then(() => this.#teamTick(groupId))
      .catch((error) =>
        this.#log.warn('session', {
          step: 'organizer-schedule-failed',
          mainSessionId: groupId,
          message: String(error?.message ?? error).slice(0, 200)
        })
      );
  }

  /** THE TEAM GOES WITH THE PARENT: a main session that no longer exists has no workflow to coordinate. */
  #releaseTeam(groupId) {
    const key = String(groupId ?? '');
    return key ? this.#teams.delete(key) : false;
  }

  /**
   * ONE MEMBER'S OWN WORKFLOW FINISHED — noted, and nothing else.
   *
   * It is the member's `last` state and the reason the scheduling pass runs again (a member that finished its
   * own run may be free or may be about to report its assignment). It NEVER completes the team: only the plan's
   * objective does that, and only from organizer reports.
   */
  #teamMemberCompleted(groupId, memberId) {
    const team = this.#teams.get(groupId);
    if (!team) return null;
    const member = memberOf(team, memberId);
    if (member) {
      member.last = 'completed';
      member.updatedAt = this.#iso();
    }
    // The completion arrives from the session's synchronous progress callback; the scheduling pass is out of
    // band because it delivers into documents.
    this.#teamKick(groupId);
    return member;
  }

  #childrenOf(groupId) {
    const key = String(groupId ?? '');
    if (!key) return [];
    const live = this.list().filter((session) => session.groupId === key);
    const liveIds = new Set(live.map((session) => session.id));
    const stored = store
      .childrenOf(key)
      .filter((row) => !liveIds.has(row.id))
      .map((row) => ({
        id: row.id,
        label: row.label,
        state: row.state,
        mode: row.mode,
        groupId: row.groupId,
        proxyId: row.proxyId,
        proxy: null,
        localProfileId: row.localProfileId,
        profileId: row.profileId,
        busy: false,
        transition: null,
        progress: row.progress ?? null,
        /**
         * THE APPOINTMENT-PROXY RECORD of a child this process has not loaded, in the SAME VIEW a live session
         * answers. The stored record is kept exactly so a card can name the egress after a restart; converting it
         * here means the parent's aggregate and the copy route never depend on the child being live.
         */
        appointment: appointmentView(row.appointment),
        error: row.error ?? null,

        blockedUntil: row.blockedUntil ?? null,
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        updatedAt: row.updatedAt,
        /**
         * WHETHER THIS CHILD'S WORKFLOW FINISHED SUCCESSFULLY — derived from the STORED progress with the same one
         * definition a live session uses (`progress.isCompleteSuccess`).
         *
         * A row does not carry a completion FLAG, it carries the record the payload reported, so a session this
         * process has not loaded must answer the question the same way: otherwise a restart would silently erase
         * every child's completed state — the group's counts, the Manage view's Completed category and the parent's
         * Open action all read exactly this.
         */
        completed: isCompleteSuccess(row.progress),
        /** TRUE for a session this process has not loaded: it can be STARTED (which resumes it), not stopped. */
        stored: true
      }));
    return [...live.map((session) => session.status()), ...stored];
  }

  /**
   * ONE PARENT, AS A SURFACE READS IT — with counts DERIVED from its children and never stored.
   *
   * The parent's own state is a summary of the children it has right now: `running` are OPEN, `stopped` are
   * STOP, `failed` are the ones carrying an error and not running, and `idle` is what is left. That is why a
   * parent can never show a status its children contradict — there is nothing else to contradict.
   */
  groupStatus(id) {
    const key = String(id ?? '');
    const record = store.getGroup(key);
    if (!record) return null;

    const children = this.#childrenOf(key);
    const countOf = (state) => children.filter((child) => child.state === state).length;
    const running = countOf(store.SESSION_STATES.open);
    const stopped = countOf(store.SESSION_STATES.stop);
    const idle = countOf(store.SESSION_STATES.idle);
    const failed = children.filter((child) => child.error && child.state !== store.SESSION_STATES.open).length;

    /**
     * THE APPOINTMENTS AND THE SUCCESSFUL-MEMBER REFERENCES — computed ONCE per read.
     *
     * Both are DERIVED from the same child snapshots (plus the references the parent persisted), so the entry the
     * card headlines and the session id it must open can never describe two different members.
     */
    const appointments = groupAppointments(children, { localProfileId: record.localProfileId ?? null });
    const success = successfulSessions({ appointments, stored: store.groupSuccessMap(key) });

    /** `running` / `partial` / `stopped` / `idle` / `attention`, DERIVED — never persisted. */
    const state =
      children.length > 0 && running === children.length
        ? 'running'
        : running > 0
          ? 'partial'
          : failed > 0
            ? 'attention'
            : children.length > 0 && stopped === children.length
              ? 'stopped'
              : 'idle';

    return {
      ...record,
      children,
      counts: { total: children.length, running, idle, stopped, failed },
      /**
       * THE MAIN SESSION'S OWN PROGRESS — the WHOLE GROUP's work, aggregated from the children above.
       *
       * It is DERIVED, never stored, exactly like the counts: every read computes it from the child records
       * (their live snapshots, or the rows of children this process has not loaded), so two readers can never
       * be shown two different totals. `session/progress.js` owns the rules and states them; the short form is
       * that a retry replaces a step's row rather than adding one, a step that was already successful and is
       * met again is `done` (not a second unit), a dependent step that could not run is `skip` with its reason,
       * and `percent` is `null` until there is a denominator — no percentage is ever invented.
       */
      progress: groupProgress(children),
      /**
       * THE APPOINTMENTS THIS GROUP HOLDS, PER AUTHENTICATED ACCOUNT.
       *
       * `progress.appointmentProxy` above is kept for the surfaces that already read it, but it is a bare id and
       * says nothing about WHICH account it belongs to. This is the complete answer: one entry per member that
       * reported a success (or only an attempt), each naming its own session, profile, account, proxy and
       * appointment, plus `current` — the entry the main session's card must describe, chosen by
       * `groupAppointments` (a running member, then the group's own profile, then the most recent). A later failure
       * on another member can therefore never displace an account's own record.
       */
      appointments,

      /**
       * THE SUCCESSFUL MEMBER SESSIONS — one per authenticated account, preserved ACROSS the main session's final
       * target.
       *
       * `appointments` above is derived from the children this process holds; the reference the operator needs must
       * outlive that derivation (a stopped member, a reloaded process, a completed group), so it is merged with the
       * map the parent persisted the moment each success was established (`store.recordGroupSuccess`).
       *
       * `current` is the reference the card acts on. It is NEVER "the last active member", "the most recently updated
       * member" or "the first available one": only a member that ACTUALLY completed the application step appears
       * here, and the account whose appointment the card headlines wins, then the persisted primary, then the most
       * recent success.
       */
      success,

      /**
       * THE SAME REFERENCE, as the two flat fields a card and a route read without knowing the aggregate's shape:
       * the session id alone, and the complete reference (proxy, account, appointment, when it was last confirmed).
       * They are null when nothing has been reported — never a placeholder session.
       */
      successSessionId: success.sessionId,
      successfulSession: success.current,

      /**
       * THE MAIN SESSION'S TEAM — the shared workflow, as the server sees it: every step's own state and the WORD a
       * card may print for it (`presentation`), the members' authentication lifecycle, and which steps are retrying,
       * reassigned or waiting for a person.
       *
       * It is DERIVED on every read, exactly like the counts and the progress above. Without it a card could only
       * guess from the children's reported step outcomes, and a recoverable failure being retried somewhere would
       * read as a dead workflow — the freeze this answers.
       */
      team: this.#teams.has(key) ? teamView(this.#teams.get(key), { at: this.#iso() }) : null,
      /**
       * THE EGRESSES THIS GROUP HAS SPENT — ids only, oldest first. A surface shows "3 of 8 used"; the rotation
       * rule reads the same rows (see `#rotate`), so the number a card shows is the number the server enforces.
       */
      proxies: { used: store.groupProxyHistory(key) },
      /** The child that completed the workflow first, or null. Persisted — a reload does not replay it. */
      winner: record.winnerSessionId
        ? { sessionId: record.winnerSessionId, at: record.completedAt ?? null }
        : null,
      state
    };
  }

  /** Gives back the proxy a deleted session was holding, so another profile may use it. */
  #releaseProxyOf(session) {
    if (!session.proxyId) return;
    this.#proxy.release(session.proxyId, session.localProfileId ?? 'root');
  }

  /** Every stored parent, newest first, each with its children and derived counts. */
  groups() {
    return store
      .listGroups()
      .map((record) => this.groupStatus(record.id))
      .filter((group) => group !== null);
  }

  /** One parent, or null. */
  group(id) {
    return this.groupStatus(id);
  }

  /**
   * RESUMES ONE STEP THE MAIN SESSION'S TEAM IS WAITING ON A PERSON FOR.
   *
   * The other half of `action_required`: the operator has done what the step asked (solved the CAPTCHA, typed the
   * OTP, cleared the challenge), so the step — the SAME step, with its history intact — goes back to the shared
   * workflow and the next scheduling pass hands it out again. Nothing is created, renamed or re-planned, and a
   * resumed step's dependents un-block in the same call (`resumeStep` → `refreshBlocked`).
   *
   * @param {string} groupId - the main session
   * @param {string} stepId - the step the card showed as `Action required`
   * @returns {Promise<object>} the team view, or a named refusal
   */
  async resumeStep(groupId, stepId) {
    const key = String(groupId ?? '');
    const team = this.#teams.get(key);
    if (!team) {
      return refusal('team_unknown', 'that main session has declared no shared workflow, so no step is waiting', {
        mainSessionId: key || null
      });
    }
    const applied = resumeStep(team, stepId, { at: this.#iso() });
    if (applied.ok !== true) return applied;

    this.#log.info('session', {
      step: 'organizer-step-resumed',
      mainSessionId: team.mainSessionId,
      stepName: applied.step?.id ?? String(stepId ?? '')
    });

    // THE WORKFLOW MOVES NOW, not on the next tick: a resumed step is ready this instant, and a member that is
    // already free should be working it before the operator's click has finished being painted.
    await this.#teamTick(team.mainSessionId);
    this.#onChildProgress({ groupId: team.mainSessionId });

    return {
      ok: true,
      mainSessionId: team.mainSessionId,
      step: applied.step?.id ?? String(stepId ?? ''),
      team: teamView(team, { at: this.#iso() })
    };
  }

  /** Drops a parent row that no longer has children, and tells the surfaces it went. */
  #pruneGroup(groupId) {
    const key = typeof groupId === 'string' && groupId ? groupId : null;
    if (!key) return false;
    if (store.childrenOf(key).length > 0) return false;
    store.removeGroup(key);
    // THE LEDGER GOES WITH THE PARENT: a main session whose last child is gone has no children left to route
    // for, and its arrival counter is meaningless for whatever group comes next.
    this.#releaseOrganizer(key);
    // ...and so does its TEAM: a shared workflow with no members has no objective to coordinate.
    this.#releaseTeam(key);
    // ...and the aggregate this registry last announced for it.
    this.#groupProgressSeen.delete(key);
    this.#emit(OBSERVED.group, null, { groupId: key, group: null, removed: true });
    return true;
  }

  // ---- the completed child --------------------------------------------------

  /**
   * WHEN ONE CHILD FINISHED ITS WORKFLOW, for ORDERING — the last moment it reported anything (which, for a
   * completion, is the completion itself), falling back to when its record last moved.
   *
   * It is only ever used to sort CHILDREN THAT ALREADY QUALIFY (`completed === true`), so a missing or odd value can
   * never make a failed session look successful; it only decides which of several winners came first.
   */
  #completedAt(child) {
    const at = child?.progress?.at ?? child?.updatedAt ?? child?.completedAt ?? child?.createdAt ?? null;
    const stamp = typeof at === 'string' ? Date.parse(at) : Number.NaN;
    return Number.isFinite(stamp) ? stamp : Number.POSITIVE_INFINITY;
  }

  /**
   * THE CHILD WHOSE BROWSER `Open` SHOWS — resolved SERVER-SIDE, from this parent's own children.
   *
   * THE RULES, in the order they are applied:
   *
   *   1. THE PERSISTED WINNER wins, when it is one of THIS group's children AND its own recorded outcome says it
   *      completed. That is the group's authoritative record (claimed atomically at completion time), so it is
   *      preferred over any inference;
   *   2. otherwise, when historical data left MORE THAN ONE completed child and no single winner record, the
   *      EARLIEST COMPLETION is chosen (`#completedAt`, then the session id as a stable tie-break) — documented
   *      ordering, the same answer every time, with no dependence on list order or on who asked;
   *   3. no child with an explicit successful completion → `no_completed_session`. A `STOP`, an `OPEN` or an `error`
   *      is NEVER read as success: only `completed` (the one definition, `session/progress.js`) qualifies.
   *
   * @returns {{ ok: true, child: object, source: string } | { ok: false, error: string, message: string }}
   */
  #completedChildOf(group) {
    const children = Array.isArray(group?.children) ? group.children : [];
    const winnerId = group?.winner?.sessionId ?? null;
    const completed = children.filter((child) => child?.completed === true);

    if (winnerId) {
      const recorded = children.find((child) => child?.id === winnerId) ?? null;
      if (recorded && recorded.completed === true) return { ok: true, child: recorded, source: 'winner' };
      // A RECORDED WINNER THAT DOES NOT LOOK COMPLETED IS NOT SUCCESS: report the group's own record instead of
      // guessing, so the operator is never shown a browser belonging to a session that did not finish.
      if (recorded) {
        return {
          ok: false,
          error: 'winner_not_completed',
          message: 'the session this group recorded as its winner has no successful completion'
        };
      }
    }

    if (completed.length === 0) {
      return {
        ok: false,
        error: 'no_completed_session',
        message: 'no session of this group has completed its workflow successfully'
      };
    }

    const ordered = [...completed].sort((left, right) => {
      const difference = this.#completedAt(left) - this.#completedAt(right);
      if (difference !== 0) return difference;
      return String(left.id).localeCompare(String(right.id));
    });
    return { ok: true, child: ordered[0], source: 'earliest-completion' };
  }

  /**
   * THE GROUP-WIDE OPERATION LOCK.
   *
   * A parent's "start all" is several starts, and an "open" replaces a browser process: a second request must not
   * interleave itself into the first one's children (`session.start()` would refuse some of them as busy, and one
   * profile directory must never be given two browsers). One operation per parent at a time, refused by name.
   *
   * A STOP IS THE EXCEPTION, AND IT IS THE POINT OF THE EXCEPTION. "Stop" is the operator saying "not now" — a
   * start that is still opening five browsers is exactly what it must interrupt, so a stop PREEMPTS a start
   * instead of being refused while the start outlives it. It is recorded in `#groupStops` so nothing new can be
   * started in that window, and only a stop that is already running refuses a second one.
   */
  #lockGroup(groupId, operation) {
    const key = String(groupId ?? '');
    const inFlight = this.#groupOps.get(key);

    if (operation === 'stop') {
      if (this.#groupStops.has(key)) {
        return refusal('group_busy', 'a stop is already running for this group', { groupId: key });
      }
      this.#groupStops.add(key);
      // A START MAY ALREADY OWN the entry, and the stop runs anyway — that is the preemption. When nothing holds
      // it, the stop takes it, so a delete/open cannot interleave itself into the sweep. The entry is released by
      // whoever wrote it: the start's own `finally`, or the stop's.
      if (!inFlight) this.#groupOps.set(key, 'stop');
      return null;
    }

    if (inFlight) return refusal('group_busy', `a ${inFlight} is already running for this group`, { groupId: key });
    this.#groupOps.set(key, operation);
    return null;
  }

  /**
   * SHOWS THE COMPLETED CHILD'S BROWSER IN A WINDOW — the parent card's `Open`.
   *
   * THE CHILD IS NEVER NAMED BY THE CALLER. The frontend sends the PARENT's id and nothing else; which child has its
   * browser shown is decided here (`#completedChildOf`), from this parent's own children, with an explicit successful
   * completion as the only qualification. An arbitrary child id — of this group or any other — is therefore
   * impossible to request.
   *
   * WHAT IT DOES NOT DO: it stops nothing, deletes nothing, starts nothing, rotates nothing, and changes no lifecycle
   * state, progress, proxy or completion record. The child keeps its browser PROFILE (the same directory), its
   * cookies, its assigned proxy and its completed outcome; only the browser's presentation changes (see
   * `AutomationSession#reveal`, which performs the controlled handoff).
   */
  async openWinner(groupId) {
    const key = String(groupId ?? '');
    const group = this.groupStatus(key);
    if (!group) return refusal('unknown_group', 'that session group does not exist', { groupId: key });

    const chosen0 = this.#completedChildOf(group);
    /**
     * WHEN NO MEMBER COMPLETED, THE MEMBER THAT CREATED AN ACTIVE APPOINTMENT IS THE ONE TO SHOW.
     *
     * A group can hold a confirmed appointment and still have no "completed" child (the run stops at BOOK, or a later
     * step failed). `Open` must still show the member that made the appointment — the one that actually holds the live
     * session the operator needs — rather than refuse. The appointment-successful reference is the source of truth for
     * "who booked"; a member that never created an appointment is still never chosen.
     */
    let chosen = chosen0;
    if (chosen.ok !== true) {
      const reference = group.success?.current ?? null;
      const fallback = reference
        ? (group.children ?? []).find((entry) => entry.id === reference.sessionId) ?? null
        : null;
      if (fallback) chosen = { ok: true, child: fallback, source: 'successful-session' };
    }
    if (chosen.ok !== true) {
      return refusal(chosen.error, chosen.message, { groupId: key, children: (group.children ?? []).length });
    }

    const child = chosen.child;
    // THE CHILD MUST BELONG TO THIS PARENT — resolved from the parent's own list, and checked explicitly so the
    // relationship is never assumed.
    if (!(group.children ?? []).some((entry) => entry.id === child.id)) {
      return refusal('child_not_in_group', 'that session does not belong to this group', {
        groupId: key,
        sessionId: String(child.id)
      });
    }

    // A SECOND OPEN is refused, not queued: replacing the browser process twice at once is exactly what must not
    // happen to one profile directory.
    const busy = this.#lockGroup(key, 'open');
    if (busy) return busy;

    try {
      const session = this.get(child.id);
      if (!session) {
        return refusal('session_not_loaded', 'this session has no browser in this process — start it first', {
          groupId: key,
          sessionId: child.id
        });
      }

      const shown = await session.reveal();
      if (shown.ok !== true) {
        return {
          ok: false,
          error: shown.error ?? 'reveal_failed',
          message: shown.message ?? 'the browser could not be shown',
          groupId: key,
          sessionId: child.id,
          source: chosen.source ?? null,
          group: this.groupStatus(key)
        };
      }

      // THE GROUP IS TOLD, so a surface showing the group (and the selected child's new visibility) is not left with
      // a stale snapshot. This is NOT an operation result: no child's lifecycle changed.
      this.#emit(OBSERVED.group, null, { groupId: key, group: this.groupStatus(key) });

      return {
        ok: true,
        groupId: key,
        sessionId: child.id,
        label: child.label ?? '',
        visibility: 'headful',
        headless: false,
        alreadyVisible: shown.alreadyVisible === true,
        handoff: shown.handoff === true,
        url: shown.url ?? null,
        state: session.state,
        completed: shown.completed === true,
        source: chosen.source ?? null,
        group: this.groupStatus(key)
      };
    } finally {
      this.#groupOps.delete(key);
    }
  }

  /**
   * OPENS THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP — the main card's `Open successful session`.
   *
   * THE SESSION IS CHOSEN FROM THE SUCCESSFUL REFERENCES, NEVER FROM THE CHILDREN AT LARGE. The candidate list is
   * `groupStatus().success.byProfile`: one entry per authenticated account, each written the moment a confirmed
   * booking established its egress and preserved on the parent. A caller may name ONE of them (`sessionId`, so a card
   * working several accounts can open a specific one); a name that is not among them is refused by name instead of
   * being resolved to "some member". With no name, the reference the card headlines is opened.
   *
   * WHAT IT DOES: when the process holds that child's browser AND its workflow finished, the SAME controlled handoff
   * as `Open` shows it in a window (nothing about the run, the proxy, the record or the group changes). Otherwise it
   * still answers the exact reference — the session id, its label, its account — which is what the panel uses to
   * open that member's card. "Opening" therefore works after the main session completed, after a restart, and for a
   * member that is not loaded; what it never does is substitute another session.
   *
   * @param {string} groupId
   * @param {{sessionId?: string|null}} [options]
   * @returns {Promise<object>}
   */
  async openSuccessful(groupId, { sessionId = null } = {}) {
    const key = String(groupId ?? '');
    const group = this.groupStatus(key);
    if (!group) return refusal('unknown_group', 'that session group does not exist', { groupId: key });

    const references = Array.isArray(group.success?.byProfile) ? group.success.byProfile : [];
    if (references.length === 0) {
      return refusal(
        'no_successful_session',
        'no session of this group has completed an application step successfully yet',
        { groupId: key }
      );
    }

    const wanted = typeof sessionId === 'string' && sessionId ? sessionId : null;
    const chosen = wanted
      ? references.find((entry) => entry.sessionId === wanted) ?? null
      : group.success?.current ?? null;

    if (!chosen) {
      return refusal(
        'not_successful_session',
        'that session is not the member that completed an application step in this group',
        { groupId: key, sessionId: wanted }
      );
    }

    // THE RELATIONSHIP IS CHECKED, NOT ASSUMED: the reference must name one of THIS group's children.
    const child = (Array.isArray(group.children) ? group.children : []).find((entry) => entry.id === chosen.sessionId) ?? null;
    if (!child) {
      return refusal('child_not_in_group', 'that session does not belong to this group', {
        groupId: key,
        sessionId: chosen.sessionId
      });
    }

    const base = {
      groupId: key,
      sessionId: chosen.sessionId,
      label: chosen.label || child.label || '',
      profileId: chosen.profileId ?? child.profileId ?? null,
      localProfileId: chosen.localProfileId ?? child.localProfileId ?? null,
      account: chosen.account ?? null,
      proxyId: chosen.proxyId ?? null,
      proxy: chosen.proxy ?? null,
      appointment: chosen.appointment ?? null,
      usedAt: chosen.usedAt ?? null,
      state: child.state ?? null,
      completed: child.completed === true,
      source: 'successful-session'
    };

    const session = this.get(chosen.sessionId);
    /**
     * THE MEMBER IS SHOWN WHEN IT COMPLETED ITS WORKFLOW, OR WHEN IT IS A LIVE APPOINTMENT-CREATING MEMBER.
     *
     * `reveal()` focuses a browser that is already open and only hands off the same profile when it is closed, so the
     * member's LIVE session (cookies, authentication, page) is reused — no new session, no re-login. A member with no
     * browser this process holds, or one that neither completed nor has a live browser, still answers its card instead.
     */
    if (!session || (child.completed !== true && session.isOpen !== true)) {
      const reason = !session ? 'session_not_loaded' : 'session_not_open';
      const message =
        reason === 'session_not_loaded'
          ? 'the successful session is not loaded in this process; its card is opened from the group'
          : 'the successful session has no open browser right now; its card is opened from the group';
      return {
        ...base,
        ok: true,
        revealed: false,
        browser: false,
        reason,
        message,
        group: this.groupStatus(key)
      };
    }

    const busy = this.#lockGroup(key, 'open');
    if (busy) return busy;

    try {
      const shown = await session.reveal();
      if (shown.ok !== true) {
        return {
          ...base,
          ok: true,
          revealed: false,
          browser: false,
          reason: shown.error ?? 'reveal_failed',
          message: shown.message ?? 'the browser could not be shown; the session card is opened instead',
          group: this.groupStatus(key)
        };
      }

      this.#emit(OBSERVED.group, null, { groupId: key, group: this.groupStatus(key) });

      return {
        ...base,
        ok: true,
        revealed: true,
        browser: true,
        visibility: 'headful',
        headless: false,
        alreadyVisible: shown.alreadyVisible === true,
        handoff: shown.handoff === true,
        url: shown.url ?? null,
        group: this.groupStatus(key)
      };
    } finally {
      this.#groupOps.delete(key);
    }
  }

  /**
   * STARTS EVERY ELIGIBLE CHILD of one parent — ALL OF THEM AT ONCE.
   *
   * THE STARTS ARE CONCURRENT, deliberately: each one launches its own Chrome, and waiting for one browser to
   * come up before asking the next would make a five-session group take five startup times while the operator
   * watches a spinner. `Promise.allSettled` is what makes "one child's failure does not prevent the others"
   * true rather than hopeful, and each child's outcome is reported on its own.
   *
   * `wait: false` is what the HTTP route uses: the request answers IMMEDIATELY and the results arrive on the
   * observer as the children settle (`session.group.result`). `wait: true` (the default, and what a test or an
   * internal caller uses) resolves with the collected results.
   *
   * A child already OPEN is not started again, a child on a site cooldown answers with its own reason, and a
   * child keeps the proxy it already holds: nothing here reassigns an egress.
   */
  async startGroup(groupId, { wait = true } = {}) {
    const key = String(groupId ?? '');
    const group = this.groupStatus(key);
    if (!group) return refusal('unknown_group', 'that session group does not exist', { groupId: key });
    // A DECIDED GROUP STARTS NOTHING: one child has completed the workflow, so the group is over.
    if (group.winner) {
      return refusal('group_completed', 'another session of this group has already completed the workflow', {
        groupId: key,
        winnerSessionId: group.winner.sessionId
      });
    }

    const busy = this.#lockGroup(key, 'start');
    if (busy) return busy;

    const operation = this.#runStartGroup(key, group);
    if (wait === false) {
      // NOT AWAITED: the caller is answered now, and the operation reports itself when it is done.
      operation.catch((error) => {
        this.#log.problem('session', {
          step: 'group-start-crashed',
          groupId: key,
          message: String(error?.message ?? error).slice(0, 200)
        });
      });
      return { ok: true, accepted: true, groupId: key, operation: 'start', group: this.groupStatus(key) };
    }
    return operation;
  }

  /** The work of one `startGroup`, so the route can answer before it finishes. */
  async #runStartGroup(key, group) {
    const results = [];
    try {
      const eligible = group.children.filter((child) => child.state !== store.SESSION_STATES.open);
      const skipped = group.children
        .filter((child) => child.state === store.SESSION_STATES.open)
        .map((child) => ({ sessionId: child.id, ok: true, skipped: true, reason: 'already_open' }));

      // EVERY ELIGIBLE CHILD IS ASKED AT ONCE — the requests are issued before any of them is awaited.
      const settled = await Promise.allSettled(eligible.map((child) => this.start(child.id)));
      eligible.forEach((child, index) => {
        const answer = settled[index];
        if (answer.status === 'fulfilled') {
          results.push({
            sessionId: child.id,
            ok: answer.value?.ok === true,
            error: answer.value?.error ?? null,
            message: answer.value?.message ?? null
          });
        } else {
          results.push({
            sessionId: child.id,
            ok: false,
            error: 'session_start_failed',
            message: String(answer.reason?.message ?? answer.reason).slice(0, 200)
          });
        }
      });
      results.push(...skipped);
    } catch (error) {
      results.push({
        sessionId: null,
        ok: false,
        error: 'group_start_failed',
        message: String(error?.message ?? error).slice(0, 200)
      });
    } finally {
      this.#groupOps.delete(key);
    }

    const started = results.filter((entry) => entry.ok === true && entry.skipped !== true).length;
    const failed = results.filter((entry) => entry.ok !== true).length;
    const summary = {
      ok: failed === 0,
      groupId: key,
      operation: 'start',
      started,
      failed,
      total: results.length,
      results,
      group: this.groupStatus(key)
    };
    this.#log.info('session', { step: 'group-started', groupId: key, started, failed, total: results.length });
    this.#emit(OBSERVED.groupResult, null, { groupId: key, result: summary, group: summary.group });
    return summary;
  }



  /**
   * STOPS EVERY RUNNING CHILD of one parent — ALL OF THEM AT ONCE, WHATEVER THEY ARE DOING.
   *
   * Same shape as the start: the stops are issued together and settled together, each child's outcome is
   * reported, and one failure cannot keep the others running. A stop keeps everything (record, Chrome profile,
   * proxy reservation), and a child this process never loaded has nothing to close — it is reported as skipped
   * rather than counted as stopped.
   *
   * A STOP IS NEVER REFUSED BECAUSE THE GROUP IS BUSY: it preempts a start that is still opening children (see
   * `#lockGroup`). And it runs in PASSES, because a start can reach its "starting" checkpoint a tick after the
   * operator pressed Stop — the group is read again after each pass, so a child that slipped in is cancelled too.
   * The operator's action always wins: nothing is left coming up behind it.
   */
  async stopGroup(groupId, { wait = true } = {}) {
    const key = String(groupId ?? '');
    const group = this.groupStatus(key);
    if (!group) return refusal('unknown_group', 'that session group does not exist', { groupId: key });

    const busy = this.#lockGroup(key, 'stop');
    if (busy) return busy;

    const operation = this.#runStopGroup(key, group);
    if (wait === false) {
      operation.catch((error) => {
        this.#log.problem('session', {
          step: 'group-stop-crashed',
          groupId: key,
          message: String(error?.message ?? error).slice(0, 200)
        });
      });
      return { ok: true, accepted: true, groupId: key, operation: 'stop', group: this.groupStatus(key) };
    }
    return operation;
  }

  /** The work of one `stopGroup`. */
  async #runStopGroup(key, group) {
    /**
     * WHAT IS REPORTED PER CHILD, keyed by id: a later pass REPLACES an earlier row, because what counts is where
     * the child ENDED — not how many times a start had to be cancelled.
     */
    const reported = new Map();
    const skipped = new Map();
    const results = [];
    let firstPass = true;
    try {
      for (let pass = 0; pass < STOP_PASSES; pass += 1) {
        // THE GROUP IS READ AGAIN ON EVERY PASS: `children` is a reading of the sessions, and a child whose start
        // had not been issued when the operator pressed Stop is not in the first snapshot at all.
        const snapshot = pass === 0 ? group : this.groupStatus(key);
        if (!snapshot) break;
        const children = snapshot.children ?? [];

        /**
         * A CHILD WHOSE START IS STILL IN FLIGHT IS STOPPED TOO.
         *
         * A parent's Stop is the operator saying "not now", and a browser that is still coming up is exactly
         * what that means. Those children are CANCELLED (`force`) rather than waited for, so the answer does not
         * depend on how long a launch takes.
         */
        const starting = (child) => child?.transition === 'starting' && child?.state !== store.SESSION_STATES.open;
        const targets = children.filter(
          (child) => !reported.has(child.id) && (child.state === store.SESSION_STATES.open || starting(child))
        );

        if (firstPass) {
          for (const child of children) {
            if (child.state === store.SESSION_STATES.open || starting(child)) continue;
            skipped.set(child.id, { sessionId: child.id, ok: true, skipped: true, reason: 'not_running' });
          }
          firstPass = false;
        }
        if (targets.length === 0) break;

        const settled = await Promise.allSettled(
          targets.map((child) => this.stop(child.id, { reason: 'stopped', force: true }))
        );
        targets.forEach((child, index) => {
          const answer = settled[index];
          // A CHILD THAT LOOKED IDLE AND TURNED OUT TO BE STARTING IS NOT "SKIPPED": its stop replaces that row,
          // so every child is reported exactly once and the total stays the number of children there are.
          skipped.delete(child.id);
          reported.set(
            child.id,
            answer.status === 'fulfilled'
              ? {
                  sessionId: child.id,
                  ok: answer.value?.ok === true,
                  error: answer.value?.error ?? null,
                  message: answer.value?.message ?? null
                }
              : {
                  sessionId: child.id,
                  ok: false,
                  error: 'session_stop_failed',
                  message: String(answer.reason?.message ?? answer.reason).slice(0, 200)
                }
          );
        });

        // ONE MORE PASS ONLY IF THE GROUP COULD HAVE CHANGED UNDER THIS ONE, and never a busy wait: this is the
        // window in which a start that had not begun reaches a checkpoint it can be cancelled at.
        if (pass < STOP_PASSES - 1) await settleStop();
      }
      results.push(...reported.values(), ...skipped.values());
    } catch (error) {
      results.push({
        sessionId: null,
        ok: false,
        error: 'group_stop_failed',
        message: String(error?.message ?? error).slice(0, 200)
      });
    } finally {
      // THE WINDOW CLOSES HERE, so a start asked for after this stop is a fresh decision by the operator. Only the
      // entry THIS stop wrote is released — a start that was preempted still owns its own until its loop ends.
      this.#groupStops.delete(key);
      if (this.#groupOps.get(key) === 'stop') this.#groupOps.delete(key);
    }

    const stopped = results.filter((entry) => entry.ok === true && entry.skipped !== true).length;
    const failed = results.filter((entry) => entry.ok !== true).length;
    const summary = {
      ok: failed === 0,
      groupId: key,
      operation: 'stop',
      stopped,
      failed,
      total: results.length,
      results,
      group: this.groupStatus(key)
    };
    this.#log.info('session', { step: 'group-stopped', groupId: key, stopped, failed, total: results.length });
    this.#emit(OBSERVED.groupResult, null, { groupId: key, result: summary, group: summary.group });
    return summary;
  }

  /**
   * DELETES A PARENT AND ALL OF ITS CHILDREN — in the only order that cannot leave an orphan.
   *
   *   1. the parent is locked, so no start/stop can interleave;
   *   2. every RUNNING child — including one whose start is still in flight — is stopped CONCURRENTLY and
   *      awaited — a browser that is still up holds its profile directory, and a delete that raced it would fail
   *      halfway;
   *   3. a child that could NOT be stopped aborts the delete: the parent is kept and the failure reported,
   *      because deleting a parent while a child still runs is exactly the orphan this rule forbids;
   *   4. every child is removed through the EXISTING `remove()` (stop, delete its Chrome profile, release its
   *      proxy, delete its row) — there is no second removal path;
   *   5. only when no child row remains does the parent go, with its proxy history.
   *
   * Nothing belonging to another group is touched: the children are the ones THIS parent resolves.
   */
  async deleteGroup(groupId) {
    const key = String(groupId ?? '');
    const group = this.groupStatus(key);
    if (!group) return refusal('unknown_group', 'that session group does not exist', { groupId: key });

    const busy = this.#lockGroup(key, 'delete');
    if (busy) return busy;

    const results = [];
    try {
      // ---- 1/2. STOP WHAT IS RUNNING, ALL AT ONCE, AND WAIT FOR IT.
      // A child whose start is STILL IN FLIGHT is one of them: a delete that left a browser coming up would be the
      // orphan this rule forbids, so it is CANCELLED (`force`) exactly as a group Stop cancels it.
      const starting = (child) => child?.transition === 'starting' && child?.state !== store.SESSION_STATES.open;
      const running = group.children.filter(
        (child) => child.state === store.SESSION_STATES.open || starting(child)
      );
      const stopped = await Promise.allSettled(
        running.map((child) => this.stop(child.id, { reason: 'group_deleted', force: true }))
      );
      const notStopped = [];
      running.forEach((child, index) => {
        const answer = stopped[index];
        const ok = answer.status === 'fulfilled' && answer.value?.ok === true;
        results.push({
          sessionId: child.id,
          action: 'stop',
          ok,
          error: ok ? null : answer.status === 'fulfilled' ? answer.value?.error ?? 'session_stop_failed' : 'stop_crashed',
          message: ok
            ? null
            : answer.status === 'fulfilled'
              ? answer.value?.message ?? ''
              : String(answer.reason?.message ?? answer.reason ?? '')
        });
        if (!ok) notStopped.push(child.id);
      });

      if (notStopped.length > 0) {
        this.#log.warn('session', { step: 'group-delete-aborted', groupId: key, notStopped });
        return {
          ok: false,
          groupId: key,
          operation: 'delete',
          error: 'children_still_running',
          message: 'not every session could be stopped, so nothing was deleted',
          notStopped,
          results,
          group: this.groupStatus(key)
        };
      }

      // ---- 3/4. REMOVE EVERY CHILD, through the one removal lifecycle.
      const remaining = this.#childrenOf(key);
      const removed = await Promise.allSettled(
        remaining.map((child) => this.remove(child.id, { reason: 'group_deleted' }))
      );
      const notRemoved = [];
      remaining.forEach((child, index) => {
        const answer = removed[index];
        const ok = answer.status === 'fulfilled' && answer.value?.ok === true;
        results.push({
          sessionId: child.id,
          action: 'remove',
          ok,
          error: ok ? null : answer.status === 'fulfilled' ? answer.value?.error ?? 'session_remove_failed' : 'remove_crashed',
          message: ok
            ? null
            : answer.status === 'fulfilled'
              ? answer.value?.message ?? ''
              : String(answer.reason?.message ?? answer.reason ?? '')
        });
        if (!ok) notRemoved.push(child.id);
      });

      // ---- 5. THE PARENT ONLY GOES WHEN NOTHING OF IT IS LEFT.
      if (notRemoved.length > 0 || store.childrenOf(key).length > 0) {
        this.#log.problem('session', { step: 'group-delete-incomplete', groupId: key, notRemoved });
        this.#emit(OBSERVED.group, null, { groupId: key, group: this.groupStatus(key) });
        return {
          ok: false,
          groupId: key,
          operation: 'delete',
          error: 'children_not_removed',
          message: 'some sessions could not be deleted, so the group was kept',
          notRemoved,
          results,
          group: this.groupStatus(key)
        };
      }

      store.removeGroup(key);
      this.#releaseOrganizer(key);
      this.#releaseTeam(key);
    } finally {
      this.#groupOps.delete(key);
    }

    const failed = results.filter((entry) => entry.ok !== true).length;
    const summary = {
      ok: failed === 0,
      groupId: key,
      operation: 'delete',
      deleted: results.filter((entry) => entry.action === 'remove' && entry.ok === true).length,
      stopped: results.filter((entry) => entry.action === 'stop' && entry.ok === true).length,
      failed,
      total: results.length,
      results,
      group: null
    };
    this.#log.info('session', { step: 'group-deleted', groupId: key, deleted: summary.deleted, stopped: summary.stopped });
    // The card goes on THIS frame: the group no longer exists, and `removed` says so.
    this.#groupProgressSeen.delete(key);
    this.#emit(OBSERVED.group, null, { groupId: key, group: null, removed: true });
    this.#emit(OBSERVED.groupResult, null, { groupId: key, result: summary, group: null });
    return summary;
  }

  /**
   * ONE CHILD'S PROGRESS MOVED — the parent's aggregate is recomputed and announced, once per real change.
   *
   * THE PARENT IS THE AUTHORITY for group-level progress, so the number a parent card shows is computed HERE,
   * from the children the registry itself reports (`groupStatus`), and announced on the stream the panel
   * already reads (`session.group`). A duplicate report — the same record twice — produces no second frame:
   * the aggregate would be identical, and repainting a card to say the same thing is noise.
   *
   * A child that disappears, is stopped, fails or is re-assigned changes the aggregate through the SAME path:
   * every one of those transitions already pretty-prints a group snapshot, and the ones that did not are
   * covered by `groupStatus()` being derived rather than accumulated.
   */
  #onChildProgress({ groupId = null } = {}) {
    const key = typeof groupId === 'string' && groupId ? groupId : null;
    if (!key) return false;
    const group = this.groupStatus(key);
    if (!group || !group.progress) return false;

    const progress = group.progress;
    /**
     * THE FINGERPRINT INCLUDES THE APPOINTMENTS, so the moment a member's booking report changes the value the main
     * session card shows, the parent frame is announced. Without it a new successful proxy would be stored and never
     * pushed — the card would only catch up on the next step of some other member.
     */
    const fingerprint = `${progress.status}|${progress.current}/${progress.total}|${JSON.stringify(progress.steps)}|${progress.appointmentProxy ?? ''}|${JSON.stringify(group.appointments?.current ?? null)}|${JSON.stringify(group.appointments?.byProfile ?? [])}|${JSON.stringify(group.success ?? null)}|${group.team?.state ?? ''}|${JSON.stringify(group.team?.actionRequired ?? null)}`;

    if (this.#groupProgressSeen.get(key) === fingerprint) return false;
    this.#groupProgressSeen.set(key, fingerprint);

    this.#emit(OBSERVED.group, null, { groupId: key, group });
    return true;
  }

  /**
   * ONE CHILD'S APPOINTMENT BECAME A SUCCESS — the parent remembers WHICH member session did it.
   *
   * THE REFERENCE IS WRITTEN, NOT DERIVED, and that is the point: the aggregate works only while the child is
   * readable. When the main session reaches its final target the siblings are stopped, a restart replaces the
   * process, and the operator still needs to open the member that actually completed the application step. So the
   * session id, its account, its MASKED proxy and its appointment are stored on the parent row, keyed by the
   * authenticated account (`successKeyOf`), one entry per profile.
   *
   * A failed attempt never reaches this method (the session notifies only on a success), so the remembered reference
   * cannot be displaced by a rotation or a refusal. A successful booking through another egress for the SAME account
   * replaces that account's entry — which is what "the successful appointment proxy changed" means.
   */
  #onChildAppointment({ sessionId, groupId, profileId = null, localProfileId = null, appointment = null, at = null } = {}) {
    const groupKey = typeof groupId === 'string' && groupId ? groupId : '';
    const childId = typeof sessionId === 'string' && sessionId ? sessionId : '';
    if (!groupKey || !childId) return null;
    if (!appointment || appointment.hasSuccess !== true) return null;
    if (!appointment.proxyId && !appointment.proxy) return null;

    const entry = {
      key: successKeyOf({ account: appointment.account, localProfileId, profileId }),
      sessionId: childId,
      profileId,
      localProfileId,
      account: appointment.account ?? null,
      proxyId: appointment.proxyId ?? null,
      /** The MASKED address only: the exact string stays in the member's own appointment record. */
      proxy: appointment.proxy ?? null,
      appointment: appointment.appointment ?? null,
      result: appointment.result ?? null,
      usedAt: appointment.usedAt ?? null,
      eventId: appointment.eventId ?? null
    };

    const recorded = store.recordGroupSuccess(groupKey, entry, { at: at ?? this.#iso() });
    if (recorded?.ok === true) {
      this.#log.info('session', {
        step: 'group-success',
        groupId: groupKey,
        sessionId: childId,
        proxyId: entry.proxyId,
        appointment: entry.appointment?.id ?? null
      });
    }
    return recorded;
  }

  /**
   * READS EVERY CHILD'S SUCCESSFUL APPOINTMENT AND WRITES IT ONTO THE PARENT.
   *
   * The live registry is one source, the stored rows another (a child this process has not loaded keeps its
   * appointment record in its row), and both are read here: the reference must be complete when the main session
   * reaches its final target, whichever members happen to be live at that moment. Re-writing an unchanged entry is
   * harmless (it is keyed by the account), so this is safe to run on every completion and after a restart.
   *
   * @returns {number} how many references were written
   */
  #rememberGroupSuccesses(groupId) {
    const key = typeof groupId === 'string' && groupId ? groupId : '';
    if (!key) return 0;

    let written = 0;
    for (const child of this.#childrenOf(key)) {
      const appointment = child?.appointment ?? null;
      if (!appointment || appointment.hasSuccess !== true) continue;
      if (!appointment.proxyId && !appointment.proxy) continue;
      const entry = {
        key: successKeyOf({ account: appointment.account, localProfileId: child.localProfileId ?? null, profileId: child.profileId ?? null }),
        sessionId: child.id,
        profileId: child.profileId ?? null,
        localProfileId: child.localProfileId ?? null,
        account: appointment.account ?? null,
        proxyId: appointment.proxyId ?? null,
        proxy: appointment.proxy ?? null,
        appointment: appointment.appointment ?? null,
        result: appointment.result ?? null,
        usedAt: appointment.usedAt ?? null,
        eventId: appointment.eventId ?? null
      };
      const recorded = store.recordGroupSuccess(key, entry, { at: entry.usedAt ?? this.#iso() });
      if (recorded?.ok === true) written += 1;
    }
    return written;
  }

  /**
   * ONE CHILD COMPLETED ITS WHOLE WORKFLOW — the group's completion rule, run by the registry.
   *
   * THE CLAIM IS ATOMIC (`store.claimGroupWinner`): of two children that finish at nearly the same moment only
   * one updates the row, so only one runs this flow. That is also what makes it idempotent across a restart — a
   * group that already has a winner is never decided again, and the persisted winner is what a reloaded page
   * reads instead of replaying the flow.
   *
   * Then: the winner is announced (the cPanel opens its Profile window), every OTHER running child is stopped
   * CONCURRENTLY, and the outcome is reported. The winner is never stopped and never deleted; a sibling that
   * refuses to stop is reported and never hides the success.
   */
  async #onChildCompleted({ sessionId, groupId, localProfileId = null } = {}) {
    const groupKey = typeof groupId === 'string' ? groupId : '';
    const childId = typeof sessionId === 'string' ? sessionId : '';
    if (!groupKey || !childId) return { ok: false, error: 'no_group' };

    /**
     * THE FINAL TARGET IS WHERE THE REFERENCE MUST ALREADY EXIST.
     *
     * Before the group is decided — before the siblings are stopped and before a reload can replace this process —
     * every member's successful appointment is written onto the parent, keyed by its account. A success recorded
     * before this bookkeeping existed (or by a member whose notification raced this completion) is captured too, so
     * "open the successful session" keeps working after the group is over.
     */
    this.#rememberGroupSuccesses(groupKey);

    // A MEMBER FINISHING ITS WORK IS NOT THE TEAM FINISHING. In a main session that declared a plan, the
    // objective is the TEAM's (`team.evaluate`), and the group rule — claim a winner, stop every sibling —
    // would end the automation with most of its workflow undone. So the rule stands down here, and the
    // member's own completion is announced in the log and in the team view instead.
    if (this.#teams.has(groupKey)) {
      this.#log.info('session', { step: 'organizer-member-completed', groupId: groupKey, sessionId: childId });
      this.#teamMemberCompleted(groupKey, childId);
      return { ok: false, won: false, team: true, groupId: groupKey, sessionId: childId };
    }

    const claim = store.claimGroupWinner(groupKey, childId, { at: this.#iso() });
    if (claim.ok !== true) return { ok: false, error: 'unknown_group', groupId: groupKey };
    if (claim.won !== true) {
      // ANOTHER CHILD WON THIS GROUP ALREADY — this one is a sibling like any other, never a second winner.
      this.#log.info('session', {
        step: 'completion-lost',
        groupId: groupKey,
        sessionId: childId,
        winner: claim.sessionId
      });
      return { ok: false, won: false, groupId: groupKey, winnerSessionId: claim.sessionId };
    }

    const winner = this.groupStatus(groupKey)?.children.find((child) => child.id === childId) ?? null;
    this.#log.info('session', { step: 'group-completed', groupId: groupKey, winner: childId, at: claim.at });

    // THE PANEL IS TOLD FIRST: the completion is a fact from this moment, whatever the stops do next.
    this.#emit(OBSERVED.groupCompleted, this.get(childId) ?? null, {
      groupId: groupKey,
      winner: {
        sessionId: childId,
        localProfileId: localProfileId ?? winner?.localProfileId ?? null,
        label: winner?.label ?? ''
      },
      at: claim.at,
      group: this.groupStatus(groupKey)
    });

    // ---- STOP THE SIBLINGS, ALL AT ONCE. The winner is excluded by construction.
    const siblings = (this.groupStatus(groupKey)?.children ?? []).filter(
      (child) => child.id !== childId && child.state === store.SESSION_STATES.open
    );
    const settled = await Promise.allSettled(siblings.map((child) => this.#stopSibling(child.id)));
    const results = siblings.map((child, index) => {
      const answer = settled[index];
      const ok = answer.status === 'fulfilled' && answer.value?.ok === true;
      if (!ok) {
        this.#log.problem('session', {
          step: 'sibling-stop-failed',
          groupId: groupKey,
          sessionId: child.id,
          code: (answer.status === 'fulfilled' ? answer.value?.error : 'stop_crashed') ?? null
        });
      }
      return {
        sessionId: child.id,
        ok,
        error: ok ? null : answer.status === 'fulfilled' ? answer.value?.error ?? 'stop_failed' : 'stop_crashed',
        message: ok
          ? null
          : answer.status === 'fulfilled'
            ? answer.value?.message ?? ''
            : String(answer.reason?.message ?? answer.reason ?? '')
      };
    });

    const failed = results.filter((entry) => entry.ok !== true).length;
    const summary = {
      ok: failed === 0,
      groupId: groupKey,
      operation: 'completed',
      winnerSessionId: childId,
      stopped: results.filter((entry) => entry.ok === true).length,
      failed,
      total: results.length,
      results,
      group: this.groupStatus(groupKey)
    };
    this.#emit(OBSERVED.groupResult, null, { groupId: groupKey, result: summary, group: summary.group });
    return summary;
  }

  /**
   * STOPS ONE SIBLING THE GROUP NO LONGER NEEDS.
   *
   * The group is decided, so a sibling that is still STARTING is CANCELLED rather than waited for — a browser
   * that comes up a second after the winner finished is a browser nobody wants. Only a sibling already
   * STOPPING is waited out (it owns its own transition), and the stop itself is forced so it can never be
   * refused as busy.
   */
  async #stopSibling(id) {
    const session = this.get(id);
    if (!session) return { ok: true, skipped: true, reason: 'not_loaded' };
    if (session.transition === 'stopping') {
      await this.#untilIdle(session);
    }
    return this.stop(id, { reason: 'group_completed', force: true });
  }

  /** Stops every session (a shutdown). Each becomes STOP, and each record is kept. */
  async stopAll({ reason = 'stopped' } = {}) {
    const open = this.list();
    for (const session of open) await session.stop({ reason, force: true });
    this.#log.info('session', { step: 'stopped-all', stopped: open.length, reason });
    return { ok: true, stopped: open.length };
  }

  /**
   * Ends every RUN without releasing the browser binding.
   *
   * This is what a sign-out does: the sessions stay listed and their tabs stay open, while every
   * read through a payload's facade is refused by the shared authorization rule, because there is no
   * signed-in account any more.
   */
  stopRuns({ reason = 'stopped' } = {}) {
    let stopped = 0;
    for (const session of this.list()) {
      try {
        const result = session.controls.stop({ reason });
        stopped += Number(result?.stopped ?? 0);
      } catch {
        // A coordinator with nothing open.
      }
    }
    this.#log.info('session', { step: 'runs-stopped', stopped, reason });
    return { ok: true, stopped };
  }


  // ---- what the authorizers ask -------------------------------------------

  /** The RUNNING run that owns this page key, as IDENTITY ONLY — or null. */
  activeFor({ tabId, frameId = 0 } = {}) {
    const session = this.#byTab.get(tabId);
    return session ? session.controls.activeFor({ tabId, frameId }) : null;
  }

  /**
   * The session that OWNS this page key (running first, then the most recent recorded run), as
   * IDENTITY ONLY. It authorizes nothing on its own: the shared rule still checks the account, the
   * execution id and the document against it.
   */
  ownerFor({ tabId, frameId = 0 } = {}) {
    const session = this.#byTab.get(tabId);
    return session ? session.controls.ownerFor({ tabId, frameId }) : null;
  }

  /**
   * THE RUN ONE PAGE KEY OWNS — recorded by the session's own coordinator when a run starts.
   *
   * The local server mints the execution id; the document echoes it. The coordinator records it, so the
   * shared authorization rule (`ownerFor`) can resolve the page key and the document.
   */
  adoptRun({ sessionId, tabId, frameId = 0, url = null, executionId = null, pageId = null, payload = null } = {}) {
    const session = this.get(sessionId);
    if (!session) return { ok: false, error: 'unknown_session', message: 'that session does not exist' };
    return session.controls.adopt({
      tabId,
      frameId,
      url,
      executionId,
      pageId,
      payloadId: payload?.payloadId ?? null,
      payloadVersion: payload?.version ?? null,
      profileId: session.profileId ?? null
    });
  }

  /** Ends the run of one page key (a stop). */
  releaseRun({ sessionId, tabId, frameId = 0 } = {}) {
    const session = this.get(sessionId);
    if (!session) return { ok: false, error: 'unknown_session', message: 'that session does not exist' };
    return session.controls.release({ tabId, frameId });
  }

  /** The LOCAL session behind a page key — what a per-session variable override is keyed by. */
  localSessionFor({ tabId } = {}) {
    const session = this.#byTab.get(tabId);
    return session
      ? { id: session.id, mode: session.mode, proxyId: session.proxyId, localProfileId: session.localProfileId }
      : null;
  }

  /** Whether ANY run is in flight. Synchronous on purpose: the proxy manager asks before it changes. */
  hasActive() {
    return this.list().some((session) => session.controls.hasActive() === true);
  }

  /** Whether any explicit start owns its navigation right now. */
  isStarting() {
    return this.list().some((session) => session.controls.isStarting() === true);
  }

  /** A navigation the extension reported, routed to the session that owns the page key. */
  async onNavigation(event) {
    const session = this.#byTab.get(event?.tabId);
    if (!session) return { ok: false, skipped: true, reason: 'unknown_tab' };
    return session.controls.onNavigation(event);
  }

  /** A page the extension reported as closed, routed to its session. */
  onPageClosed(tabId) {
    const session = this.#byTab.get(tabId);
    if (!session) return { ok: true, closed: 0 };
    return session.controls.onPageClosed(tabId);
  }

  /**
   * A NAVIGATION this client observed, decided here.
   *
   * The browser (or the document's own SPA hook) is a reporter: it says "this document is now at this
   * url". Whether that url is eligible, which page it belongs to and which scripts run is decided
   * against the ACTIVE manifest by the run coordinator, so there is exactly one decision-maker and one
   * place the rule lives.
   *
   * `runOnNavigation` is honoured here (not in the browser), which is why the setting keeps working for
   * a page that has no idea the setting exists.
   */
  async pageNavigation({ sessionId, url, tabId = null, transition = null } = {}) {
    const session = this.get(sessionId);
    if (!session) return refusal('unknown_session', 'this client does not hold a live session with that id');

    if (this.#settings().runOnNavigation === false) {
      return { ok: true, skipped: true, reason: 'navigation_runs_disabled', sessionId: session.id };
    }
    if (typeof url !== 'string' || !url) {
      return refusal('invalid_target', 'a navigation needs a url');
    }

    // The runtime keeps what the tab is running; telling it where the tab went is what makes the next
    // `inject()` resolve the page for THIS document rather than the one the session started in.
    session.browser.noteNavigation?.({ url, tabId: Number.isInteger(tabId) ? tabId : null });

    const result = await session.controls.onNavigation({
      tabId: session.tabId,
      frameId: 0,
      url,
      source: 'navigation'
    });

    // THE DOCUMENT THAT IS GONE OWNS NO BUTTONS ANY MORE. A run that really started is a NEW document, so
    // any button an OLDER run registered has no handler here — and a document that re-rendered its own
    // buttons is kept by name (`keepRun`), which is why this cannot wipe the ones just registered.
    if (result?.skipped !== true) {
      session.clearActions({
        reason: 'document_replaced',
        keepRun: result?.session?.executionId ?? null,
        announce: true
      });
    }

    return {
      ok: true,
      sessionId: session.id,
      state: result?.state ?? null,
      skipped: result?.skipped === true,
      reason: result?.reason ?? null,
      transition
    };
  }

  // ---- snapshots -----------------------------------------------------------

  /** The registry snapshot a surface shows. Never a credential. */
  status() {
    const sessions = this.list().map((session) => session.status());
    const countOf = (state) => sessions.filter((entry) => entry.state === state).length;

    // The RUN history table is shared by every session, so one coordinator's view of it is the whole
    // view — the counts are of RUNS (`SESS-*`), not of the local sessions above them.
    const first = this.list()[0] ?? null;
    const runs = first
      ? first.controls.status()
      : { counts: { recorded: 0, open: 0, completed: 0, failed: 0, stopped: 0 }, sessions: [], skips: [] };

    return {
      counts: {
        total: sessions.length,
        open: countOf(store.SESSION_STATES.open),
        idle: countOf(store.SESSION_STATES.idle),
        stop: countOf(store.SESSION_STATES.stop)
      },
      sessions,
      /**
       * THE PARENT CONTAINERS, each with its children and DERIVED counts.
       *
       * A group is a management row: it appears here so a refreshed page can rebuild the container, and its
       * counts are computed from the children at THIS moment (`groupStatus`), never read from a stored field.
       * A standalone session (every session created before groups existed) simply belongs to no group.
       */
      groups: this.groups(),
      runs: { counts: runs.counts, sessions: runs.sessions, skips: runs.skips, inflight: runs.inflight },
      /** WHICH BROWSERS THIS CLIENT IS RUNNING, one per session. No secret, no cookie, no path. */
      browser: this.#browser.status(),
      generation: this.#generation
    };
  }

  /** The persisted history, including sessions this process no longer holds. */
  history() {
    return store.list();
  }

  #iso() {
    return this.#now().toISOString();
  }
}



