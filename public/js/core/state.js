/**
 * The shared read model.
 *
 * The local runtime is the source of truth; this holds the last answer it gave, and nothing else.
 * Every page reads from here when it needs "the current" account/payload/sessions/proxies; the pages
 * that need a document the shell does not keep (one session's variables, one message) read it
 * themselves.
 *
 * Two rules that matter:
 *
 *   1. ONE refresh at a time is authoritative. Each refresh takes a token, and a slower answer that
 *      arrives after a newer one is DISCARDED — a page can never be filled with stale data because a
 *      request was slow.
 *   2. A failed document is RECORDED, never thrown away. `errors[key]` says which read failed, so a
 *      page can show an honest error for its own panel while the rest of the shell stays alive.
 */

import { api } from './api.js';
import { sessionState } from './session-state.js';

/**
 * The documents the shell keeps, and the route that fills each one.
 *
 * `sessions` is the AGGREGATE document (counts, runs) — the session RECORDS it also carries are handed
 * to `core/session-state.js`, which is the one place a session's live state lives. A page reads a
 * session from there; it never keeps a second copy of one.
 */
const SOURCES = {
  status: '/api/status',
  auth: '/api/auth',
  sessions: '/api/sessions',
  payloads: '/api/payloads',
  proxies: '/api/proxies',
  gmail: '/api/gmail/status'
};

/**
 * Structural equality for two answers from the SAME route.
 *
 * JSON is the wire format and the server serializes a document the same way every time, so comparing the
 * serialized form is exact — and it is what lets an unchanged document keep its OBJECT IDENTITY. A page
 * can then skip a repaint with `===`, which is the whole point: no new object, no reason to touch the DOM.
 */
function sameDocument(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function createStore() {
  let token = 0;
  const listeners = new Set();

  const store = {
    data: { status: null, auth: null, sessions: null, payloads: null, proxies: null, gmail: null },
    errors: {},
    /** Set while a refresh is in flight, so a page can show a spinner instead of starting a second. */
    loading: false,

    /**
     * THE SELECTED PROFILE — the ONE value the Profiles page writes and the Variables tab reads.
     *
     * It lives here rather than inside a page because two surfaces must agree about it: the Profiles tab
     * chooses it, the Variables tab consumes it, and neither keeps a second copy that could disagree.
     * An id that no longer exists is not a selection — the Profiles page replaces it on its next read.
     */
    selectedProfileId: '',

    /**
     * Selects one profile and tells whoever reads it.
     *
     * Setting the same id again is not a change, so nothing is repainted and nothing is re-read. Only the
     * Profiles page calls this; the Variables tab reads `selectedProfileId` and never writes it.
     */
    selectProfile(id) {
      const next = typeof id === 'string' ? id : '';
      if (store.selectedProfileId === next) return store.selectedProfileId;
      store.selectedProfileId = next;
      notify(['selectedProfileId']);
      return store.selectedProfileId;
    },

    /**
     * A VIEW ANOTHER PAGE ASKED THE PROFILES PAGE TO OPEN — `{ profileId, tab }`, or null.
     *
     * THE EXISTING PROFILE WINDOW, REACHED FROM ELSEWHERE. A session that completes its workflow has to make its
     * profile visible, and the Profiles page already owns that view (a profile selected + its Variables tab). So
     * the request is left here, the router navigates there, and the page reads it on its first paint — no
     * second viewer, no URL parameters and no server route invented for it.
     */
    pendingProfileView: null,

    /** Asks the Profiles page to open one profile's view. Read (and cleared) on its next paint. */
    requestProfileView(profileId, tab = 'variables') {
      const id = typeof profileId === 'string' && profileId ? profileId : '';
      if (!id) return null;
      store.pendingProfileView = { profileId: id, tab: tab === 'profiles' ? 'profiles' : 'variables' };
      return store.pendingProfileView;
    },

    /** Takes the pending request, if any, and clears it — a view is opened once. */
    takeProfileView() {
      const requested = store.pendingProfileView;
      store.pendingProfileView = null;
      return requested ?? null;
    },

    /** Subscribes to changes; returns the unsubscribe function. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * Re-reads every shared document.
     *
     * The reads are independent: one failing does not cancel the others, and its previous value is kept
     * so a transient failure does not empty a page that was showing real data a second ago.
     */
    /**
     * Re-reads every shared document, and tells the surfaces ONLY what actually changed.
     *
     * THREE RULES, and each one removes a repaint:
     *   1. ONE refresh at a time — a slow answer is not doubled by the next tick;
     *   2. an unchanged document is NOT written, so it keeps its object identity;
     *   3. a refresh that changed nothing does not notify at all — no listener runs, so nothing can
     *      repaint. `changed` names the documents that did move.
     *
     * @returns {Promise<{changed: string[]}>}
     */
    async refresh() {
      // A refresh is already in flight: its answer is newer than anything this one could return.
      if (store.loading === true) return { changed: [] };

      const mine = ++token;
      // The sequence the session read starts at: a frame that arrives while it is in flight is newer than
      // its answer, and `applyDocument` keeps it.
      const sessionsSince = sessionState.seq();
      store.loading = true;

      const results = await Promise.all(
        Object.entries(SOURCES).map(async ([key, path]) => {
          try {
            return { key, value: await api.get(path), error: null };
          } catch (error) {
            return { key, value: null, error: error?.message ?? 'the request failed' };
          }
        })
      );

      // A newer refresh started while this one was in flight: its answer is the one to keep.
      if (mine !== token) {
        store.loading = false;
        return { changed: [] };
      }

      const next = { ...store.data };
      const errors = { ...store.errors };
      const changed = [];

      for (const result of results) {
        if (result.error === null) {
          // SAME BYTES → SAME OBJECT: nothing is written, and the key is not reported.
          if (sameDocument(store.data[result.key], result.value)) continue;
          next[result.key] = result.value;
          changed.push(result.key);
        } else if (store.errors[result.key] !== result.error) {
          errors[result.key] = result.error;
          changed.push(result.key);
        }
      }

      // A document that RECOVERED is a change too: the error it was showing has to go.
      for (const [key, error] of Object.entries(errors)) {
        const answered = results.find((result) => result.key === key);
        if (answered && answered.error === null) {
          delete errors[key];
          if (!changed.includes(key)) changed.push(key);
        }
      }

      store.errors = errors;
      store.loading = false;

      // NOTHING MOVED: no write, no notification, no repaint anywhere.
      if (changed.length === 0) return { changed };

      store.data = next;
      // The session records go to the ONE state layer, and only when that document really moved.
      if (changed.includes('sessions')) {
        sessionState.applyDocument(store.data.sessions, { since: sessionsSince });
      }

      notify(changed);
      return { changed };
    },
    /** The account snapshot, or null before the first read. */
    get account() {
      return store.data.auth?.account ?? null;
    },

    /**
     * Forgets everything the shell read.
     *
     * Called on sign-out: account, payloads, sessions, proxies and the mailbox are one user's state, and
     * none of it may survive into the next one — or into the login screen. The in-flight refresh token is
     * bumped so a slow answer cannot repopulate what was just cleared.
     */
    reset() {
      token += 1;
      store.data = { status: null, auth: null, sessions: null, payloads: null, proxies: null, gmail: null };
      store.errors = {};
      store.loading = false;
      // The selected profile is one user's choice on this machine: it does not survive a sign-out either.
      store.selectedProfileId = '';
      // Neither does a view another page asked for on their behalf.
      store.pendingProfileView = null;
      // The session records belong to the account that just left: nothing of them may survive it.
      sessionState.reset();
      notify(Object.keys(store.data));
      return store.data;
    },

    /** One session by id — read from the ONE session state layer, never from a second copy. */
    session(id) {
      return sessionState.get(id);
    },

    /** One proxy by id, from the last read. */
    proxy(id) {
      return (store.data.proxies?.proxies ?? []).find((entry) => entry.id === id) ?? null;
    },

    /** The proxy label for an id, falling back to the id itself. */
    proxyLabel(id) {
      if (!id) return null;
      return store.proxy(id)?.label || id;
    }
  };

  /**
   * Tells every subscriber, and says WHICH documents moved.
   *
   * The second argument is the change set: a surface that renders one document returns immediately when
   * its key is not in it, so an unrelated refresh costs it nothing.
   */
  function notify(changed = []) {
    for (const listener of [...listeners]) {
      try {
        listener(store, { changed });
      } catch {
        // A broken listener must not stop the others.
      }
    }
  }
  return store;
}

export const store = createStore();
