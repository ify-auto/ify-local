/**
 * THE NOTIFICATION OBSERVER — one place where a STORED notification is announced.
 *
 * The update socket stores a notification in the local inbox; the panel must be told about
 * it rather than polling. This hub is that announcement point. It is published ONLY on the
 * first successful insert for an id, so a duplicate frame (a reconnect, a repeated delivery)
 * neither adds a card nor plays a sound again.
 *
 * It knows nothing about HTTP, the DOM or audio, so it can be exercised on its own. A
 * listener that throws is removed from that delivery and reported through `onError`; a
 * broken surface must never prevent a notification from being stored or announced.
 */

/** The event types a subscriber may receive. */
export const OBSERVED = Object.freeze({
  received: 'notification.received'
});

/**
 * @param {{ onError?: (error: unknown, event: object) => void }} [options]
 */
export function createNotificationObserver({ onError = null } = {}) {
  const listeners = new Set();

  return {
    /** Listens to every event. Returns the unsubscribe function — the caller owns cleanup. */
    subscribe(listener) {
      if (typeof listener !== 'function') throw new Error('a subscriber must be a function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** How many subscribers are attached. */
    get size() {
      return listeners.size;
    },

    /** Announces one stored notification to every current subscriber. */
    publish(event) {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
        throw new Error('an event needs a type');
      }

      const delivered = { ...event, at: event.at ?? new Date().toISOString() };
      for (const listener of [...listeners]) {
        try {
          listener(delivered);
        } catch (error) {
          listeners.delete(listener);
          try {
            onError?.(error, delivered);
          } catch {
            // An error reporter that throws must not escape into the store that published.
          }
        }
      }
      return delivered;
    },

    /** Drops every subscriber (a shutdown, or the end of a test). */
    close() {
      const count = listeners.size;
      listeners.clear();
      return { ok: true, released: count };
    }
  };
}
