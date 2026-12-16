/**
 * Notifications — TWO tabs, TWO responsibilities, ONE page.
 *
 *   Notifications  what the MAIN SERVER said. The existing in-app inbox, unchanged: the same cards,
 *                  the same actions (View data, Remove), the same 24-hour window, the same sound
 *                  ownership (`core/notifications.js`), the same stream. This tab is only re-laid-out:
 *                  its list is paginated with the SHARED pagination so a long inbox never scrolls.
 *   Telegram       the LOCAL server's additional channel: which bot and chat receive alerts, which
 *                  events of the ACTIVE manifest are subscribed, and what happened to each delivery.
 *                  `pages/telegram-panel.js` owns it, and it is mounted when the tab is first shown.
 *
 * WHY THE SPLIT. The two subjects share a page because they share a word — "notifications" — and for
 * no other reason. A Telegram setting is not an inbox entry, and an inbox entry never becomes a
 * Telegram message: the alert channel is fed by the payload's events, not by this inbox.
 *
 * THE INBOX IS BUILT ONCE AND PATCHED, NEVER REBUILT FOR ONE ARRIVAL. The header and the Inbox panel
 * are created when the route renders; a live notification inserts ONE card into the existing grid
 * (and drops the card that fell off the current page, if the page was full). The sound and the unread
 * count belong to the GLOBAL notification center, which stays active on every page.
 *
 * READING: displaying this tab marks the current cards read. A notification that arrives while the
 * tab is hidden, or while the Telegram tab is selected, stays unread until the inbox is visible again.
 */

import { api } from '../core/api.js';
import { el, plural, button, json } from '../core/ui.js';
import { fmtDate, fmtAgo } from '../core/format.js';
import { pageHeader, panel } from '../components/card.js';
import { cardShell, cardHeading, cardFields } from '../components/card-shell.js';
import { actionButton } from '../components/form.js';
import { loadingState, errorState, emptyState } from '../components/states.js';
import { confirmModal, openModal } from '../core/dialog.js';
import { failed, ok } from '../core/notify.js';
import { subscribe, setUnread, refreshUnread } from '../core/notifications.js';
import { createTabs } from '../components/tabs.js';
import { pagination, pageOf, PAGE_SIZE } from '../components/pagination.js';
import { mountTelegramPanel } from './telegram-panel.js';

/** The two tabs, and only the two. */
const TABS = [
  { id: 'notifications', title: 'Notifications', iconName: 'inbox' },
  { id: 'telegram', title: 'Telegram', iconName: 'send' }
];

/** True when the main server sent the event's data object with this notification. */
const hasData = (notification) => notification?.data !== null && notification?.data !== undefined;

/** The empty state, used only when the inbox has no entry at all. */
const inboxEmpty = () =>
  emptyState({
    title: 'No notifications',
    message: 'A message appears here as soon as the main server sends one over the connected socket.',
    iconName: 'inbox'
  });

/**
 * Shows ONE received event data object in the shared modal.
 *
 * THE VALUE IS RENDERED AS IT ARRIVED. It is serialized for display only (indentation and line
 * breaks), never reshaped. It is put in a `<pre>` through `textContent`, so nothing in it can become
 * markup. A value that cannot be rendered still leaves the notification on the page.
 */
function showData(notification) {
  const { body, footer, close } = openModal('Notification data', {
    wide: true,
    desc: `${notification.title} \u00b7 ${notification.event}`,
    iconName: 'inbox'
  });

  let text = '';
  try {
    text = json(notification.data);
  } catch {
    text = '';
  }

  if (typeof text !== 'string' || text.length === 0) {
    body.append(el('p', { class: 'state-msg', text: 'The notification data could not be rendered.' }));
  } else {
    body.append(el('pre', { class: 'code-block', text }));
  }

  footer.append(el('div', { class: 'modal-actions' }, button('Close', { onclick: () => close() })));
}

export default {
  title: 'Notifications',

  async render(root) {
    const actionsHost = el('div', { class: 'page-actions' });
    root.append(
      pageHeader({
        eyebrow: 'Client',
        title: 'Notifications',
        desc: 'Messages the main server sent to this client, and the Telegram channel selected events of this local server can use.',
        actions: [actionsHost]
      })
    );

    // THE INBOX TAB'S OWN STATE. `items` is the whole dataset (newest first); the grid renders ONE
    // page of it. A live arrival edits both, so the page count and the cards never disagree.
    let items = [];
    let page = 0;
    /** The cards on the CURRENT page, by id (Remove and expiry work on what is displayed). */
    const cards = new Map();

    const listHost = el('div', { class: 'record-grid compact notification-grid' });
    const pagerHost = el('div', {});
    const countNode = el('span', { class: 'section-count', text: '\u2026' });

    const inbox = panel({
      title: 'Inbox',
      desc: 'Messages received from the main server, newest first. Each is removed 24 hours after it arrived.',
      actions: [countNode],
      content: el('div', { class: 'page-stack' }, listHost, pagerHost)
    });

    const tabs = createTabs({
      tabs: TABS,
      ariaLabel: 'Notification sections',
      initial: 'notifications',
      onSelect: (id) => {
        // The inbox actions belong to the inbox tab; the Telegram tab carries its own.
        actionsHost.hidden = id !== 'notifications';
        if (id === 'telegram') {
          // Re-read on every visit: a payload installed while this page was open redefines the
          // available events, and the tab must show the CURRENT manifest's list. The panel keeps its
          // page indices, so a re-read never moves the pager.
          void telegramPanel?.load();
          return;
        }
        void markRead();
      }
    });

    let telegramPanel = null;

    tabs.panels.get('notifications').append(inbox);
    telegramPanel = mountTelegramPanel(tabs.panels.get('telegram'));
    root.append(tabs.element);

    actionsHost.append(
      actionButton('Refresh', { size: 'sm', run: () => sync({ initial: true }) }),
      actionButton('Clear notifications', { kind: 'danger', size: 'sm', run: clearAll })
    );

    /** The panel count, from the WHOLE dataset (not just the visible page). */
    function updateCount() {
      countNode.textContent = plural(items.length, 'notification');
    }

    /** The shared pager for the current page window. */
    function renderPager() {
      const window = pageOf(items, page, PAGE_SIZE);
      page = window.page;
      const control = pagination({
        page: window.page,
        pages: window.pages,
        total: window.total,
        label: 'notifications',
        onPage: (next) => {
          page = next;
          renderPage();
          void markRead();
        }
      });
      pagerHost.replaceChildren(...(control ? [control] : []));
    }

    /** A notification as a shared card shell. */
    function cardOf(notification) {
      const actions = [];

      // ONLY a notification that actually carries data offers the data view.
      if (hasData(notification)) {
        actions.push(
          button('View data', {
            size: 'sm',
            title: 'Show the event data this notification carries',
            onclick: () => showData(notification)
          })
        );
      }

      actions.push(
        button('Remove', {
          kind: 'danger',
          size: 'sm',
          title: 'Remove this notification',
          onclick: (event) => removeNotification(notification, event.currentTarget)
        })
      );

      return cardShell({
        as: 'article',
        class: 'notification-card',
        attrs: {
          'data-id': notification.id,
          'data-at': notification.at,
          'data-received-at': notification.receivedAt,
          'data-expires-at': notification.expiresAt
        },
        header: cardHeading({ iconName: 'inbox', title: notification.title }),
        body: cardFields([
          ['Message', notification.message, { wide: true }],
          ['Timestamp (UTC)', `${fmtDate(notification.at)} UTC`],
          ['Received', fmtAgo(notification.receivedAt)],
          ['Event', el('span', { class: 'mono', text: notification.event })]
        ]),
        footer: el('div', { class: 'record-actions' }, actions)
      });
    }

    /** Replaces the grid with ONE page of the dataset — the only place a whole page is built. */
    function renderPage() {
      const window = pageOf(items, page, PAGE_SIZE);
      page = window.page;
      cards.clear();

      if (window.items.length === 0) {
        listHost.replaceChildren(inboxEmpty());
        renderPager();
        updateCount();
        return;
      }

      listHost.replaceChildren(
        ...window.items.map((notification) => {
          const node = cardOf(notification);
          cards.set(notification.id, node);
          return node;
        })
      );
      renderPager();
      updateCount();
    }

    /** Replaces the whole dataset — ONLY the initial read and a manual Refresh use this. */
    function resetList(notifications) {
      items = Array.isArray(notifications) ? [...notifications] : [];
      page = 0;
      renderPage();
    }


    /**
     * The inbox is displaying its cards: mark them read and move the one shared sidebar count.
     * A hidden tab — or the Telegram tab — has NOT read anything, so the count stays.
     */
    async function markRead() {
      if (!listHost.isConnected || document.visibilityState === 'hidden') return;
      if (tabs.selected !== 'notifications' || items.length === 0) return;

      try {
        const result = await api.post('/api/notifications/read', {});
        setUnread(result?.unread ?? 0);
      } catch {
        // Reading failed; the badge keeps the server's previous count and a later read retries.
      }
    }

    /** Removes one card only after the server confirmed the permanent removal. */
    async function removeNotification(notification, trigger = null) {
      if (trigger?.disabled) return;
      if (trigger) trigger.disabled = true;

      try {
        const result = await api.del(`/api/notifications/${encodeURIComponent(notification.id)}`);

        items = items.filter((entry) => entry.id !== notification.id);
        cards.delete(notification.id);
        renderPage();
        setUnread(result?.unread ?? 0);
        ok('Notification removed', '');
      } catch (error) {
        // The card stays exactly where it was; nothing claims it was deleted.
        failed('Remove notification', error);
      } finally {
        if (trigger?.isConnected) trigger.disabled = false;
      }
    }

    /** Confirms, then clears the whole inbox on the server before emptying the grid. */
    async function clearAll() {
      if (items.length === 0) return;

      const confirmed = await confirmModal(
        'Clear notifications',
        'Remove every notification from this local inbox? This cannot be undone.',
        { confirmLabel: 'Clear all' }
      );
      if (!confirmed) return;

      const result = await api.del('/api/notifications');

      items = [];
      page = 0;
      renderPage();
      setUnread(result?.unread ?? 0);
      ok('Notifications cleared', '');
    }


    /** Where an arriving notification belongs in the newest-first dataset. */
    function insertionIndex(notification) {
      const at = String(notification.at ?? '');
      const receivedAt = String(notification.receivedAt ?? '');
      const index = items.findIndex((existing) => {
        const existingAt = String(existing.at ?? '');
        const existingReceived = String(existing.receivedAt ?? '');
        return at > existingAt || (at === existingAt && receivedAt >= existingReceived);
      });
      return index < 0 ? items.length : index;
    }

    /**
     * Inserts ONE notification at its newest-first position and patches the grid IN PLACE.
     *
     * The node is placed where the dataset says it belongs on the CURRENT page; if the page was full,
     * the card that fell off its end is removed. When the arrival belongs to another page, nothing
     * visible changes and only the pager/count move. A duplicate id is a no-op (the sound was already
     * handled by the global center).
     */
    function insertCard(notification) {
      if (!notification?.id) return false;
      if (items.some((entry) => entry.id === notification.id)) return false;

      const index = insertionIndex(notification);
      items.splice(index, 0, notification);
      updateCount();

      const offset = index - page * PAGE_SIZE;
      if (Math.floor(index / PAGE_SIZE) !== page || offset < 0) {
        // The arrival lands on another page: the visible window has shifted, so it is repainted
        // truthfully (the same dataset, the same page index — nothing is lost or double-counted).
        renderPage();
        return true;
      }

      const previous = [...listHost.querySelectorAll('.notification-card')];
      // A loading/error/empty state is not a card list: the first card replaces it.
      const stateShown = listHost.children.length > previous.length;

      if (stateShown) {
        listHost.replaceChildren();
        cards.clear();
      }

      const node = cardOf(notification);
      cards.set(notification.id, node);

      if (stateShown || offset >= previous.length) listHost.append(node);
      else listHost.insertBefore(node, previous[offset]);

      // The card that no longer fits on this page is not drawn; it is on the next one.
      if (previous.length >= PAGE_SIZE) {
        const fallen = previous[PAGE_SIZE - 1];
        fallen.remove();
        cards.delete(fallen.dataset?.id);
      }

      renderPager();
      return true;
    }

    /** Adds whatever the server holds that this page has not shown — SILENTLY, in one repaint. */
    function merge(notifications) {
      let changed = false;
      for (const notification of notifications) {
        if (!notification?.id) continue;
        if (items.some((entry) => entry.id === notification.id)) continue;
        items.splice(insertionIndex(notification), 0, notification);
        changed = true;
      }
      if (changed) renderPage();
      return changed;
    }

    let initialised = false;
    let syncing = false;
    const pending = [];


    /**
     * Reads the inbox. `initial` replaces the dataset; every other call only merges. The global
     * center owns the unread count; this page marks what it displays read.
     */
    async function sync({ initial = false } = {}) {
      if (initial && syncing) return;

      if (initial) {
        syncing = true;
        // The loading/error state is not a card list: forget the page's nodes so a failed Refresh
        // cannot leave stale ids (or a stale count) in memory.
        cards.clear();
        items = [];
        page = 0;
        updateCount();
        pagerHost.replaceChildren();
        listHost.replaceChildren(loadingState('Reading the notification inbox\u2026'));
      }

      try {
        const inboxDoc = await api.get('/api/notifications');
        const notifications = Array.isArray(inboxDoc.notifications) ? inboxDoc.notifications : [];

        if (initial) resetList(notifications);
        else merge(notifications);

        if (!initial && notifications.length) void markRead();
      } catch (error) {
        if (!initial) return; // a reconnect/refresh keeps the cards already on screen
        listHost.replaceChildren(
          errorState({
            title: 'The notification inbox could not be read',
            message: error?.message ?? 'the request failed',
            onRetry: () => sync({ initial: true })
          })
        );
      } finally {
        if (initial) {
          syncing = false;
          initialised = true;
          // A live notification that arrived during the read is inserted AFTER the reset, so a
          // Refresh can never wipe a card that was just received.
          for (const notification of pending.splice(0)) insertCard(notification);
          if (items.length > 0) void markRead();
        }
      }
    }

    // The center plays the sound and moves the count. This page only inserts the one card.
    const unsubscribe = subscribe(({ notification, reconnected }) => {
      if (!listHost.isConnected) {
        unsubscribe();
        return;
      }

      // A reconnect merges what arrived while the stream was down, with no sound.
      if (reconnected) {
        if (initialised) void sync({ initial: false });
        return;
      }

      if (!notification) return;

      if (!initialised || syncing) {
        pending.push(notification);
        return;
      }

      if (insertCard(notification)) void markRead();
    });

    // Returning to a hidden tab is the moment its displayed notifications are read.
    const onVisibility = () => {
      if (!listHost.isConnected) {
        document.removeEventListener('visibilitychange', onVisibility);
        return;
      }
      if (document.visibilityState === 'visible') void markRead();
    };
    document.addEventListener('visibilitychange', onVisibility);

    // The visual 24-hour window: drop only the entries that have expired, then repaint the page.
    const expiryTimer = setInterval(() => {
      if (!listHost.isConnected) {
        clearInterval(expiryTimer);
        unsubscribe();
        document.removeEventListener('visibilitychange', onVisibility);
        return;
      }

      const now = Date.now();
      const kept = items.filter((entry) => {
        const expiresAt = Date.parse(entry.expiresAt ?? '');
        return !Number.isFinite(expiresAt) || expiresAt > now;
      });

      if (kept.length === items.length) return;
      items = kept;
      renderPage();
      void refreshUnread();
    }, 60 * 1000);

    await sync({ initial: true });
  }
};

