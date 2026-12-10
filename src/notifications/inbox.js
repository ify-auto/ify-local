/**
 * THE INBOX — the local notification store plus the one announcement that follows a save.
 *
 * `receive()` is the socket's handler: it validates and stores the standard notification,
 * and ONLY when the row was actually inserted does it publish `notification.received`. That
 * single rule is what gives the panel all three required behaviours:
 *
 *   a new notification plays its sound once;
 *   a duplicate id does not play it again (the insert is a no-op);
 *   the persisted inbox read at page open is silent (it never goes through `receive`).
 *
 * The read methods are re-exported unchanged, so the HTTP surface and the tests use one
 * object rather than reaching into the store and the observer separately.
 */

import * as defaultStore from './store.js';

/**
 * @param {object} options
 * @param {object} options.observer - a notification observer (`createNotificationObserver`).
 * @param {object} [options.store] - the store module (tests may inject one).
 */
export function createInbox({ observer, store = defaultStore } = {}) {
  if (!observer || typeof observer.publish !== 'function' || typeof observer.subscribe !== 'function') {
    throw new Error('the notification inbox needs an observer');
  }

  return {
    /**
     * Stores one received notification and announces it when — and only when — it is new.
     *
     * @param {object} input - the frame's data object.
     * @param {object} [options] - `{ receivedAt, ttlMs }`, passed to the store.
     * @returns the store's result (`saved: true` only for a first insert).
     */
    receive(input, options) {
      const saved = store.record(input, options);
      if (saved.ok === true && saved.saved === true) {
        observer.publish({
          type: 'notification.received',
          notification: saved.notification,
          unread: store.unread()
        });
      }
      return saved;
    },

    /** The unexpired inbox, newest first. */
    list: (options) => store.list(options),

    /** How many unexpired entries are held. */
    count: (options) => store.count(options),

    /** How many unexpired entries have not been displayed yet. */
    unread: (options) => store.unread(options),

    /** Marks every currently displayed notification read. */
    markAllRead: (options) => store.markAllRead(options),

    /** Removes one notification permanently. */
    remove: (id, options) => store.remove(id, options),

    /** Removes every notification from the inbox. */
    clear: (options) => store.clear(options),

    /** Removes expired entries. */
    prune: (options) => store.prune(options),

    /** The retention window the page states and the sweep enforces. */
    ttlMs: store.NOTIFICATION_TTL_MS,

    /** Subscribes a surface to first-save announcements. */
    subscribe: observer.subscribe
  };
}
