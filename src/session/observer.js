/**
 * THE SESSION OBSERVER — one place where a change is announced, so a surface can be told instead of
 * asking.
 *
 * WHY THIS EXISTS: the Sessions page used to learn about a change by re-reading the whole collection
 * every few seconds. That is polling, and it is the thing this hotfix removes. Every state transition,
 * every proxy assignment and every extension connection now publishes ONE event here, and the panel's
 * stream forwards it to the browser, where a single card is patched.
 *
 * WHAT IT IS: a set of listeners and a `publish`. Nothing in this file knows about HTTP, sessions or
 * the DOM, so it can be exercised on its own (and it is — `test/unit/session-observer.test.js`).
 *
 * A listener that throws is removed from the delivered batch of that event and reported through the
 * injected `onError`, because a broken surface must never stop a transition from being announced.
 */

/** The event types a subscriber may receive. */
export const OBSERVED = Object.freeze({
  created: 'session.created',
  updated: 'session.updated',
  state: 'session.state',
  removed: 'session.removed',
  progress: 'session.progress',
  proxy: 'proxy.changed',
  extension: 'extension.changed',
  /**
   * A PARENT CONTAINER changed — created, or removed when its last child went.
   *
   * The parent's own COUNTS are never carried as authority: a surface derives them from the child sessions
   * it already holds, so a group event cannot contradict them. It carries the group's identity (label,
   * profile, whether proxies were included) and, on a removal, the id that went.
   */
  group: 'session.group',
  /**
   * A PARENT-WIDE OPERATION finished (`start` / `stop` / `delete`), with the result of every child.
   *
   * The request that asked for it does not wait for the browsers: it answers immediately and this frame
   * carries what actually happened as each child settled. A surface shows the summary from here, never from a
   * count it guessed.
   */
  groupResult: 'session.group.result',
  /**
   * ONE CHILD COMPLETED THE WHOLE WORKFLOW, so the group is decided.
   *
   * It carries the winner (`{ sessionId, localProfileId, label }`) and the group, and it is published exactly
   * once per group — the claim that produces it is atomic, and a restart cannot make it happen again.
   */
  groupCompleted: 'session.group.completed'
});

/**
 * @param {{ onError?: (error: unknown, event: object) => void }} [options]
 */
export function createSessionObserver({ onError = null } = {}) {
  const listeners = new Set();

  return {
    /** Listens to every event. Returns the unsubscribe function — the caller owns the cleanup. */
    subscribe(listener) {
      if (typeof listener !== 'function') throw new Error('a subscriber must be a function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** How many subscribers are attached. A surface that renders `size` is testing its own cleanup. */
    get size() {
      return listeners.size;
    },

    /** Announces one change to every current subscriber. */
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
            // An error reporter that throws must not escape into the transition that published.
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
