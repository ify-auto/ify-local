/**
 * THE SESSION STREAM — the ONE EventSource this panel opens for session events.
 *
 * WHY IT IS NOT INSIDE A PAGE. A session keeps changing while the operator is on the Dashboard, and an
 * event that is not read cannot be applied later: the existing `/api/sessions/stream` has no replay.
 * So the stream belongs to the SHELL (started with the authenticated session, closed on sign-out) and
 * it writes into `core/session-state.js`, which any page can read. The Sessions page then renders the
 * state it finds — including the progress of a run that reported while it was not mounted.
 *
 * WHAT THIS MODULE IS: transport, and nothing else. It parses a frame, hands it to the state layer, and
 * tells whoever listens that a frame arrived (the page plays the payload's sound from that). It has no
 * markup, no notion of a card and no opinion about what a frame means.
 *
 * A RECONNECTION IS ANNOUNCED, NOT GUESSED. `EventSource` retries on its own (the server sends
 * `retry:`), so a dropped connection needs no timer here. When the connection opens a SECOND time, the
 * frames that were missed cannot be replayed — this module says so, and the page that wants certainty
 * re-reads `GET /api/sessions`. Nothing is invented, and nothing polls.
 */

import { sessionState } from './session-state.js';

/**
 * The event names the server sends.
 *
 * THE MIRROR OF `src/session/observer.js` (`OBSERVED`), and it has to be: an `EventSource` listener is opt-in, so a
 * name missing here is a frame the browser never hears — it is published, dropped on the floor, and the panel shows
 * a card that never moves. That is exactly how a parent's Start came to look dead: `session.group.result` was
 * published and never subscribed, so the card stayed on "Starting" until its own safety timeout, and no summary or
 * error was ever shown. `test/unit/live-update.test.js` now asserts the two lists agree.
 */
export const SESSION_EVENTS = Object.freeze([
  'session.created',
  'session.updated',
  'session.state',
  'session.removed',
  'session.progress',
  'proxy.changed',
  'session.group',
  'session.group.result',
  'session.group.completed',
  // DECLARED BY THE OBSERVER BUT NOT PUBLISHED BY ANYTHING YET (the retired extension lane). It is subscribed anyway:
  // the list is kept identical to `OBSERVED` so that adding a publisher can never silently produce a frame the panel
  // does not hear — which is exactly the bug this list exists to prevent.
  'extension.changed'
]);

/** Connection states a surface may show. */
export const CONNECTION = Object.freeze({
  idle: 'idle',
  connecting: 'connecting',
  live: 'live',
  error: 'error'
});

const connectionListeners = new Set();
const frameListeners = new Set();

let source = null;
let state = CONNECTION.idle;
let opened = false;

/** Tells the connection subscribers what the stream is doing. */
function announceConnection(next, { reconnected = false, error = null } = {}) {
  state = next;
  for (const listener of [...connectionListeners]) {
    try {
      listener({ state: next, reconnected, error });
    } catch {
      // A surface that throws must not stop the stream.
    }
  }
}

/** Tells the frame subscribers about ONE parsed frame (the page's sound hangs off this). */
function announceFrame(payload, result = null) {
  for (const listener of [...frameListeners]) {
    try {
      listener(payload, result);
    } catch {
      // Same rule: a broken listener cannot break the transport.
    }
  }
}

/** One frame: parse, apply to the state, announce. A frame that is not JSON is dropped, never guessed. */
function onFrame(event) {
  let payload = null;
  try {
    payload = JSON.parse(event.data ?? '{}');
  } catch {
    return;
  }
  if (!payload || typeof payload !== 'object') return;

  // The server names the event in `event:`; a payload without `type` still has one (the SSE field).
  if (typeof payload.type !== 'string' || payload.type === '') payload.type = event.type;

  /**
   * THE STATE LAYER'S ANSWER TRAVELS WITH THE FRAME. It says whether this frame CHANGED anything
   * (`change: 'progress'` vs `'unchanged'`) and whether it was applied at all. A surface that plays a sound
   * listens to this: a re-delivered frame — a reconnect, a buffered replay, the same report twice — is not a
   * second event, so it must not be heard twice.
   */
  const result = sessionState.applyEvent(payload);
  announceFrame(payload, result);
}

/**
 * Opens the stream — or does nothing when it is already open. Safe to call from the shell AND from a
 * page: it is the same single connection either way.
 *
 * @returns {boolean} true when this call opened it.
 */
export function start() {
  if (source) return false;

  if (typeof EventSource !== 'function') {
    announceConnection(CONNECTION.error, { error: 'this browser cannot receive live updates' });
    return false;
  }

  announceConnection(CONNECTION.connecting);

  try {
    source = new EventSource('/api/sessions/stream');
  } catch (error) {
    source = null;
    announceConnection(CONNECTION.error, { error: error?.message ?? 'the stream could not be opened' });
    return false;
  }

  for (const name of SESSION_EVENTS) source.addEventListener(name, onFrame);

  // `EventSource` calls `error` both for "retrying" and for "gave up"; either way the next `open`
  // restores the truth, so the surface only needs to know that live updates are not arriving now.
  source.addEventListener('error', () => announceConnection(CONNECTION.error));

  source.addEventListener('open', () => {
    const reconnected = opened;
    opened = true;
    announceConnection(CONNECTION.live, { reconnected });
  });

  return true;
}

/** Closes the stream and forgets the connection's own state (a sign-out). Idempotent. */
export function stop() {
  if (!source) {
    opened = false;
    return false;
  }

  for (const name of SESSION_EVENTS) source.removeEventListener?.(name, onFrame);
  try {
    source.close();
  } catch {
    // Already closed.
  }

  source = null;
  opened = false;
  announceConnection(CONNECTION.idle);
  return true;
}

/** The current connection state. */
export function connection() {
  return state;
}

/**
 * Subscribes to the connection's state (`{ state, reconnected }`).
 * `reconnected: true` means frames may have been missed while it was down.
 */
export function subscribeConnection(listener) {
  if (typeof listener !== 'function') return () => {};
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

/** Subscribes to the parsed frames themselves (a page's progress sound). */
export function subscribeFrames(listener) {
  if (typeof listener !== 'function') return () => {};
  frameListeners.add(listener);
  return () => frameListeners.delete(listener);
}
