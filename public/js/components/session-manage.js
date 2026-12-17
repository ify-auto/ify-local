/**
 * THE FULL-SCREEN MANAGE VIEW — every child of one parent, by status.
 *
 * WHY IT EXISTS. The parent card is deliberately compact (seven numbers and four actions), so the children need
 * a place of their own. This is that place: a full-screen frame overlay (the shared modal, `full: true`) holding
 * the SAME session cards the Sessions page uses, filtered by the STATE A CHILD'S RUN REACHED and paginated by the
 * shared card gallery.
 *
 * THE CATEGORIES ARE ABOUT THE RUN, NOT ABOUT THE BROWSER.
 *
 *   Running      the browser is open now
 *   Idle         never started (no run, no outcome)
 *   Stopped      a run the operator stopped
 *   Failed       a run that carries an error and did not complete
 *   Completed    the whole workflow finished successfully
 *
 * "Completed" is decided by the SERVER (`session.completed`, derived from the recorded steps and the final
 * outcome), so a workflow that finished and was then stopped — by the operator, or by the group's own completion
 * rule — stays Completed and is never re-read as Failed.
 */

import { el } from '../core/ui.js';
import { openModal } from '../core/dialog.js';
import { createTabs } from './tabs.js';
import { createCardGallery } from './gallery.js';
import { emptyState } from './states.js';

/** The five categories, in the order the strip shows them. */
export const CATEGORIES = Object.freeze([
  { id: 'running', title: 'Running' },
  { id: 'idle', title: 'Idle' },
  { id: 'stopped', title: 'Stopped' },
  { id: 'failed', title: 'Failed' },
  { id: 'completed', title: 'Completed' }
]);

/**
 * WHICH CATEGORY ONE CHILD BELONGS TO.
 *
 * The order of the questions is the rule:
 *   1. `completed` — the SERVER said the whole workflow finished, and that survives the browser closing;
 *   2. `running`   — the browser is open;
 *   3. `failed`    — it carries an error (a refusal, a launch failure, a crashed run);
 *   4. `stopped`   — it was stopped and nothing says it failed;
 *   5. `idle`      — everything else (never started).
 *
 * @param {object} session
 * @returns {'running'|'idle'|'stopped'|'failed'|'completed'}
 */
export function categoryOf(session) {
  if (!session) return 'idle';
  if (session.completed === true) return 'completed';
  // RUNNING is a LIVE BROWSER as well as the persisted OPEN state: a stale state must not file a session
  // whose Chrome is up under Idle.
  if (session.state === 'OPEN' || session.browser?.open === true || session.browser?.running === true) return 'running';
  if (session.error) return 'failed';
  if (session.state === 'STOP') return 'stopped';
  return 'idle';
}

/**
 * The children, grouped by category, in the order they were given (the group's own order).
 *
 * @param {object[]} sessions
 * @returns {{running: object[], idle: object[], stopped: object[], failed: object[], completed: object[], counts: object}}
 */
export function categorize(sessions = []) {
  const buckets = { running: [], idle: [], stopped: [], failed: [], completed: [] };
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session) continue;
    buckets[categoryOf(session)].push(session);
  }
  const counts = Object.fromEntries(Object.entries(buckets).map(([id, list]) => [id, list.length]));
  return { ...buckets, counts };
}

/** The category to open on when the caller did not name one: the first that holds anything. */
function firstFilled(counts) {
  return CATEGORIES.find((category) => (counts[category.id] ?? 0) > 0)?.id ?? 'running';
}

/**
 * OPENS the full-screen manager for one parent.
 *
 * @param {object} options
 * @param {object} options.group - the parent snapshot.
 * @param {object[]} [options.sessions] - its children (from the one session-state layer).
 * @param {(session: object) => HTMLElement} [options.cardOf] - builds ONE child card (the page's own card).
 * @param {string} [options.category] - the category to open on; the first non-empty one by default.
 * @param {string|null} [options.focusSessionId] - the member the caller came to look at (the successful session):
 *   the category that holds it is selected and its card is marked, so opening a session DISPLAYS that session.
 * @returns {{ update: Function, close: Function, cardFor: Function, isOpen: () => boolean, category: string }}
 */
export function openSessionManage({
  group = null,
  sessions = [],
  cardOf = () => null,
  category = '',
  focusSessionId = null
} = {}) {
  const view = {
    group,
    sessions: Array.isArray(sessions) ? sessions : [],
    cardOf,
    closed: false
  };

  /** THE SESSION THE CALLER ASKED FOR — the one opening this view must show, when it is part of this group. */
  const focusId = typeof focusSessionId === 'string' && focusSessionId ? focusSessionId : null;
  const focusSession = focusId
    ? view.sessions.find((session) => String(session?.id) === focusId) ?? null
    : null;

  const { body, footer, close } = openModal(view.group?.label || view.group?.id || 'Sessions', {
    full: true,
    desc: 'Every session in this group, by the state its run reached.',
    iconName: 'sessions'
  });

  let active = CATEGORIES.some((entry) => entry.id === category)
    ? category
    : focusSession
      ? categoryOf(focusSession)
      : firstFilled(categorize(view.sessions).counts);

  const tabs = createTabs({
    tabs: CATEGORIES.map((entry) => ({ ...entry })),
    ariaLabel: 'Session status',
    className: 'session-manage-tabs',
    initial: active,
    onSelect: (id) => {
      if (id === active) return;
      active = id;
      renderList({ resetPage: true });
    }
  });

  const host = el('div', { class: 'session-manage-host' });
  // The gallery is created ONCE and re-fed: switching a category re-uses it, so the page index, the observer and
  // the CARD NODES are the same objects throughout (no second pagination system, no rebuild of what did not move).
  const gallery = createCardGallery({
    className: 'card-gallery session-gallery session-manage-gallery',
    pagerClassName: 'card-gallery-pager session-pager',
    ariaLabel: 'Sessions in this group',
    minCard: 248,
    gap: 12,
    rowsPerPage: 2,
    label: 'sessions',
    key: (session) => session.id,
    signature: (session) => JSON.stringify(session),
    card: (session) => view.cardOf(session),
    empty: () =>
      emptyState({
        title: 'Nothing in this category',
        message: 'No session of this group is in this state right now.'
      })
  });

  host.append(gallery.grid, gallery.pager);
  body.append(tabs.list, host);

  const closer = el('button', { class: 'btn', type: 'button', text: 'Close' });
  closer.addEventListener('click', () => closeAll());
  footer.append(el('div', { class: 'modal-actions' }, el('span', { class: 'modal-actions-spacer' }), closer));

  /** Closes the overlay, drops the gallery's observer, and stops answering updates. */
  function closeAll() {
    if (view.closed === true) return;
    view.closed = true;
    gallery.destroy();
    tabs.destroy();
    close();
  }

  /** Paints the strip's badges and the current page. */
  function renderList({ resetPage = false } = {}) {
    const buckets = categorize(view.sessions);
    for (const entry of CATEGORIES) tabs.setBadge(entry.id, buckets.counts[entry.id] ?? 0);

    const list = buckets[active] ?? [];
    if (resetPage === true) gallery.goTo(0);
    gallery.render({ items: list });
    markFocus();
    return list.length;
  }

  /**
   * MARKS THE SESSION THIS VIEW WAS OPENED FOR.
   *
   * The card is the member's own (the same component the page uses), so the mark is a CLASS on the node the gallery
   * rendered — nothing is rebuilt and no second highlight system is introduced. `gallery.reveal` turns to the page
   * that holds it, so the session is on screen even when the category has more cards than one page.
   */
  function markFocus() {
    if (!focusId) return null;
    const list = Array.isArray(gallery.items) ? gallery.items : [];
    const index = list.findIndex((session) => String(session?.id) === focusId);
    if (index < 0) return null;
    const node = gallery.reveal(index);
    for (const other of gallery.grid.querySelectorAll('.session-card.is-focus')) {
      other.classList.remove('is-focus');
    }
    if (node) {
      node.classList.add('is-focus');
      if (typeof node.scrollIntoView === 'function') {
        try {
          node.scrollIntoView({ block: 'nearest' });
        } catch {
          /* an element that cannot scroll is still shown */
        }
      }
    }
    return node;
  }

  renderList();

  return {
    /** The overlay is open and answering updates. */
    isOpen: () => view.closed !== true,

    /**
     * APPLIES a newer set of children (the page calls this on every change it holds for this group).
     *
     * The counts always move; the LIST is only re-fed when the membership of the visible category really changed
     * — a progress report inside one child does not touch the gallery at all, and that child's own card is patched
     * by the page through `cardFor()`.
     */
    update({ group: nextGroup = null, sessions: nextSessions = null } = {}) {
      if (view.closed === true) return 0;
      if (nextGroup) {
        view.group = nextGroup;
        const title = body.closest('.modal')?.querySelector('.modal-title');
        if (title) title.textContent = view.group.label || view.group.id || 'Sessions';
      }
      if (Array.isArray(nextSessions)) view.sessions = nextSessions;

      const buckets = categorize(view.sessions);
      for (const entry of CATEGORIES) tabs.setBadge(entry.id, buckets.counts[entry.id] ?? 0);

      const list = buckets[active] ?? [];
      const wanted = list.map((session) => String(session.id)).join('|');
      const shown = gallery.items.map((session) => String(session.id)).join('|');
      if (wanted !== shown) gallery.render({ items: list });
      else if (focusId && gallery.grid.querySelector(`.session-card[data-session="${focusId}"]`) === null) markFocus();
      return list.length;
    },

    /** The card currently rendered for one child, so the page can patch it in place. */
    cardFor(sessionId) {
      if (view.closed === true) return null;
      const id = String(sessionId ?? '');
      for (const node of gallery.grid.querySelectorAll('.session-card')) {
        if (node.dataset.session === id) return node;
      }
      return null;
    },

    /** The category currently shown (a test and the page's own diagnostics read it). */
    get category() {
      return active;
    },

    close: closeAll
  };
}
