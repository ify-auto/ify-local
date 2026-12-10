/**
 * Notifications — what this client received from the main server.
 *
 * THE PAGE IS BUILT ONCE AND PATCHED, NEVER REBUILT FOR ONE ARRIVAL. The header and the Inbox
 * panel are created when the route renders; a live notification inserts ONE card into the
 * existing grid. The sound and the unread count belong to the GLOBAL notification center
 * (`core/notifications.js`), which stays active on every page.
 *
 * THE CARD IS THE SHARED CARD SHELL. The title is its heading; the message and timestamp are
 * fields in its body; the footer carries the one Remove action.
 *
 * READING: displaying the page marks the current cards read. A notification that arrives
 * while the tab is hidden stays unread until the tab is visible again. The sidebar count is
 * updated from each API response, and the page never plays a sound — the center does, once.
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

/** True when the main server sent the event's data object with this notification. */
const hasData = (notification) => notification?.data !== null && notification?.data !== undefined;

/**
 * Shows ONE received event data object in the shared modal.
 *
 * THE VALUE IS RENDERED AS IT ARRIVED. It is serialized for display only (indentation and
 * line breaks), never reshaped: the same keys, the same nesting, the same values. It is put
 * in a `<pre>` through `textContent`, so nothing in it can become markup. A value that cannot
 * be rendered still leaves the notification on the page, with the modal saying so.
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
    // The shared JSON block scrolls on its own, so a large or deeply nested object stays
    // readable and the modal's own header and footer remain reachable.
    body.append(el('pre', { class: 'code-block', text }));
  }

  footer.append(el('div', { class: 'modal-actions' }, button('Close', { onclick: () => close() })));
}

export default {
  title: 'Notifications',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Client',
        title: 'Notifications',
        desc: 'Messages the main server sent to this client. Each one is kept for 24 hours and shown newest first.',
        actions: [
          actionButton('Refresh', { size: 'sm', run: () => sync({ initial: true }) }),
          actionButton('Clear notifications', { kind: 'danger', size: 'sm', run: clearAll })
        ]
      })
    );

    const body = el('div', { class: 'page-stack' });
    const countNode = el('span', { class: 'section-count', text: '\u2026' });
    // A responsive grid: as many cards per row as the content area allows, one on narrow
    // layouts. The shared record-grid/compact rules already state that rhythm.
    const listHost = el('div', { class: 'record-grid compact notification-grid' });
    const inbox = panel({
      title: 'Inbox',
      desc: 'Messages received from the main server, newest first. Each is removed 24 hours after it arrived.',
      actions: [countNode],
      content: listHost
    });

    body.append(inbox);
    root.append(body);

    /** Ids currently shown, and the node each one owns. */
    const known = new Set();
    const cards = new Map();

    /** The panel count, from what is actually on screen. */
    function updateCount() {
      countNode.textContent = plural(cards.size, 'notification');
    }

    /** The empty state, used only when no card is on screen. */
    function showEmpty() {
      listHost.replaceChildren(
        emptyState({
          title: 'No notifications',
          message: 'A message appears here as soon as the main server sends one over the connected socket.',
          iconName: 'inbox'
        })
      );
    }

    /** Builds one card and records its id. */
    function addCard(notification) {
      const node = cardOf(notification);
      known.add(notification.id);
      cards.set(notification.id, node);
      return node;
    }

    /** One notification as a shared card shell. */
    function cardOf(notification) {
      const actions = [];

      // ONLY a notification that actually carries data offers the data view. One without it
      // is rendered exactly as before, with Remove as its only action.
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

    /**
     * The page is displaying the inbox: mark it read and move the one shared sidebar count.
     * A hidden tab has NOT read anything, so the count stays until it becomes visible.
     */
    async function markRead() {
      if (!listHost.isConnected || document.visibilityState === 'hidden' || cards.size === 0) return;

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

        const node = cards.get(notification.id);
        if (node) node.remove();
        cards.delete(notification.id);
        known.delete(notification.id);

        updateCount();
        if (cards.size === 0) showEmpty();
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
      if (cards.size === 0) return;

      const confirmed = await confirmModal(
        'Clear notifications',
        'Remove every notification from this local inbox? This cannot be undone.',
        { confirmLabel: 'Clear all' }
      );
      if (!confirmed) return;

      const result = await api.del('/api/notifications');

      known.clear();
      cards.clear();
      listHost.replaceChildren();
      updateCount();
      showEmpty();
      setUnread(result?.unread ?? 0);
      ok('Notifications cleared', '');
    }

    /** Replaces the whole grid — ONLY the initial read and a manual Refresh use this. */
    function resetList(notifications) {
      known.clear();
      cards.clear();

      if (!notifications.length) {
        updateCount();
        showEmpty();
        return;
      }

      listHost.replaceChildren(...notifications.map((notification) => addCard(notification)));
      updateCount();
    }

    /**
     * Inserts ONE notification at its newest-first position, keeping every existing node.
     * A duplicate id is a no-op (the sound was already handled by the global center).
     */
    function insertCard(notification) {
      if (!notification?.id || known.has(notification.id)) return false;

      const node = addCard(notification);

      // An empty state is not a card: clear it before the first card is inserted.
      if (!listHost.querySelector('.notification-card')) listHost.replaceChildren();

      const at = String(notification.at ?? '');
      const receivedAt = String(notification.receivedAt ?? '');

      const target = [...listHost.children].find((existing) => {
        if (!existing.classList || !existing.classList.contains('notification-card')) return false;
        const existingAt = existing.dataset?.at ?? '';
        const existingReceived = existing.dataset?.receivedAt ?? '';
        return at > existingAt || (at === existingAt && receivedAt >= existingReceived);
      });

      if (target) listHost.insertBefore(node, target);
      else listHost.append(node);

      updateCount();
      return true;
    }

    /** Adds whatever the server holds that this page has not shown — SILENTLY. */
    function merge(notifications) {
      for (const notification of notifications) insertCard(notification);
    }

    /**
     * Reads the inbox. `initial` replaces the grid; every other call only merges. The global
     * center owns the unread count; this page marks what it displays read.
     */
    async function sync({ initial = false } = {}) {
      if (initial && syncing) return;

      if (initial) {
        syncing = true;
        // The loading/error state is not a card list: forget the nodes it replaces, so a
        // failed Refresh cannot leave stale ids (or a stale count) in memory.
        known.clear();
        cards.clear();
        updateCount();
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
          // A live notification that arrived during the read is inserted AFTER the reset,
          // so a Refresh can never wipe a card that was just received.
          for (const notification of pending.splice(0)) insertCard(notification);
          if (cards.size > 0) void markRead();
        }
      }
    }

    let initialised = false;
    let syncing = false;
    const pending = [];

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

    // The visual 24-hour window: remove only the cards that have expired, never rebuild.
    const expiryTimer = setInterval(() => {
      if (!listHost.isConnected) {
        clearInterval(expiryTimer);
        unsubscribe();
        document.removeEventListener('visibilitychange', onVisibility);
        return;
      }

      const now = Date.now();
      let removed = false;

      for (const [id, node] of cards) {
        const expiresAt = Date.parse(node.dataset?.expiresAt ?? '');
        if (!Number.isFinite(expiresAt) || expiresAt > now) continue;
        node.remove();
        cards.delete(id);
        known.delete(id);
        removed = true;
      }

      if (!removed) return;
      updateCount();
      if (cards.size === 0) showEmpty();
      void refreshUnread();
    }, 60 * 1000);

    await sync({ initial: true });
  }
};

