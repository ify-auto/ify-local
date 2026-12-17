/**
 * The LONG-LIVED session record — the local session a user creates and drives.
 *
 * TWO different things are called "session" in this client, and they are deliberately kept apart:
 *
 *   `sessions`            one automation RUN, in the contract's `SESS-*` shape. This is what the
 *                         server records, and what `session_skips` and the run history describe.
 *   `automation_sessions` one LOCAL SESSION: the workflow binding a user creates, starts and stops,
 *                         carried out by one persistent Playwright-controlled Chrome. This table.
 *
 * Only the second one survives between runs, so it is the only one a management surface needs in
 * order to start, stop and delete a session.
 *
 * THREE STATES, AND ONLY THREE. They describe the session's BROWSER, which is the thing that is
 * actually open or closed — not a UI mood:
 *
 *   IDLE   the session exists; its browser is not open.
 *   OPEN   the browser is open and the payload ran in the page.
 *   STOP   the operator stopped it; the browser was closed and the record is kept.
 *
 * Nothing else is persisted as a state. A transition in flight and the last error are details held by the
 * running object and reported beside the state, never stored as a state of their own — that is what used to
 * let a session sit in a state no surface could explain. The automation's PROGRESS RECORD is persisted
 * alongside the state (migration 17) because it belongs to the session card, not to the process.
 */

import { randomUUID } from 'node:crypto';

import * as db from '../sqlite/index.js';

/** The two modes a session may run in. Anything else is refused, never coerced. */
export const SESSION_MODES = Object.freeze(['headful', 'headless']);

/** The three public states, and their persisted spelling. */
export const SESSION_STATES = Object.freeze({
  idle: 'IDLE',
  open: 'OPEN',
  stop: 'STOP'
});

export const STATE_VALUES = Object.freeze(Object.values(SESSION_STATES));

/**
 * A state this build understands, or `IDLE`.
 *
 * Rows written before this hotfix carry `idle`, `starting`, `open`, `failed` or `closed`. They are
 * READ through this mapping rather than guessed at by every reader, and migration 12 rewrites them in
 * place so the database itself only ever holds the three public states.
 */
export function normalizeState(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'open') return SESSION_STATES.open;
  if (raw === 'stop' || raw === 'closed') return SESSION_STATES.stop;
  return SESSION_STATES.idle;
}

/** How many sessions are listed at most — a page cap, not a limit on how many may exist. */
export const SESSION_LIMIT = 50;

/** A fresh local session id. Never the contract's `SESS-*` shape, so the two cannot be confused. */
export function newSessionId(generate = randomUUID) {
  return `SESSION-${String(generate()).replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

const COLUMNS = `id, label, mode, state, proxy_id, payload_id, tab_id, url,
                 profile_id, local_profile_id,
                 started_at, created_at, updated_at, closed_at, error, progress, blocked_until,
                 group_id, appointment`;


const rowToRecord = (row) =>
  row
    ? {
        id: row.id,
        label: row.label,
        mode: row.mode,
        state: normalizeState(row.state),
        proxyId: row.proxy_id,
        payloadId: row.payload_id,
        tabId: row.tab_id,
        url: row.url,
        profileId: row.profile_id,
        // The LOCAL profile whose variables, mailbox and OAuth this session runs with. NULL means the
        // installation root (the pre-profile behaviour), never "some other profile".
        localProfileId: row.local_profile_id,
        // THE PARENT CONTAINER this session was created under, or NULL for a standalone session. A group is
        // a management grouping only — it owns no browser, no proxy and no run.
        groupId: row.group_id ?? null,

        // When the session's browser was last successfully opened, distinct from when the record was
        // created. NULL until its first successful start.
        startedAt: row.started_at ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        // When its stream was last closed (a stop, or a previous process ending). NULL if never closed.
        stoppedAt: row.closed_at ?? null,
        error: db.readJson(row.error, null),
        // THE PROGRESS RECORD the payload reported, kept for as long as the session row exists.
        progress: db.readJson(row.progress, null),
        /**
         * THE APPOINTMENT PROXY RECORD — the egress that actually created this account's appointment, and the
         * appointment it produced (`session/appointment.js`). It is a SEPARATE fact from `progress`: it is written
         * only by a confirmed booking report, it survives every later step, rotation and failure, and it is what
         * the main session aggregates per account. `null` means nothing was ever reported.
         */
        appointment: db.readJson(row.appointment, null),

        // THE SITE'S COOLDOWN: the instant before which this session must not navigate again. NULL when no
        // hold is in force — including after an expired one, which the session clears when it reads it.
        blockedUntil: row.blocked_until ?? null
      }
    : null;

/** Every stored session, newest first. */
export function list(limit = SESSION_LIMIT) {
  return db
    .get()
    .prepare(`SELECT ${COLUMNS} FROM automation_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(limit)
    .map(rowToRecord);
}

/** One stored session, or null. */
export function get(id) {
  return rowToRecord(db.get().prepare(`SELECT ${COLUMNS} FROM automation_sessions WHERE id = ?`).get(String(id ?? '')));
}

/**
 * Writes (or replaces) one session record.
 *
 * There is no data policy any more: a session is kept until it is explicitly deleted, so saving a row
 * never deletes anything.
 */
export function save(record) {
  db.get()
    .prepare(
      `INSERT INTO automation_sessions
         (id, label, mode, state, proxy_id, payload_id, tab_id, url,
          profile_id, local_profile_id, started_at,
          created_at, updated_at, closed_at, error, progress, blocked_until, group_id, appointment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         label = excluded.label, mode = excluded.mode, state = excluded.state,
         proxy_id = excluded.proxy_id, payload_id = excluded.payload_id, tab_id = excluded.tab_id,
         url = excluded.url, profile_id = excluded.profile_id,
         local_profile_id = excluded.local_profile_id,
         started_at = excluded.started_at, updated_at = excluded.updated_at,
         closed_at = excluded.closed_at, error = excluded.error,
         progress = excluded.progress, blocked_until = excluded.blocked_until,
         group_id = excluded.group_id, appointment = excluded.appointment`
    )
    .run(
      record.id,
      record.label ?? '',
      record.mode,
      normalizeState(record.state),
      record.proxyId ?? null,
      record.payloadId ?? null,
      Number.isInteger(record.tabId) ? record.tabId : null,
      record.url ?? null,
      record.profileId ?? null,
      record.localProfileId ?? null,
      record.startedAt ?? null,
      record.createdAt,
      record.updatedAt,
      record.stoppedAt ?? null,
      record.error ? db.writeJson(record.error) : null,
      record.progress ? db.writeJson(record.progress) : null,
      record.blockedUntil ?? null,
      record.groupId ?? null,
      record.appointment ? db.writeJson(record.appointment) : null
    );

  return record;
}

/** Removes one session row (its variable overrides and proxy usage go with it). */
export function remove(id) {
  const key = String(id ?? '');
  db.tx(() => {
    db.get().prepare('DELETE FROM session_variables WHERE session_id = ?').run(key);
    db.get().prepare('DELETE FROM proxy_usage WHERE session_id = ?').run(key);
    db.get().prepare('DELETE FROM automation_sessions WHERE id = ?').run(key);
  });
  return { ok: true, removed: key };
}

/**
 * Returns every session left OPEN by a previous process to IDLE.
 *
 * The stream does not survive a restart, so a row that still says OPEN is a lie the next process would
 * repeat. The sweep corrects the state once, at boot, and keeps the record — an abandoned session is
 * never deleted here.
 */
export function closeAbandoned({ at = new Date().toISOString(), reason = 'process_restarted' } = {}) {
  const result = db
    .get()
    .prepare(
      `UPDATE automation_sessions
          SET state = ?, updated_at = ?, closed_at = ?, error = ?
        WHERE state NOT IN (?, ?)`
    )
    .run(
      SESSION_STATES.idle,
      at,
      at,
      db.writeJson({ code: reason, message: 'the local process restarted, so the session stream is closed' }),
      SESSION_STATES.idle,
      SESSION_STATES.stop
    );
  return { ok: true, closed: Number(result?.changes ?? 0) };
}

// ---------------------------------------------------------------------------
// THE PARENT CONTAINERS (session groups)
//
// A group is the MANAGEMENT row of a batch of sessions created in one operation. It is persisted so the
// grouping survives a refresh, a panel navigation and a process restart, and it stores NOTHING about a
// browser, a proxy or a run: those belong to the child sessions, and every count a surface shows is
// derived from them (`SessionManager#groupStatus`).
// ---------------------------------------------------------------------------

/** A fresh parent id. Deliberately a different prefix, so a group can never be mistaken for a session. */
export function newGroupId(generate = randomUUID) {
  return `GROUP-${String(generate()).replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

const GROUP_COLUMNS = `id, label, mode, local_profile_id, include_proxy, created_at, updated_at,
                       winner_session_id, completed_at, success_session_id, success_at, success_by_profile`;

const rowToGroup = (row) =>
  row
    ? {
        id: row.id,
        label: row.label,
        mode: row.mode,
        localProfileId: row.local_profile_id ?? null,
        includeProxy: row.include_proxy === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        /**
         * THE CHILD THAT COMPLETED THE WHOLE WORKFLOW FIRST, and when — or null.
         *
         * Persisted so the group's completion is a fact and not a memory: the flow runs once, is not repeated
         * after a restart, and a second child that finishes at nearly the same moment cannot start one too.
         */
        winnerSessionId: row.winner_session_id ?? null,
        completedAt: row.completed_at ?? null,

        /**
         * THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP — the primary reference (the account whose
         * appointment the card headlines), when it was last confirmed, and the map of EVERY account's reference.
         *
         * It is written the moment a success is established (`recordGroupSuccess`) and read by `groupStatus()`, so
         * the parent can name and open the member that really created an appointment even when that member's own row
         * is no longer loaded, the group finished, or the process restarted.
         */
        successSessionId: row.success_session_id ?? null,
        successAt: row.success_at ?? null,
        successByProfile: db.readJson(row.success_by_profile, null)
      }
    : null;

/** Every stored parent, newest first. */
export function listGroups(limit = SESSION_LIMIT) {
  return db
    .get()
    .prepare(`SELECT ${GROUP_COLUMNS} FROM session_groups ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(limit)
    .map(rowToGroup);
}

/** One stored parent, or null. */
export function getGroup(id) {
  return rowToGroup(
    db.get().prepare(`SELECT ${GROUP_COLUMNS} FROM session_groups WHERE id = ?`).get(String(id ?? ''))
  );
}

/** Writes (or replaces) one parent row. */
export function saveGroup(record) {
  db.get()
    .prepare(
      `INSERT INTO session_groups (id, label, mode, local_profile_id, include_proxy, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         label = excluded.label, mode = excluded.mode,
         local_profile_id = excluded.local_profile_id, include_proxy = excluded.include_proxy,
         updated_at = excluded.updated_at`
    )
    .run(
      record.id,
      record.label ?? '',
      record.mode,
      record.localProfileId ?? null,
      record.includeProxy === true ? 1 : 0,
      record.createdAt,
      record.updatedAt
    );
  return record;
}

/** Removes one parent row, and the proxy history that belongs to it. Children are removed by their own path. */
export function removeGroup(id) {
  const key = String(id ?? '');
  db.tx(() => {
    db.get().prepare('DELETE FROM session_group_proxies WHERE group_id = ?').run(key);
    db.get().prepare('DELETE FROM session_groups WHERE id = ?').run(key);
  });
  return { ok: true, removed: key };
}

// ---------------------------------------------------------------------------
// THE EGRESSES A GROUP HAS SPENT
//
// One row per (group, proxy), written whenever a child of the group is given a proxy — at creation and at
// every rotation — and never deleted while the group exists. It is the group's MEMORY of where it has already
// been, which is a different fact from a reservation: a proxy may be free again and still be excluded for
// that group. It survives a restart because it is a row, and it is scoped by `group_id`, so one group's
// history can never constrain another.
// ---------------------------------------------------------------------------

/** Records that one group has spent one proxy. Idempotent: the pair is the key. */
export function recordGroupProxy(groupId, proxyId, { sessionId = null, at = new Date().toISOString() } = {}) {
  const group = String(groupId ?? '');
  const proxy = String(proxyId ?? '');
  if (!group || !proxy) return { ok: false, error: 'invalid_group_proxy' };
  db.get()
    .prepare(
      `INSERT INTO session_group_proxies (group_id, proxy_id, session_id, used_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (group_id, proxy_id) DO UPDATE SET session_id = excluded.session_id`
    )
    .run(group, proxy, sessionId === null ? null : String(sessionId), at);
  return { ok: true, groupId: group, proxyId: proxy };
}

/** Every proxy id this group has spent, oldest first. Ids only — never a credential. */
export function groupProxyHistory(groupId) {
  const group = String(groupId ?? '');
  if (!group) return [];
  return db
    .get()
    .prepare('SELECT proxy_id FROM session_group_proxies WHERE group_id = ? ORDER BY used_at ASC, proxy_id ASC')
    .all(group)
    .map((row) => row.proxy_id);
}

/** How many egresses a group has spent. */
export function groupProxyCount(groupId) {
  const group = String(groupId ?? '');
  if (!group) return 0;
  const row = db.get().prepare('SELECT COUNT(*) AS count FROM session_group_proxies WHERE group_id = ?').get(group);
  return Number(row?.count ?? 0);
}

/**
 * CLAIMS THE GROUP'S COMPLETION FOR ONE CHILD — atomically.
 *
 * The `WHERE winner_session_id IS NULL` is the whole guard: SQLite applies the update to exactly one caller
 * (the others change nothing), so two children whose workflows finish at nearly the same moment cannot both
 * win, and a restarted process cannot win again for a group that already has one. `won` is therefore the
 * single authority a completion flow may act on.
 *
 * @returns {{ok: boolean, won: boolean, groupId: string, sessionId: string|null, at: string|null}}
 */
export function claimGroupWinner(groupId, sessionId, { at = new Date().toISOString() } = {}) {
  const group = String(groupId ?? '');
  const child = String(sessionId ?? '');
  if (!group || !child) return { ok: false, won: false, groupId: group, sessionId: null, at: null };

  db.get()
    .prepare(
      `UPDATE session_groups
          SET winner_session_id = ?, completed_at = ?
        WHERE id = ? AND winner_session_id IS NULL`
    )
    .run(child, at, group);

  const row = db
    .get()
    .prepare('SELECT winner_session_id, completed_at FROM session_groups WHERE id = ?')
    .get(group);
  if (!row) return { ok: false, won: false, groupId: group, sessionId: null, at: null };
  return {
    ok: true,
    won: row.winner_session_id === child,
    groupId: group,
    sessionId: row.winner_session_id ?? null,
    at: row.completed_at ?? null
  };
}

/**
 * THE WINNER A GROUP ALREADY HAS, or null.
 *
 * The client uses it to avoid acting twice: a page that is reloaded (or a surface that reconnects) reads the
 * group and learns the completion already happened, instead of replaying it.
 */
export function groupWinner(groupId) {
  const group = getGroup(groupId);
  return group?.winnerSessionId ? { sessionId: group.winnerSessionId, at: group.completedAt ?? null } : null;
}

/**
 * RECORDS THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP — per authenticated account.
 *
 * WHY THIS WRITE EXISTS AT ALL. The member's own appointment record names it, and the parent derives its aggregate
 * from the children. That derivation stops working the moment the child is no longer readable — the group finished
 * and the member was unloaded, a restart replaced the process, a row was deleted — which is exactly when the
 * operator wants to open the session that actually booked. So the reference is written down HERE, on the parent,
 * keyed by the account, the instant a success is established.
 *
 * The entry replaces the previous one for the SAME account (a later successful booking through another proxy
 * updates the reference), and never touches another account's entry. The caller supplies the key
 * (`session/appointment.js#successKeyOf`), the masked proxy and the appointment — never an unmasked credential.
 *
 * @param {string} groupId
 * @param {object} entry - `{ key, sessionId, profileId?, localProfileId?, account?, proxyId?, proxy?,
 *   appointment?, result?, usedAt?, eventId? }`
 * @param {{at?: string}} [options]
 * @returns {{ok: boolean, groupId: string, key: string|null, sessionId: string|null, at: string|null}}
 */
export function recordGroupSuccess(groupId, entry, { at = new Date().toISOString() } = {}) {
  const group = String(groupId ?? '');
  if (!group) return { ok: false, groupId: group, key: null, sessionId: null, at: null };
  if (!entry || typeof entry !== 'object') return { ok: false, groupId: group, key: null, sessionId: null, at: null };

  const key = typeof entry.key === 'string' && entry.key ? entry.key : null;
  const sessionId = typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null;
  if (!key || !sessionId) return { ok: false, groupId: group, key, sessionId, at: null };

  const row = db
    .get()
    .prepare('SELECT success_by_profile FROM session_groups WHERE id = ?')
    .get(group);
  if (!row) return { ok: false, groupId: group, key, sessionId, at: null };

  const previous = db.readJson(row.success_by_profile, null);
  const map = previous !== null && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
  const instant = typeof at === 'string' && at ? at : new Date().toISOString();

  map[key] = {
    key,
    sessionId,
    profileId: entry.profileId ?? null,
    localProfileId: entry.localProfileId ?? null,
    account: entry.account ?? null,
    proxyId: entry.proxyId ?? null,
    proxy: entry.proxy ?? null,
    appointment: entry.appointment ?? null,
    result: entry.result ?? null,
    usedAt: entry.usedAt ?? null,
    eventId: entry.eventId ?? null,
    at: instant
  };

  db.get()
    .prepare(
      `UPDATE session_groups
          SET success_session_id = ?, success_at = ?, success_by_profile = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(sessionId, instant, db.writeJson(map), instant, group);

  return { ok: true, groupId: group, key, sessionId, at: instant };
}

/**
 * THE SUCCESSFUL MEMBER SESSION REFERENCES a group keeps, as one document:
 * `{ sessionId, at, byProfile: [...] }`. An empty answer names nothing — it never invents a session.
 */
export function groupSuccessMap(groupId) {
  const group = String(groupId ?? '');
  if (!group) return { sessionId: null, at: null, byProfile: [] };
  const row = db
    .get()
    .prepare('SELECT success_session_id, success_at, success_by_profile FROM session_groups WHERE id = ?')
    .get(group);
  if (!row) return { sessionId: null, at: null, byProfile: [] };

  const map = db.readJson(row.success_by_profile, null);
  const byProfile = map !== null && typeof map === 'object' && !Array.isArray(map) ? Object.values(map) : [];
  return {
    sessionId: row.success_session_id ?? null,
    at: row.success_at ?? null,
    byProfile: byProfile.filter((entry) => entry && typeof entry.sessionId === 'string' && entry.sessionId)
  };
}

/** Every session row that belongs to one parent, newest first. */
export function childrenOf(groupId, limit = SESSION_LIMIT) {
  const key = String(groupId ?? '');
  if (!key) return [];
  return db
    .get()
    .prepare(
      `SELECT ${COLUMNS} FROM automation_sessions WHERE group_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`
    )
    .all(key, limit)
    .map(rowToRecord);
}

/** The parent a stored session belongs to, or null (a standalone session). */
export function groupOf(sessionId) {
  const row = db
    .get()
    .prepare('SELECT group_id FROM automation_sessions WHERE id = ?')
    .get(String(sessionId ?? ''));
  return row?.group_id ? getGroup(row.group_id) : null;
}
