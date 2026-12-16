/**
 * THE SESSION STATE LAYER — the ONE authoritative frontend copy of every session record.
 *
 * WHY IT EXISTS. A session's card is rendered from a snapshot, and three different things produce one:
 * the initial `GET /api/sessions` read, the session stream, and the answer to a start/stop request. When
 * each surface keeps its own copy, they disagree — a card shows IDLE while the server says OPEN, or a
 * loading indicator never clears because the answer that would have cleared it went to another copy.
 *
 * SO: everything that learns a session's state WRITES HERE, and every surface READS HERE.
 *
 *   - `applyDocument`  the one initial read (`/api/sessions`);
 *   - `applyEvent`     one frame off the existing session stream;
 *   - `upsert`         a snapshot from an API answer (start/stop/proxy/create);
 *   - `remove`         a deletion.
 *
 * THE RULES THAT MAKE IT SAFE
 *
 *   1. ONE WRITER PER FACT. This module owns the records; the transport (core/session-stream.js) owns
 *      the EventSource; the pages own nothing but rendering.
 *   2. NEWER WINS. Every write carries a monotonic `seq`. A frame that arrives while the initial read
 *      is still in flight is NOT overwritten by that read's older answer (`applyDocument` takes the seq
 *      the read started at). A snapshot with an older `updatedAt` than the one held is ignored.
 *   3. A DUPLICATE EVENT IS NOT APPLIED TWICE. A re-delivered frame keeps its identity
 *      (`type|sessionId|at`, the `at` the session observer stamps), so the second copy is dropped —
 *      no duplicate step, no duplicate sound, no second repaint.
 *   4. PROGRESS IS A SNAPSHOT, NOT A DIFF. `session.progress` carries the session's whole merged
 *      progress (`src/session/progress.js` owns the merge), so applying it survives a reconnect and
 *      never duplicates a step; that is also why completed steps stay on the card.
 *   5. AN ACTION'S LOADING STATE BELONGS TO THE ACTION. `begin`/`settle`/`fail` are per session and
 *      per request TOKEN: a slow answer cannot clear a newer request, cannot invent a state, and cannot
 *      leave a card stuck — a request that never answers is released by a timeout, and the page is
 *      told so it can re-read the truth from the server.
 *
 * WHAT IT NEVER DOES: fetch, open a stream, touch the DOM, or decide what a browser did. It is pure
 * state, which is why it can be tested without a browser (`test/unit/session-state.test.js`).
 */

/** A request that has not answered by now is not going to; the caller re-reads the truth instead. */
export const PENDING_TIMEOUT_MS = 20000;

/** How many applied event identities are remembered for duplicate suppression. */
export const SEEN_LIMIT = 512;

/** The lifecycle actions a session supports, and the word its card shows while one is in flight. */
export const ACTIONS = Object.freeze({
  start: { transition: 'starting', label: 'Starting' },
  stop: { transition: 'stopping', label: 'Stopping' },
  restart: { transition: 'restarting', label: 'Restarting' }
});

/** The event types the store understands. Anything else is ignored, never guessed at. */
const EVENT_TYPES = Object.freeze([
  'session.created',
  'session.updated',
  'session.state',
  'session.removed',
  'session.progress',
  'proxy.changed',
  'session.group',
  'session.group.result',
  'session.group.completed'
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The instant a snapshot reports, for "newer wins". An unparsable value counts as unknown (0). */
function instantOf(session) {
  const value = session?.updatedAt ?? session?.at ?? null;
  if (typeof value !== 'string' || value === '') return 0;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

/**
 * @param {{ now?: () => number, setTimeout?: Function, clearTimeout?: Function }} [options]
 */
/**
 * Structural equality for two snapshots of the same session.
 *
 * A session document and a stream frame describe the same record, so an identical value is not a change:
 * keeping the OLD object means every surface holding it compares by reference and skips its repaint.
 */
function sameSnapshot(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function createSessionState({ now = () => Date.now(), setTimeout: defer = setTimeout, clearTimeout: cancel = clearTimeout } = {}) {
  /** id → { session, seq } — a record and the sequence number of the write that produced it. */
  const records = new Map();
  /**
   * id → the PARENT CONTAINER snapshot (`GROUP-*`), with the children the server last reported.
   *
   * A parent is NOT a session: it owns no browser, no proxy and no run, so it is held apart from `records`
   * and never merged into it. Its counts are recomputed by the surface that renders it, from the children it
   * actually holds — this map is only the parent's IDENTITY (label, profile, whether proxies were included).
   */
  const groups = new Map();
  /** id → { action, token, at, timer } — the ONE in-flight lifecycle action per session. */
  const pending = new Map();
  /** id → progress, for a progress frame that arrived before its session was known. */
  const buffered = new Map();
  /** Applied event identities, oldest first (bounded). */
  const seen = new Set();
  /** id → the last action's refusal, so a card can explain a failed start without inventing an error. */
  const actionErrors = new Map();

  const listeners = new Set();
  let seq = 0;
  let tokenSeq = 0;

  /** Tells every subscriber what changed. A broken surface must not break the write it is told about. */
  function announce(change, sessionId, session = null) {
    for (const listener of [...listeners]) {
      try {
        listener({ change, sessionId, session });
      } catch {
        // A surface that throws is that surface's problem; the state is already written.
      }
    }
  }

  /** Remembers one event identity without growing without bound. */
  function remember(key) {
    seen.add(key);
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }

  /**
   * Merges one snapshot into a record.
   *
   * @returns {{ applied: boolean, created: boolean, session: object|null }}
   */
  function write(session, { force = false } = {}) {
    const id = typeof session?.id === 'string' ? session.id : '';
    if (!id) return { applied: false, created: false, session: null };

    const current = records.get(id);
    // NEWER WINS: two snapshots of the same session are ordered by the instant the server stamped.
    if (current && force !== true && instantOf(session) < instantOf(current.session)) {
      return { applied: false, created: false, session: current.session };
    }

    // A buffered progress frame this store received before it knew the session is applied now, so an
    // event that arrived before the card existed is not lost.
    const waiting = buffered.get(id) ?? null;
    if (waiting) buffered.delete(id);

    const next = {
      ...(current?.session ?? {}),
      ...session,
      ...(waiting && !isObject(session.progress) ? { progress: waiting } : {})
    };

    // IDENTICAL BYTES ARE NOT A CHANGE. The row keeps the object it already had, so a page holding
    // this session sees the same reference and has no reason to repaint.
    if (current && sameSnapshot(current.session, next)) {
      return { applied: false, created: false, session: current.session };
    }

    records.set(id, { session: next, seq: ++seq });
    return { applied: true, created: !current, session: next };
  }

  /** The buffered progress of a session nobody has described yet, kept until it is. */
  function bufferProgress(id, progress) {
    if (!id || progress === undefined || progress === null) return;
    buffered.set(id, progress);
    if (buffered.size > SEEN_LIMIT) {
      const oldest = buffered.keys().next().value;
      if (oldest !== undefined) buffered.delete(oldest);
    }
  }

  /** The current record's sequence number — what a read that is about to start must not overwrite. */
  const seqOf = (id) => records.get(id)?.seq ?? 0;

  /**
   * Applies ONE frame from the session stream.
   *
   * The frame's own shape is the backend's (`src/session/observer.js`): `{ type, sessionId, session?,
   * progress?, silent?, at }`. Nothing here invents a field, and an unknown type is ignored.
   *
   * @param {object} payload
   * @returns {{ applied: boolean, change: string, sessionId: string, session: object|null, duplicate?: boolean }}
   */
  function applyEvent(payload) {
    const type = typeof payload?.type === 'string' ? payload.type : '';
    if (!EVENT_TYPES.includes(type)) {
      return { applied: false, change: 'ignored', sessionId: '', session: null };
    }

    const sessionId =
      (typeof payload.sessionId === 'string' && payload.sessionId) ||
      (typeof payload.session?.id === 'string' && payload.session.id) ||
      '';

    // THE EVENT'S IDENTITY. `at` is stamped by the observer that published it, so a re-delivered frame
    // is the same event and must not be applied (or heard) twice.
    const identity = `${type}|${sessionId}|${payload.at ?? ''}`;
    if (payload.at && seen.has(identity)) {
      return { applied: false, change: 'duplicate', sessionId, session: records.get(sessionId)?.session ?? null, duplicate: true };
    }
    if (payload.at) remember(identity);

    if (type === 'session.removed') {
      return remove(sessionId);
    }

    // ---- A PARENT CONTAINER --------------------------------------------------------------------------
    //
    // Its snapshot carries identity and the children the server knows; the COUNTS a card shows are derived
    // by the page from the child records it holds, so a group frame can never contradict a session frame.
    if (type === 'session.group') {
      const group = isObject(payload.group) ? payload.group : null;
      const groupId = String(payload.groupId || group?.id || '');
      if (!groupId) return { applied: false, change: 'ignored', sessionId: '', session: null };

      if (payload.removed === true || group === null) {
        const existed = groups.delete(groupId);
        if (existed) announce('groups', groupId, null);
        return { applied: existed, change: 'groups', sessionId: groupId, session: null };
      }

      groups.set(groupId, { ...group, id: groupId });
      announce('groups', groupId, null);
      return { applied: true, change: 'groups', sessionId: groupId, session: null };
    }

    /**
     * THE OUTCOME OF A PARENT-WIDE OPERATION (`start` / `stop` / `delete` / `completed`).
     *
     * It is not a session and it is not the parent's state: it is what the operation DID, per child, and the page
     * turns it into a summary. The child snapshots it implies arrive as their own frames, so nothing here is
     * written into a record.
     */
    if (type === 'session.group.result') {
      const groupId = String(payload.groupId || payload.result?.groupId || '');
      if (!groupId) return { applied: false, change: 'ignored', sessionId: '', session: null };
      if (isObject(payload.group)) groups.set(groupId, { ...payload.group, id: groupId });
      announce('group-result', groupId, isObject(payload.result) ? payload.result : null);
      return { applied: true, change: 'group-result', sessionId: groupId, session: payload.result ?? null };
    }

    /**
     * ONE CHILD COMPLETED THE WHOLE WORKFLOW, so the group is decided.
     *
     * The winner is recorded on the group (the server persists it too) and the surface is told ONCE per group:
     * `change: 'won'` with the winner's session as the payload, which is what the page uses to open that child's
     * Profile window. A frame that repeats the same winner is not a second completion.
     */
    if (type === 'session.group.completed') {
      const groupId = String(payload.groupId || payload.group?.id || '');
      const winnerId = String(payload.winner?.sessionId || '');
      if (!groupId) return { applied: false, change: 'ignored', sessionId: '', session: null };

      const previous = groups.get(groupId) ?? null;
      const nextGroup = isObject(payload.group)
        ? { ...payload.group, id: groupId }
        : {
            ...(previous ?? { id: groupId }),
            winner: winnerId ? { sessionId: winnerId, at: payload.at ?? null } : previous?.winner ?? null
          };
      groups.set(groupId, nextGroup);

      const alreadyKnown = previous?.winner?.sessionId === winnerId && Boolean(winnerId);
      if (alreadyKnown) {
        return { applied: false, change: 'unchanged', sessionId: groupId, session: records.get(winnerId)?.session ?? null };
      }

      announce('groups', groupId, null);
      announce('won', winnerId || groupId, records.get(winnerId)?.session ?? null);
      return { applied: true, change: 'won', sessionId: winnerId || groupId, session: records.get(winnerId)?.session ?? null };
    }

    if (type === 'session.progress') {
      const progress = payload.progress ?? payload.session?.progress ?? null;
      /**
       * THE APPOINTMENT'S OWN PROXY rides the same frame (`session.progress`), so a booking confirmation reaches the
       * card with the report that changed it — never through a second channel that could be missed or applied in a
       * different order. The frame's SNAPSHOT is authoritative when it carries one (its `appointment` is `null` when
       * there is none, which is how a cleared record is removed); `undefined` means the frame did not speak about it
       * and the record's value is left alone.
       */
      const appointment = payload.session?.id
        ? payload.session.appointment ?? null
        : payload.appointment !== undefined
          ? payload.appointment
          : undefined;
      // THE PROGRESS THE RECORD ALREADY HAD, read BEFORE the frame's own snapshot is written: that
      // snapshot carries the new progress, so comparing afterwards would always look like a no-op.
      const before = records.get(sessionId)?.session ?? null;
      // The frame's snapshot is authoritative for the record too (it carries the state the action left
      // it in), so it is written when present — then the progress on top of it.
      let written = { applied: false, session: records.get(sessionId)?.session ?? null };
      if (payload.session?.id) written = write(payload.session);

      const known = records.has(sessionId);
      if (!known) {
        // A session this surface has not learned about yet: keep the progress so the card that is
        // created from the NEXT snapshot already shows it.
        bufferProgress(sessionId, progress);
        return { applied: false, change: 'buffered', sessionId, session: null };
      }

      const current = records.get(sessionId).session;
      const merged = {
        ...current,
        progress,
        ...(appointment !== undefined ? { appointment } : {})
      };
      // THE SAME PROGRESS AND THE SAME APPOINTMENT IS THE SAME CARD: patching it again would rebuild text that is
      // already right.
      const progressSame = sameSnapshot(before ? before.progress ?? null : null, progress);
      const appointmentSame =
        appointment === undefined || sameSnapshot(before ? before.appointment ?? null : null, appointment);
      if (progressSame && appointmentSame) {
        return { applied: false, change: 'unchanged', sessionId, session: current };
      }
      records.set(sessionId, { session: merged, seq: ++seq });
      announce('progress', sessionId, merged);
      return { applied: true, change: 'progress', sessionId, session: merged };
    }


    // session.created / session.updated / session.state / proxy.changed all carry a snapshot.
    if (!payload.session?.id) {
      return { applied: false, change: 'ignored', sessionId, session: records.get(sessionId)?.session ?? null };
    }

    const written = write(payload.session);
    if (!written.applied) {
      return { applied: false, change: 'stale', sessionId, session: written.session };
    }

    // AN AUTHORITATIVE SNAPSHOT ENDS A PENDING ACTION THAT IT CONTRADICTS — the server said what the
    // state now is, so the card must not keep saying "Starting…" over it.
    settleFromSnapshot(sessionId, written.session);

    announce(written.created ? 'created' : 'updated', sessionId, written.session);
    return { applied: true, change: written.created ? 'created' : 'updated', sessionId, session: written.session };
  }

  /**
   * Applies the ONE initial read (`GET /api/sessions`).
   *
   * `since` is the seq the READ STARTED AT. Any record written after that (by the stream) is NEWER than
   * the answer and is kept, so a frame that arrived while the request was in flight cannot be undone by
   * a document that predates it.
   *
   * @param {object} document - `{ sessions: [...] }`, exactly as the route answers.
   * @param {{ since?: number }} [options]
   * @returns {{ added: number, removed: number, kept: number }}
   */
  function applyDocument(document, { since = 0 } = {}) {
    const list = Array.isArray(document?.sessions) ? document.sessions : null;
    const groupList = Array.isArray(document?.groups) ? document.groups : null;
    if (!list) return { added: 0, removed: 0, kept: 0 };

    const incoming = new Set();
    let added = 0;
    let kept = 0;

    for (const session of list) {
      const id = typeof session?.id === 'string' ? session.id : '';
      if (!id) continue;
      incoming.add(id);

      const current = records.get(id);
      // The stream answered a newer truth while this read was in flight: keep it.
      if (current && current.seq > since) {
        kept += 1;
        continue;
      }
      if (write(session, { force: true }).applied) added += 1;
    }

    // A session the document no longer lists is GONE — but only when the stream has not written a newer
    // one (which would mean it was created after this read was answered).
    let removed = 0;
    for (const id of [...records.keys()]) {
      if (incoming.has(id)) continue;
      if (seqOf(id) > since) continue;
      records.delete(id);
      cancelPending(id);
      removed += 1;
    }

    // THE PARENTS. They are not sessions, so they are replaced wholesale by the read (a parent is a stored
    // row, and the read is its authority); a child the group names but this process has not loaded is kept
    // in the group's own `children`, which is what lets a parent card survive a restart.
    let groupsChanged = false;
    if (groupList) {
      const seen = new Set();
      for (const group of groupList) {
        const id = typeof group?.id === 'string' ? group.id : '';
        if (!id) continue;
        seen.add(id);
        groups.set(id, { ...group, id });
        groupsChanged = true;
      }
      for (const id of [...groups.keys()]) {
        if (seen.has(id)) continue;
        groups.delete(id);
        groupsChanged = true;
      }
    }

    // A read that found the same rows is not an event: nothing is announced, so nothing repaints.
    if (added > 0 || removed > 0) announce('init', '', null);
    else if (groupsChanged) announce('groups', '', null);
    return { added, removed, kept, groups: groupsChanged };
  }

  /**
   * Writes one snapshot from an API answer (a start, a stop, a proxy change, a creation).
   *
   * @param {object} session
   * @param {{ force?: boolean }} [options] - `force` for a creation answer, which must win outright.
   */
  function upsert(session, { force = false } = {}) {
    const written = write(session, { force });
    if (!written.applied) return { applied: false, session: written.session };
    settleFromSnapshot(written.session.id, written.session);
    announce(written.created ? 'created' : 'updated', written.session.id, written.session);
    return { applied: true, session: written.session };
  }

  /** Drops one session (a deletion), releasing anything it held. */
  function remove(id) {
    if (!id) return { applied: false, change: 'ignored', sessionId: '', session: null };
    const existed = records.delete(id);
    buffered.delete(id);
    actionErrors.delete(id);
    cancelPending(id);
    if (existed) announce('removed', id, null);
    return { applied: existed, change: 'removed', sessionId: id, session: null };
  }

  // ---- the lifecycle action of one session ---------------------------------

  /** Clears a pending action's timer, without announcing anything. */
  function cancelPending(id) {
    const entry = pending.get(id);
    if (!entry) return;
    if (entry.timer !== null) cancel(entry.timer);
    pending.delete(id);
  }

  /**
   * Begins a start/stop for one session: the card shows its loading state IMMEDIATELY, from this call,
   * BEFORE any request is sent. A second action on a session that already has one in flight is refused
   * (the caller gets `null`), which is what makes a double click harmless.
   *
   * A STOP ALWAYS WINS OVER A START. A launch can take seconds, and the operator must be able to cancel it
   * while it runs — so a `stop` requested over a pending `start` REPLACES it (the start's own answer, when it
   * finally arrives, no longer owns the token and cannot settle anything). No other pair may supersede.
   *
   * @param {string} id
   * @param {'start'|'stop'|'restart'} action
   * @param {{ timeoutMs?: number }} [options]
   * @returns {{ token: number, action: string, transition: string, label: string }|null}
   */
  function begin(id, action, { timeoutMs = PENDING_TIMEOUT_MS } = {}) {
    const spec = ACTIONS[action];
    if (!id || !spec) return null;

    const current = pending.get(id);
    if (current) {
      const supersedes = action === 'stop' && current.action === 'start';
      if (!supersedes) return null;
      // The abandoned action loses its timer and its token, so nothing it reports can reopen the card.
      if (current.timer !== null) cancel(current.timer);
      pending.delete(id);
    }

    const token = (tokenSeq += 1);
    const entry = { action, token, at: now(), timer: null };

    // A REQUEST THAT NEVER ANSWERS MUST NOT FREEZE THE CARD. The timer releases the loading state and
    // tells the surfaces to re-read the session from the server; it never invents a result.
    if (timeoutMs > 0 && typeof defer === 'function') {
      entry.timer = defer(() => {
        const current = pending.get(id);
        if (!current || current.token !== token) return;
        pending.delete(id);
        announce('timeout', id, records.get(id)?.session ?? null);
      }, timeoutMs);
    }

    pending.set(id, entry);
    actionErrors.delete(id);
    announce('action', id, records.get(id)?.session ?? null);
    return { token, action, transition: spec.transition, label: spec.label };
  }

  /**
   * Settles ONE action from its answer.
   *
   * ONLY THE CURRENT TOKEN MAY SETTLE: a slow start that answers after a newer stop was requested is
   * ignored, which is what keeps an older asynchronous answer from overwriting newer session state.
   *
   * @param {string} id
   * @param {number} token - the token `begin` returned.
   * @param {{ ok?: boolean, session?: object|null, message?: string }} [result]
   * @returns {{ settled: boolean, session: object|null }}
   */
  function settle(id, token, { ok = true, session = null, message = '' } = {}) {
    const entry = pending.get(id);
    const mine = Boolean(entry) && entry.token === token;

    if (mine) {
      if (entry.timer !== null) cancel(entry.timer);
      pending.delete(id);
    }

    // The ANSWER's snapshot is authoritative when it is newer than what the store holds; a refusal
    // (`ok: false`) usually still carries the session, because the server is the one that knows.
    if (session?.id) write(session);
    if (ok !== true) actionErrors.set(id, { message: message || 'the action did not complete', at: now() });
    else actionErrors.delete(id);

    const current = records.get(id)?.session ?? null;
    // A refusal and a success both END the loading state; only the current token may end it.
    if (mine) announce(ok === true ? 'settled' : 'refused', id, current);
    return { settled: mine, session: current };
  }

  /**
   * Releases an action that failed at the transport level, so the card cannot stay stuck.
   * The session's own `error` is NOT invented here: a failed REQUEST is not a failed session.
   */
  function fail(id, token, message = '') {
    return settle(id, token, { ok: false, message });
  }

  /**
   * A snapshot that contradicts a pending action ends it: the server's state is the authority, and a
   * missed answer must not leave a card loading forever.
   */
  function settleFromSnapshot(id, session) {
    const entry = pending.get(id);
    if (!entry || !session) return;
    const state = String(session.state ?? '').toUpperCase();
    const contradicts =
      (entry.action === 'start' && state === 'OPEN') ||
      (entry.action === 'stop' && (state === 'STOP' || state === 'IDLE')) ||
      (entry.action === 'restart' && state === 'OPEN');

    if (!contradicts) return;
    if (entry.timer !== null) cancel(entry.timer);
    pending.delete(id);
    announce('settled', id, session);
  }

  /** One session's record, or null. */
  function get(id) {
    return records.get(id)?.session ?? null;
  }

  /** The transition a session's action is in (`starting` / `stopping` / `restarting`), or null. */
  function pendingOf(id) {
    const entry = pending.get(id);
    return entry ? ACTIONS[entry.action]?.transition ?? null : null;
  }

  /** The last action's refusal for a session (`{ message, at }`), or null. */
  function actionError(id) {
    return actionErrors.get(id) ?? null;
  }

  return {
    /** The collection, in the order the server first listed it. */
    list() {
      return [...records.values()].map((entry) => entry.session);
    },
    get,
    has: (id) => records.has(id),

    /**
     * THE PARENT CONTAINERS, newest first. Identity only — a surface derives a parent's counts from the
     * children it holds, so nothing here can disagree with a session.
     */
    groups() {
      return [...groups.values()];
    },

    /** One parent, or null. */
    group(id) {
      return groups.get(String(id ?? '')) ?? null;
    },

    /** Forgets one parent (a delete) — its children are removed through `remove()` by their own frames. */
    removeGroup(id) {
      const key = String(id ?? '');
      const existed = groups.delete(key);
      if (existed) announce('groups', key, null);
      return { applied: existed, change: 'groups', sessionId: key, session: null };
    },

    /**
     * The write sequence for a session (or for the whole store when no id is given). A reader that is
     * about to re-read takes this FIRST and hands it back as `since`.
     */
    seq: (id = '') => (id ? seqOf(id) : seq),

    /** Subscribes to changes; returns the unsubscribe function. */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    applyDocument,
    applyEvent,
    upsert,
    remove,

    begin,
    settle,
    fail,
    pendingOf,
    actionError,

    /** How many sessions the store holds — a count, never a second collection. */
    get size() {
      return records.size;
    },

    /** Forgets everything (a sign-out): records, pending actions, buffered frames and seen ids. */
    reset() {
      for (const id of [...pending.keys()]) cancelPending(id);
      records.clear();
      groups.clear();
      buffered.clear();
      actionErrors.clear();
      seen.clear();
      seq += 1;
      announce('reset', '', null);
      return { ok: true };
    }
  };
}

/**
 * THE shell-wide session state. One instance: the Sessions page, the dashboard and any future surface
 * read the SAME records, so there is nothing to keep in sync.
 */
export const sessionState = createSessionState();

