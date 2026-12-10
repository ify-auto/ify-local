/**
 * The session controller — the automation-run LIFECYCLE owner.
 *
 * This is the port of the retired `client/sw/sessions.js`. It keeps every rule that module establishes and
 * replaces only the storage: `chrome.storage.local` lists become rows in the local SQLite database.
 *
 * WHAT IT OWNS
 *   start()          an explicit run: decide, then the EXISTING pipeline (inject -> execute)
 *   onNavigation()   one eligible navigation -> the same pipeline
 *   onPageClosed()   the page is gone: its open sessions cannot continue
 *   stop()           an explicit stop (or a sign-out): open sessions end as `stopped`
 *   status()         the non-secret lifecycle snapshot a surface may show
 *
 * SESSIONS ARE CLIENT-OWNED AND REPORT NOTHING TO THE SERVER. The server stores no session table and
 * performs no session lifecycle management (`docs/api.md`, "Events model"): a session id is a
 * client-generated REFERENCE in the approved `SESS-XXXX-XXXX-XXXX-XXXX` format, kept for local
 * bookkeeping and correlation. Emitting events is the PAYLOAD's job — a start, a completion, a
 * failure or a stop here never sends one, and there is no event queue in this module.
 *
 * THE STATE MACHINE (terminal states are final)
 *   (eligible navigation)  -> pending
 *   pending  --inject ok-->            active
 *   pending  --inject refused-->       failed
 *   active   --execute completed-->    completed
 *   active   --execute failed-->       failed
 *   active   --page closed-->          failed (page_gone)
 *   active   --stop / sign-out-->      stopped
 *
 * An INELIGIBLE navigation never creates a session: it is recorded as a bounded SKIP with a reason.
 *
 * THE RUN LIFETIME AND THE DOCUMENT LIFETIME ARE DIFFERENT, and this module keeps them apart: a run
 * that has FINISHED is still the OWNER of its frame (`ownerFor`), so the facade it installed keeps
 * serving declared reads and event reports while the DOCUMENT is open. What ends that is the
 * document's own teardown.
 */

import * as db from '../sqlite/index.js';
import { matchPage } from '../payload/pages.js';
import { log as defaultLog } from '../log.js';

/** The lifecycle states. Terminal states are final. */
export const SESSION_STATES = Object.freeze({
  pending: 'pending',
  active: 'active',
  completed: 'completed',
  failed: 'failed',
  stopped: 'stopped'
});

/** The terminal states, in the order a surface lists them. */
export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'stopped']);

/** Why a navigation did not run. */
export const SKIP_REASONS = Object.freeze({
  invalid_target: 'invalid_target', // no usable tab/frame/url
  not_authorized: 'not_authorized', // no stored account/key, or signed out
  payload_not_ready: 'payload_not_ready', // missing, inactive, blocked or still verifying
  payload_changed: 'payload_changed', // the document runs a different payload version
  proxy_unavailable: 'proxy_unavailable', // a proxy is selected but not available
  unmatched: 'unmatched', // the ACTIVE manifest declares no page for this url
  duplicate: 'duplicate', // this DOCUMENT already ran the payload
  superseded: 'superseded', // a newer navigation replaced this one before it ran
  page_changed: 'page_changed', // the document already runs another declared page
  not_permitted: 'not_permitted' // the local client may not run this url
});

/** The approved session-id shape, mirrored (never invented here). */
export const SESSION_ID_PATTERN = /^SESS-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

/** How many sessions and skips are kept. */
export const HISTORY_LIMIT = 50;
export const SKIP_LIMIT = 20;

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A fresh client-owned session id in the approved `SESS-*` shape. */
export function newSessionId(random = Math.random) {
  const segment = () => {
    let out = '';
    for (let i = 0; i < 4; i += 1) out += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length) % ID_ALPHABET.length];
    return out;
  };
  return `SESS-${segment()}-${segment()}-${segment()}-${segment()}`;
}

/** A run identity, so a stale callback can be told from a current one. */
function newRunId(now, random) {
  return `RUN-${now().getTime().toString(36)}-${Math.floor(random() * 1679616).toString(36)}`;
}

/** The in-memory key for one frame. A session is NEVER keyed globally. */
const frameKey = (tabId, frameId) => `${tabId}:${frameId}`;

/**
 * Whether two urls name the SAME document.
 *
 * The fragment is not part of a document's identity (`#/step-2` is the same document as `#/step-1` in
 * the browser's own model), so it is dropped before comparing — the same rule `runtime.navigate()` uses
 * to decide whether a navigation is a reuse or a reload.
 */
function sameDocument(left, right) {
  const clean = (value) => String(value ?? '').split('#')[0];
  const wanted = clean(right);
  return wanted !== '' && clean(left) === wanted;
}

/**
 * Builds the session controller.
 *
 * @param {object} options
 * @param {object} options.payloads - the payload pipeline (`status`).
 * @param {object} options.runtime - the browser runtime (`inject`, `execute`, `inspect`, `status`).
 * @param {object} options.auth - the account state (`status`, `hasCredentials`).
 * @param {object} [options.proxy] - the proxy controller (`requirement`).
 * @param {(url: string) => boolean} [options.supported] - whether this client may run a url.
 */
export function createSessionController({
  payloads,
  runtime,
  auth,
  proxy = null,
  supported = () => true,
  /**
   * THE FRAME KEY this session's runs are recorded under.
   *
   * It is the LOCAL page key the session manager indexes this session by (`session.tabId`) — and
   * deliberately NOT the Chrome tab id the runtime opens. A payload's request names the frame its
   * SESSION is known by, so a run recorded under a second key would be a frame no request can name:
   * that is how a legitimate declared-variable read was once refused as "another execution's".
   */
  startingTabId = 0,
  now = () => new Date(),
  random = Math.random,
  log = defaultLog,
  limit = HISTORY_LIMIT
} = {}) {
  if (!payloads || typeof payloads.status !== 'function') {
    throw new Error('the session controller needs the payload pipeline');
  }
  if (
    !runtime ||
    typeof runtime.inject !== 'function' ||
    typeof runtime.execute !== 'function' ||
    typeof runtime.inspect !== 'function'
  ) {
    throw new Error('the session controller needs the runtime controller');
  }

  const iso = () => now().toISOString();
  /** The page key this session's runs are recorded under (see `startingTabId`). */
  const pageKey = Number.isInteger(startingTabId) ? startingTabId : 0;
  /** In-flight runs only: `tab:frame` -> { runId, sessionId, url, session }. */
  const inflight = new Map();
  /** frameKey -> the run the SOCKET lane adopted (the `/extension/` runtime's own execution). */
  const adopted = new Map();
  /** True while an explicit `start()` owns the page's navigation (the callback must not double it). */
  let starting = false;
  const problems = [];
  const note = (step, error) => {
    const entry = { step, message: String(error?.message ?? error).slice(0, 160), at: iso() };
    problems.push(entry);
    if (problems.length > 20) problems.shift();
    log.problem('session', { step });
  };

  /** A per-controller token, so recovery is idempotent inside one process life. */
  const generation = `GEN-${now().getTime().toString(36)}-${Math.floor(random() * 1679616).toString(36)}`;
  let sessionCounter = 0;

  /** The public, non-secret shape of a session record. */
  const publicSession = (record) =>
    isPlainObject(record)
      ? {
          id: record.id,
          state: record.state,
          pageId: record.pageId ?? null,
          payloadId: record.payloadId ?? null,
          payloadVersion: record.payloadVersion ?? null,
          profileId: record.profileId ?? null,
          proxyId: record.proxyId ?? null,
          tabId: record.tabId ?? null,
          frameId: record.frameId ?? null,
          url: record.url ?? null,
          executionId: record.executionId ?? null,
          source: record.source ?? null,
          startedAt: record.startedAt ?? null,
          updatedAt: record.updatedAt ?? null,
          finishedAt: record.finishedAt ?? null,
          error: record.error ?? null,
          outcome: record.outcome ?? null
        }
      : null;

  /** One row, in the record shape this module works with (camelCase). */
  const rowToRecord = (row) =>
    row
      ? {
          id: row.id,
          runId: row.run_id,
          state: row.state,
          pageId: row.page_id,
          payloadId: row.payload_id,
          payloadVersion: row.payload_version,
          profileId: row.profile_id,
          proxyId: row.proxy_id,
          tabId: row.tab_id,
          frameId: row.frame_id,
          url: row.url,
          executionId: row.execution_id,
          source: row.source,
          startedAt: row.started_at,
          updatedAt: row.updated_at,
          finishedAt: row.finished_at,
          error: db.readJson(row.error, null),
          outcome: db.readJson(row.outcome, null)
        }
      : null;

  const COLUMNS = `id, run_id, state, page_id, payload_id, payload_version, profile_id, proxy_id, tab_id,
                   frame_id, url, execution_id, source, started_at, updated_at, finished_at, error, outcome`;

  /** The bounded history, newest first. */
  function history() {
    return db
      .get()
      .prepare(`SELECT ${COLUMNS} FROM sessions ORDER BY started_at DESC, rowid DESC LIMIT ?`)
      .all(limit)
      .map(rowToRecord);
  }

  /** The bounded skip list, newest first. */
  function skips() {
    return db
      .get()
      .prepare('SELECT at, tab_id, frame_id, url, reason FROM session_skips ORDER BY at DESC, id DESC LIMIT ?')
      .all(SKIP_LIMIT)
      .map((row) => ({ at: row.at, tabId: row.tab_id, frameId: row.frame_id, url: row.url, reason: row.reason }));
  }

  /** Records one skipped navigation (bounded) — "did not run" is observable too. */
  function recordSkip({ tabId, frameId, url, reason }) {
    db.get()
      .prepare('INSERT INTO session_skips (at, tab_id, frame_id, url, reason) VALUES (?, ?, ?, ?, ?)')
      .run(iso(), tabId ?? null, frameId ?? null, url ?? null, reason);
    db.get()
      .prepare(
        `DELETE FROM session_skips WHERE id NOT IN
           (SELECT id FROM session_skips ORDER BY at DESC, id DESC LIMIT ?)`
      )
      .run(SKIP_LIMIT);
    log.info('session', { step: 'skip', reason, tabId, frameId });
    return { ok: false, skipped: true, reason };
  }

  /** Writes (or replaces) one session record. */
  function saveSession(record) {
    db.get()
      .prepare(
        `INSERT INTO sessions (id, run_id, state, page_id, payload_id, payload_version, profile_id, proxy_id,
                              tab_id, frame_id, url, execution_id, source, started_at, updated_at, finished_at,
                              error, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           state = excluded.state, page_id = excluded.page_id, payload_id = excluded.payload_id,
           payload_version = excluded.payload_version, profile_id = excluded.profile_id,
           proxy_id = excluded.proxy_id, url = excluded.url, execution_id = excluded.execution_id,
           source = excluded.source, updated_at = excluded.updated_at, finished_at = excluded.finished_at,
           error = excluded.error, outcome = excluded.outcome`
      )
      .run(
        record.id,
        record.runId,
        record.state,
        record.pageId ?? null,
        record.payloadId ?? null,
        record.payloadVersion ?? null,
        record.profileId ?? null,
        record.proxyId ?? null,
        record.tabId,
        record.frameId ?? 0,
        record.url,
        record.executionId ?? null,
        record.source ?? null,
        record.startedAt,
        record.updatedAt,
        record.finishedAt ?? null,
        record.error ? db.writeJson(record.error) : null,
        record.outcome ? db.writeJson(record.outcome) : null
      );
    return record;
  }

  /**
   * A session id that no LIVE session already holds. Synchronous on purpose: the id is decided before
   * the frame is claimed, so two events cannot both believe they own the frame.
   */
  function nextSessionId() {
    const taken = new Set([...inflight.values()].map((entry) => entry.sessionId));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      sessionCounter += 1;
      const candidate = newSessionId(random);
      if (!taken.has(candidate)) return candidate;
    }
    const suffix = sessionCounter.toString(36).toUpperCase().padStart(4, '0').slice(-4);
    return `${newSessionId(random).slice(0, -4)}${suffix}`;
  }

  // ---- the gates that decide whether a navigation may run -----------------------

  /** The non-secret page description the router accepts (`matchPage` reads `id`/`match` only). */
  function describePagesOf(pages) {
    if (!Array.isArray(pages)) return [];
    return pages
      .filter((page) => isPlainObject(page))
      .map((page) => ({
        id: page.id ?? null,
        match: Array.isArray(page.match) ? page.match.filter((entry) => typeof entry === 'string') : [],
        script: Array.isArray(page.script) ? page.script.filter((entry) => typeof entry === 'string') : []
      }));
  }

  /**
   * Reads the CURRENT readiness of the things an execution needs: the payload, the account, the proxy
   * and the profile association. Nothing is cached: a navigation is decided against what is true NOW.
   */
  async function readiness() {
    let snapshot = null;
    try {
      snapshot = runtime.status();
    } catch (error) {
      note('runtimeStatus', error);
    }

    // The payload layer is the fallback for READINESS only; without the runtime snapshot there are no
    // pages, so nothing can be routed and nothing runs.
    let fallback = null;
    if (!snapshot) {
      try {
        fallback = payloads.status();
      } catch (error) {
        note('payloadStatus', error);
      }
    }

    const version = snapshot?.payload?.version ?? fallback?.version ?? null;
    const payloadReady =
      (snapshot?.payload?.ready === true || fallback?.ready === true) &&
      typeof version === 'string' &&
      version.length > 0;

    let account = null;
    try {
      account = typeof auth?.status === 'function' ? await auth.status() : null;
    } catch (error) {
      note('authStatus', error);
    }

    const authorized =
      account?.state === 'signed_in' && (typeof auth?.hasCredentials !== 'function' || auth.hasCredentials());
    const profileId = typeof account?.profileId === 'string' && account.profileId ? account.profileId : null;

    // The ACTIVE payload's OWN pages, so a navigation can never be decided against a different page
    // list than the one an injection would use.
    let pages = [];
    const active = typeof payloads.active === 'function' ? payloads.active() : { ok: false };
    if (active.ok === true) pages = describePagesOf(active.record?.manifest?.pages);

    const payloadId = (active.ok === true ? active.id : null) ?? snapshot?.payload?.id ?? fallback?.payloadId ?? null;

    return { payloadReady, authorized, profileId, status: { version, payloadId, pages } };
  }

  /**
   * The frame's OWN document, as the FRAME reports it — the injector's probe, never this process's
   * memory and never a message. A frame the probe cannot reach answers `ok: false` and is treated as
   * "unknown", never as "a duplicate".
   */
  async function inspectFrame(tabId, frameId) {
    try {
      const live = await runtime.inspect({ tabId, frameId });
      return isPlainObject(live) ? live : { ok: false, error: 'frame_unreachable' };
    } catch (error) {
      note('runtimeInspect', error);
      return { ok: false, error: 'frame_unreachable', message: error?.message ?? String(error) };
    }
  }

  /** The most recent RECORDED run for a frame, or null (bookkeeping only, never a gate). */
  function lastRunFor(tabId, frameId) {
    return (
      history().find(
        (entry) => entry?.tabId === tabId && entry?.frameId === frameId && typeof entry?.id === 'string'
      ) ?? null
    );
  }

  /**
   * Decides whether one navigation may run — and creates NOTHING.
   *
   * The order is the documented one: a usable target, the client's site support, the account, the
   * payload, the proxy, the ACTIVE manifest's route, and finally the duplicate guard. Each refusal is
   * a named skip, so "did not run" is never confused with "ran and failed".
   *
   * @param {boolean} [options.document] - whether a document may be inspected for the duplicate guard.
   *   A caller that has NOT navigated yet (`start`, which must claim its run before the browser opens)
   *   passes `false`: there is no document for THIS navigation to compare against, so it applies the
   *   same rule to the document it would reuse, before it claims anything.
   */
  async function decide({ url, tabId, frameId, document = true }) {
    if (!Number.isInteger(tabId) || tabId < 0 || !Number.isInteger(frameId) || frameId < 0) {
      return { ok: false, reason: SKIP_REASONS.invalid_target };
    }
    if (typeof url !== 'string' || url.length === 0) return { ok: false, reason: SKIP_REASONS.invalid_target };
    if (!/^https?:/i.test(url)) return { ok: false, reason: SKIP_REASONS.invalid_target };

    // The client's OWN declaration of what it may run. In the extension this was the manifest's
    // `content_scripts.matches`; locally it is the configured target's own rule, and a url outside it
    // is refused here rather than injected into.
    if (supported(url) !== true) return { ok: false, reason: SKIP_REASONS.not_permitted };

    const { payloadReady, authorized, profileId, status } = await readiness();
    if (!authorized) return { ok: false, reason: SKIP_REASONS.not_authorized };
    if (!payloadReady) return { ok: false, reason: SKIP_REASONS.payload_not_ready };

    // The PROXY gate: a proxy the operator selected must be USABLE — a configuration that is merely
    // saved, or one that failed its last test, is a setup failure with its own reason.
    let proxyState = { required: false, ready: true, activeId: null, reason: null };
    if (proxy && typeof proxy.requirement === 'function') {
      try {
        proxyState = proxy.requirement() ?? proxyState;
      } catch (error) {
        note('proxyRequirement', error);
        proxyState = { required: true, ready: false, activeId: null, reason: SKIP_REASONS.proxy_unavailable };
      }
      if (proxyState.required === true && proxyState.ready !== true) {
        return { ok: false, reason: SKIP_REASONS.proxy_unavailable, proxy: proxyState };
      }
    }

    // The ACTIVE payload's OWN route, by the same `matchPage` rule the injector uses.
    const page = matchPage(url, status?.pages ?? []);
    if (!page?.id) return { ok: false, reason: SKIP_REASONS.unmatched };

    // Duplicate / stale, decided against the DOCUMENT — never against this process's memory or a
    // persisted flag. A frame id is reused by every document that ever occupies it.
    const running = inflight.get(frameKey(tabId, frameId)) ?? null;
    const previous = lastRunFor(tabId, frameId);
    const live = document === false ? null : await inspectFrame(tabId, frameId);
    const liveDocument = live?.ok === true ? live.installed : null;
    const liveExecutionId =
      typeof liveDocument?.executionId === 'string' && liveDocument.executionId ? liveDocument.executionId : null;

    // (a) A run is IN FLIGHT for this url in this frame: it is the same navigation burst (a replayed
    //     event, a redirect chain), or the document this run is injecting into.
    if (
      running !== null &&
      running.url === url &&
      (running.executionId === null || running.executionId === liveExecutionId)
    ) {
      return { ok: false, reason: SKIP_REASONS.duplicate, sessionId: running.sessionId };
    }

    // (b) THIS document has already RUN a delivered script. It does not matter whether the url is the
    //     same (a replayed event) or different (a SPA route change): one execution per context means a
    //     document that has run cannot run again, and a NEW document carries no record at all.
    if (live?.ok === true && live.ran === true) {
      return {
        ok: false,
        reason: SKIP_REASONS.duplicate,
        sessionId: previous?.sessionId ?? running?.sessionId ?? null,
        executionId: liveExecutionId
      };
    }

    return { ok: true, page, status, profileId, proxyId: proxyState.activeId ?? null };
  }

  /** True while `session` is still the run that owns its frame. */
  const isCurrent = (session) => inflight.get(frameKey(session.tabId, session.frameId))?.runId === session.runId;

  /**
   * The state the STORED record already reached, when that state is terminal — or null.
   *
   * THE STORED ROW IS THE AUTHORITY, not this process's copy of the run. An operator's stop writes
   * `stopped` while the pipeline that stop interrupted is still unwinding; without this, the late
   * callback would write over that record (as `failed`) and resurrect a session that no longer
   * exists — including the right to answer for its frame.
   */
  function terminalStateOf(session) {
    const row = db
      .get()
      .prepare('SELECT state FROM sessions WHERE id = ?')
      .get(String(session?.id ?? ''));
    return row && TERMINAL_STATES.includes(row.state) ? row.state : null;
  }

  /** Ends a run that a NEWER navigation replaced. It writes its OWN record, never the newer one. */
  function superseded(session) {
    if (TERMINAL_STATES.includes(session.state)) {
      return { ok: false, superseded: true, session: publicSession(session) };
    }
    const settled = terminalStateOf(session);
    if (settled !== null) {
      // Already ended elsewhere (an explicit stop): its record stands, and this run says so.
      session.state = settled;
      return { ok: false, superseded: true, state: settled, session: publicSession(session) };
    }
    session.state = SESSION_STATES.failed;
    session.updatedAt = iso();
    session.finishedAt = iso();
    session.error = { code: SKIP_REASONS.superseded, message: 'a newer navigation replaced this one' };
    saveSession(session);
    log.info('session', { step: 'superseded', sessionId: session.id, tabId: session.tabId });
    return { ok: false, superseded: true, state: session.state, session: publicSession(session) };
  }

  /** Moves a session to a terminal state and persists it. NO server event is sent. */
  function finish(session, state, extra = {}) {
    // A run the operator already stopped keeps the record that stop wrote (see `terminalStateOf`).
    const settled = terminalStateOf(session);
    if (settled !== null) {
      session.state = settled;
      if (inflight.get(frameKey(session.tabId, session.frameId))?.runId === session.runId) {
        inflight.delete(frameKey(session.tabId, session.frameId));
      }
      log.info('session', { step: 'settled', id: session.id, state: settled, pageId: session.pageId });
      return { ok: settled === SESSION_STATES.completed, state: settled, session: publicSession(session) };
    }
    session.state = state;
    session.updatedAt = iso();
    session.finishedAt = iso();
    if (extra.error) session.error = extra.error;
    if (extra.outcome) session.outcome = extra.outcome;
    saveSession(session);
    if (inflight.get(frameKey(session.tabId, session.frameId))?.runId === session.runId) {
      inflight.delete(frameKey(session.tabId, session.frameId));
    }
    log.info('session', { step: 'settled', id: session.id, state, pageId: session.pageId });
    return { ok: state === SESSION_STATES.completed, state, session: publicSession(session) };
  }

  /**
   * Records a run's execution id the moment the extension HAS it (right after PROFILE).
   *
   * The record is what the shared authorization rule reads (`activeFor`/`ownerFor`), and the payload
   * asks the server for declared variables while it is still inside the PAYLOAD command — so waiting
   * for `inject()` to return would leave the run's own execution id unknown for exactly as long as
   * the payload needs it. The in-flight claim is updated too, so a replayed navigation and the
   * authorizer see the same run.
   */
  function noteExecution(session, { tabId: tab, frameId }, execution = {}, { stamped = true } = {}) {
    const executionId =
      typeof execution?.executionId === 'string' && execution.executionId ? execution.executionId : null;
    if (executionId === null) return null;

    session.executionId = executionId;
    if (typeof execution.pageId === 'string' && execution.pageId) session.pageId = execution.pageId;
    session.updatedAt = iso();
    saveSession(session);

    // THE CLAIM'S ID IS THE "THIS RUN HAS A DOCUMENT" MARKER, not just a copy of the session's. It is set
    // when the injected document has been stamped with the run — never when the run was merely named
    // before the launch — because `decide()` reads it to tell "the same navigation burst" (an id not yet
    // stamped) from "a different run on this frame".
    const claim = inflight.get(frameKey(tab, frameId));
    if (stamped && claim && claim.session === session) claim.executionId = executionId;
    return executionId;
  }

  /**
   * THE ONE ORCHESTRATION PATH: inject through the existing injector, then execute through the
   * existing dispatcher. A live navigation and an explicit start both come through here, so there is
   * no second execution path to keep in step.
   */
  async function runPipeline(session, { tabId: tab, frameId }) {
    // ---- 1. INJECT ----
    let injected = null;
    try {
      injected = await runtime.inject({
        tabId: tab,
        frameId,
        // THE EXECUTION ID EXISTS BEFORE THE PAYLOAD RUNS. PROFILE is the command that hands it to
        // the extension, and the payload (which runs INSIDE the PAYLOAD command) can ask the server
        // for a declared variable in that same run — so the run's record must name its execution id
        // by then, or the payload's own request is decided against a null (or an older) one.
        onExecution: (execution) => noteExecution(session, { tabId: tab, frameId }, execution)
      });
    } catch (error) {
      injected = { ok: false, error: 'injection_failed', message: error?.message ?? String(error) };
    }
    if (!isCurrent(session)) return superseded(session);
    if (injected?.ok !== true) {
      return finish(session, SESSION_STATES.failed, {
        error: {
          code: injected?.error ?? 'injection_failed',
          message: injected?.message ?? 'the runtime could not be injected'
        }
      });
    }

    session.executionId = injected.executionId ?? null;
    session.pageId = injected.pageId ?? session.pageId;
    session.payloadId = injected.payloadId ?? session.payloadId;
    session.payloadVersion = injected.payloadVersion ?? session.payloadVersion;
    session.state = SESSION_STATES.active;
    session.updatedAt = iso();
    saveSession(session);
    if (!isCurrent(session)) return superseded(session);

    // ---- 2. EXECUTE: the approved runtime -> CONTENT -> PAGE path ----
    let executed = null;
    try {
      executed = await runtime.execute({ tabId: tab, frameId });
    } catch (error) {
      executed = { ok: false, error: 'execution_failed', message: error?.message ?? String(error) };
    }
    if (!isCurrent(session)) return superseded(session);

    if (executed?.ok === true && executed.state === SESSION_STATES.completed) {
      return finish(session, SESSION_STATES.completed, { outcome: executed.outcome ?? null });
    }
    return finish(session, SESSION_STATES.failed, {
      error: {
        code: executed?.error ?? 'execution_failed',
        message: executed?.message ?? 'the execution did not complete'
      },
      outcome: executed?.outcome ?? null
    });
  }

  /**
   * CREATES the run record and CLAIMS its frame — and nothing else.
   *
   * It is separate from the pipeline because of WHEN a run has to exist: the document that a start
   * navigates to begins running the payload at document-start, and its first request is decided by the
   * shared authorization rule against the frame's OWNER. A run created after that navigation would be a
   * run the payload cannot name — which is exactly the failure this ordering removes.
   */
  function claimRun({ decision, tabId: tab, frameId = 0, url, source }) {
    const session = {
      id: nextSessionId(),
      runId: newRunId(now, random),
      state: SESSION_STATES.pending,
      payloadId: decision.status?.payloadId ?? null,
      payloadVersion: decision.status?.version ?? null,
      profileId: decision.profileId ?? null,
      proxyId: decision.proxyId ?? null,
      tabId: tab,
      frameId,
      url,
      pageId: decision.page.id,
      executionId: null,
      source,
      startedAt: iso(),
      updatedAt: iso(),
      finishedAt: null,
      error: null,
      outcome: null
    };

    // Claim the frame BEFORE the first await: a second event that arrives while this run is in flight
    // is then decided against THIS run, not against a stale one. The session OBJECT is referenced, not
    // copied, so the authorizer sees the live record — including the execution id the launch reports a
    // moment later.
    inflight.set(frameKey(tab, frameId), {
      runId: session.runId,
      sessionId: session.id,
      url,
      executionId: null,
      session
    });
    saveSession(session);
    log.info('session', { step: 'started', id: session.id, state: session.state, pageId: session.pageId, url });
    return session;
  }

  /**
   * Drops a claim whose browser never came up.
   *
   * Nothing ran, so nothing is recorded: the frame is released and the row written by `claimRun` is
   * removed, leaving the history exactly as it was before the attempt (which is what the start path
   * has always reported).
   */
  function abandonRun(session) {
    if (!session) return;
    const key = frameKey(session.tabId, session.frameId);
    if (inflight.get(key)?.session === session) inflight.delete(key);
    try {
      db.get().prepare('DELETE FROM sessions WHERE id = ?').run(String(session.id));
    } catch (error) {
      note('abandonRun', error);
    }
    log.info('session', { step: 'discarded', id: session.id, tabId: session.tabId, pageId: session.pageId });
  }

  /** Copies the run's final execution id onto the frame's claim (the duplicate guard reads it). */
  function settleClaim(session) {
    const claim = inflight.get(frameKey(session.tabId, session.frameId));
    if (claim && claim.session === session) claim.executionId = session.executionId ?? null;
  }

  /**
   * Handles ONE navigation event. Creates a session only for an ELIGIBLE navigation, and runs it
   * through the same pipeline an explicit start uses.
   */
  async function onNavigation({ tabId: tab, frameId = 0, url, source = 'navigation' } = {}) {
    const decision = await decide({ url, tabId: tab, frameId });
    if (!decision.ok) return recordSkip({ tabId: tab, frameId, url, reason: decision.reason });

    const session = claimRun({ decision, tabId: tab, frameId, url, source });
    const settled = await runPipeline(session, { tabId: tab, frameId });
    // The frame's claim carries the execution id once it is known, so a replayed navigation is
    // decided against the document it actually started.
    settleClaim(session);
    return settled;
  }

  /**
   * STARTS an automation run explicitly: opens the page (if needed), navigates to the configured
   * target, and runs the SAME `onNavigation` pipeline the automatic path uses.
   *
   * A conflicting run is refused rather than doubled: an in-flight run answers `duplicate`, and a
   * document that has already run answers `duplicate` too.
   *
   * The `starting` flag is what keeps this ONE run from being doubled by its own navigation: the
   * `framenavigated` callback asks `isStarting()` and leaves the navigation alone, so the pipeline runs
   * exactly once — here, with `source: 'start'`.
   *
   * THE ORDER IS THE FIX OF THE DOCUMENT-START PROBLEM: the run is CLAIMED and NAMED before the browser
   * opens, because the document the launch creates starts the payload immediately. `open()` reports the
   * minted execution id through `onExecution` before it navigates, and the claim is in `inflight` from
   * that moment — so the payload's very first request is authorized as this run instead of being refused
   * for not naming one.
   */
  async function start({ url = null } = {}) {
    if (inflight.size > 0 || starting === true) {
      return {
        ok: false,
        error: SKIP_REASONS.duplicate,
        message: 'an automation run is already in flight',
        sessions: [...inflight.values()].map((entry) => entry.sessionId)
      };
    }

    // THE URL IS THE MANIFEST'S: the session resolved its target from pages[].target before it called
    // this, and there is no local default to fall back to.
    const target = url;
    if (!target) {
      return { ok: false, error: SKIP_REASONS.invalid_target, message: 'no target url is configured' };
    }

    // A PRE-FLIGHT, before the page is touched: the account, the payload gate, the proxy and the
    // client's own site rule. A refused run must not navigate anywhere — navigating first and then
    // refusing would reload the document before the caller learned it may not run.
    if (supported(target) !== true) {
      return {
        ok: false,
        skipped: true,
        error: SKIP_REASONS.not_permitted,
        reason: SKIP_REASONS.not_permitted,
        message: 'this client may not run that url'
      };
    }

    const preflight = await readiness();
    if (preflight.authorized !== true) {
      return {
        ok: false,
        skipped: true,
        error: SKIP_REASONS.not_authorized,
        reason: SKIP_REASONS.not_authorized,
        message: 'no account is signed in'
      };
    }
    if (preflight.payloadReady !== true) {
      return {
        ok: false,
        skipped: true,
        error: SKIP_REASONS.payload_not_ready,
        reason: SKIP_REASONS.payload_not_ready,
        message: 'no verified payload is ready'
      };
    }
    if (proxy && typeof proxy.requirement === 'function') {
      const proxyState = proxy.requirement();
      if (proxyState?.required === true && proxyState.ready !== true) {
        return {
          ok: false,
          skipped: true,
          error: SKIP_REASONS.proxy_unavailable,
          reason: SKIP_REASONS.proxy_unavailable,
          message: 'the selected proxy is not available',
          proxy: proxyState
        };
      }
    }

    starting = true;
    try {
      // A DOCUMENT THAT WOULD BE REUSED HAS ALREADY RUN THIS PAYLOAD. This is the same duplicate rule
      // `decide()` applies, asked BEFORE the launch because the run must be claimed first: `open()`
      // reuses the page it already has when the target is unchanged, so the document — not a new one —
      // is what the run would inject into. A different url means a fresh document, which may run.
      const live = await inspectFrame(pageKey, 0);
      if (live?.ok === true && live.ran === true && sameDocument(live.url, target)) {
        return recordSkip({ tabId: pageKey, frameId: 0, url: target, reason: SKIP_REASONS.duplicate });
      }

      const decision = await decide({ url: target, tabId: pageKey, frameId: 0, document: false });
      if (!decision.ok) {
        return recordSkip({ tabId: pageKey, frameId: 0, url: target, reason: decision.reason });
      }

      // THE RUN EXISTS BEFORE THE DOCUMENT DOES.
      const session = claimRun({ decision, tabId: pageKey, frameId: 0, url: target, source: 'start' });

      const opened = await runtime.open({
        // Named before the first navigation, and recorded under the frame before the payload runs.
        onExecution: (execution) =>
          noteExecution(session, { tabId: pageKey, frameId: 0 }, execution, { stamped: false })
      });
      if (opened.ok !== true) {
        // NOTHING RAN: the claim is dropped, so the failure leaves the history exactly as it was.
        abandonRun(session);
        // THE RUNTIME'S OWN CODE IS KEPT, so a caller can tell `site_blocked` / `site_cooldown` /
        // `browser_launch_failed` apart instead of seeing one flattened `browser_unavailable`.
        return {
          ok: false,
          error: opened.error ?? 'browser_unavailable',
          message: opened.message ?? 'the browser could not start'
        };
      }

      const navigated = await runtime.navigate(target);
      if (navigated.ok !== true) {
        abandonRun(session);
        return { ok: false, error: navigated.error, message: navigated.message };
      }

      // THE DOCUMENT'S OWN URL, not the one that was asked for: a site that redirects (`/` → `/MAR/`)
      // lands somewhere else, and the session's address is what its card and its page matching show.
      // (Authorization no longer compares addresses — the frame and the profile are the boundary — but
      // recording where the browser actually is keeps the session honest.)
      const landed = navigated.url ?? target;
      if (landed !== session.url) {
        session.url = landed;
        session.updatedAt = iso();
        saveSession(session);
        const claim = inflight.get(frameKey(pageKey, 0));
        if (claim?.session === session) claim.url = landed;
      }

      const settled = await runPipeline(session, { tabId: pageKey, frameId: 0 });
      settleClaim(session);
      return { ...settled, started: settled.skipped !== true, url: landed };
    } finally {
      starting = false;
    }
  }

  /** True while an explicit start owns the page's navigation (the callback must not double it). */
  const isStarting = () => starting === true;

  /** Stops every open run (an explicit stop, or a sign-out). Terminal, and reported. */
  function stop({ reason = 'stopped' } = {}) {
    const open = history().filter((entry) => entry && !TERMINAL_STATES.includes(entry.state));
    for (const record of open) {
      record.state = SESSION_STATES.stopped;
      record.updatedAt = iso();
      record.finishedAt = iso();
      record.error = { code: reason, message: 'the session was stopped' };
      saveSession(record);
    }
    inflight.clear();
    log.info('session', { step: 'stopped', stopped: open.length, reason });
    return { ok: true, stopped: open.length };
  }

  /** The page is gone: its open runs cannot continue, and they end as failures with the reason. */
  function onPageClosed(tab) {
    const open = history().filter((entry) => entry?.tabId === tab && !TERMINAL_STATES.includes(entry.state));
    for (const record of open) {
      record.state = SESSION_STATES.failed;
      record.updatedAt = iso();
      record.finishedAt = iso();
      record.error = { code: 'page_gone', message: 'the page was closed before the session finished' };
      saveSession(record);
    }
    for (const key of [...inflight.keys()]) {
      if (key.startsWith(`${tab}:`)) inflight.delete(key);
    }
    return { ok: true, closed: open.length };
  }

  /** The non-secret lifecycle snapshot a surface may show. */
  function status() {
    const all = history();
    const open = all.filter((entry) => entry && !TERMINAL_STATES.includes(entry.state));
    const countOf = (state) => all.filter((entry) => entry?.state === state).length;

    return {
      counts: {
        recorded: all.length,
        open: open.length,
        completed: countOf(SESSION_STATES.completed),
        failed: countOf(SESSION_STATES.failed),
        stopped: countOf(SESSION_STATES.stopped)
      },
      open: open.map(publicSession),
      sessions: all.slice(0, 10).map(publicSession),
      skips: skips().slice(0, 10),
      inflight: [...inflight.values()].map((entry) => ({
        sessionId: entry.sessionId,
        url: entry.url,
        executionId: entry.executionId ?? null
      })),
      problems: [...problems],
      limits: { history: limit, skips: SKIP_LIMIT },
      generation
    };
  }

  /**
   * The IDENTITY of one session record — the fields a consumer needs in order to authorize a request,
   * and nothing else. ONE projection, used for a LIVE run and for a STORED record alike.
   */
  function identityOf(session) {
    return Object.freeze({
      sessionId: session.id,
      runId: session.runId,
      state: session.state,
      profileId: session.profileId ?? null,
      payloadId: session.payloadId ?? null,
      payloadVersion: session.payloadVersion ?? null,
      executionId: session.executionId ?? null,
      pageId: session.pageId ?? null,
      url: session.url ?? null,
      tabId: session.tabId,
      frameId: session.frameId
    });
  }

  /** The RUNNING session that owns this frame, as IDENTITY ONLY — or null. */
  function activeFor({ tabId, frameId = 0 } = {}) {
    if (!Number.isInteger(tabId)) return null;
    const session = inflight.get(frameKey(tabId, frameId))?.session ?? null;
    return session ? identityOf(session) : null;
  }

  /**
   * The session that OWNS this frame, as IDENTITY ONLY — the RUNNING run when there is one, otherwise
   * the most recent RECORDED run for the frame, or null.
   *
   * It AUTHORIZES NOTHING on its own: it returns identity, and the caller still checks the account,
   * the execution id and the document against it.
   *
   * A STOPPED run owns nothing. A run that finished on its own keeps its frame, because the document
   * the facade was installed into is still open and may still read and report — but an explicit stop
   * is the operator ending that session, and it closes the stream and the tab with it. Letting a
   * stopped run keep answering would be serving a session that no longer exists.
   */
  function ownerFor({ tabId, frameId = 0 } = {}) {
    const running = activeFor({ tabId, frameId });
    if (running) return running;
    if (!Number.isInteger(tabId)) return null;
    // THE MOST RECENT RUN FOR THIS FRAME DECIDES — including when it says STOP. Looking further back
    // would let a session the operator ended keep answering through one of its earlier records.
    const record = history().find((entry) => entry?.tabId === tabId && entry?.frameId === frameId) ?? null;
    if (!record || record.state === SESSION_STATES.stopped) return null;
    return identityOf(record);
  }

  /**
   * ADOPTS an externally-driven run — the `/extension/` socket lane.
   *
   * The local server has always authorized a payload's reads and events against the RUN that owns the page
   * key. On the socket lane the extension drives the tab and the local server sends no injection command, so
   * nothing would create that record. This records exactly the fact the extension reported at CONTROL
   * `start`: "session X is running execution E on page key P, at this url". It AUTHORIZES NOTHING by itself —
   * the shared rule still checks the account, the execution id and the document against this record.
   *
   * The execution id is set ONCE (the id the local server minted); a later report for the same page key only
   * moves the DOCUMENT (the url) forward, which is what a navigation is.
   */
  function adopt({
    tabId,
    frameId = 0,
    url = null,
    executionId = null,
    pageId = null,
    payloadId = null,
    payloadVersion = null,
    profileId = null
  } = {}) {
    if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, reason: 'invalid_target' };
    if (!Number.isInteger(frameId) || frameId < 0) return { ok: false, reason: 'invalid_target' };

    const key = frameKey(tabId, frameId);
    const at = iso();
    let record = adopted.get(key) ?? null;

    if (!record) {
      record = {
        id: nextSessionId(),
        runId: newRunId(now, random),
        state: SESSION_STATES.active,
        payloadId,
        payloadVersion,
        profileId,
        proxyId: null,
        tabId,
        frameId,
        // `url` is NOT NULL in the sessions table; an adopted run starts with no document until the
        // extension reports the first one.
        url: typeof url === 'string' ? url : '',
        pageId,
        executionId: typeof executionId === 'string' && executionId ? executionId : null,
        source: 'socket',
        startedAt: at,
        updatedAt: at,
        finishedAt: null,
        error: null,
        outcome: null
      };
      adopted.set(key, record);
      log.info('session', { step: 'adopted', id: record.id, tabId, frameId, source: 'socket' });
    } else {
      record.url = typeof url === 'string' && url ? url : record.url;
      record.pageId = typeof pageId === 'string' && pageId ? pageId : record.pageId;
      record.payloadId = payloadId ?? record.payloadId;
      record.payloadVersion = payloadVersion ?? record.payloadVersion;
      record.profileId = profileId ?? record.profileId;
      record.updatedAt = at;
    }

    saveSession(record);
    inflight.set(key, {
      runId: record.runId,
      sessionId: record.id,
      url: record.url,
      executionId: record.executionId,
      session: record
    });
    return { ok: true, ...identityOf(record) };
  }

  /** ENDS an adopted run when the socket lane stops its session. The record becomes `stopped`, so it can
   *  answer for nothing afterwards — the same rule an operator's stop applies. */
  function release({ tabId, frameId = 0 } = {}) {
    if (!Number.isInteger(tabId)) return { ok: true, released: false };
    const key = frameKey(tabId, frameId);
    const record = adopted.get(key) ?? null;
    if (!record) return { ok: true, released: false };

    record.state = SESSION_STATES.stopped;
    record.finishedAt = iso();
    record.updatedAt = record.finishedAt;
    saveSession(record);
    adopted.delete(key);
    if (inflight.get(key)?.runId === record.runId) inflight.delete(key);
    log.info('session', { step: 'released', id: record.id, tabId, frameId, source: 'socket' });
    return { ok: true, released: true };
  }

  return {
    start,
    onNavigation,
    /** True while an explicit start owns the page's navigation. */
    isStarting,
    stop,
    onPageClosed,
    status,
    decide,
    adopt,
    release,
    /**
     * Whether a session is RUNNING right now (an in-flight run owns a frame). Synchronous on purpose:
     * the proxy controller asks this before it changes the proxy.
     */
    hasActive: () => inflight.size > 0,
    activeFor,
    ownerFor,
    generation,
    limits: { history: limit, skips: SKIP_LIMIT }
  };
}

