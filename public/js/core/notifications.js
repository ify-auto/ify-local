/**
 * THE NOTIFICATION CENTER — the ONE place a received notification becomes a sound and an
 * unread count, for the whole authenticated shell.
 *
 * WHY IT IS NOT PART OF THE PAGE: a notification must be heard WHILE THE USER IS ON ANOTHER
 * PAGE. This module subscribes to the local notification stream once, when the shell starts,
 * and keeps listening across navigation. The Notifications page only renders cards.
 *
 * THREE RULES
 *
 *   ONE SOUND PER NEW ID. The stream emits `notification.received` only for a first insert;
 *   the centre also remembers the ids it has heard, so a repeated frame cannot play twice.
 *   Loading stored cards, refreshing and reconnecting never go through `handleReceipt`.
 *
 *   AUTOPLAY IS QUEUED, NOT RETRIED. If `play()` is blocked before a user gesture, the sound
 *   is marked pending; the first pointer/key interaction primes the existing audio service
 *   and plays that one queued sound. A second blocked attempt never starts a retry loop.
 *
 *   THE COUNT IS SHARED. The sidebar, the page and the API all move the SAME number through
 *   `setUnread`; a read/remove/clear response carries the authoritative count back here.
 */

import { api } from './api.js';
import { createAudioService } from './audio.js';

/** How many recently heard ids are remembered for duplicate-sound suppression. */
const SEEN_LIMIT = 256;

const listeners = new Set();
const seen = new Set();

let started = false;
let source = null;
let opened = false;
let unreadCount = 0;
let unreadToken = 0;
let pendingSound = false;
let soundAttempt = 0;
let primed = false;
let gestureBound = false;

let audio = null;

/** The shared audio service, created on the first sound (after the page's Audio exists). */
function audioService() {
  if (audio === null) audio = createAudioService();
  return audio;
}

/** Tells every subscriber the current count, and a notification when this was a receipt. */
function announce(notification = null, { reconnected = false } = {}) {
  for (const listener of [...listeners]) {
    try {
      listener({ unread: unreadCount, notification, reconnected });
    } catch {
      // A surface that throws must not break the notification that was just stored.
    }
  }
}

/** Remembers one id without growing without bound. */
function remember(id) {
  seen.add(id);
  if (seen.size > SEEN_LIMIT) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

/** Plays the one notification sound, queueing it if the browser blocked autoplay. */
function playNotificationSound() {
  let service = null;
  try {
    service = audioService();
  } catch {
    return;
  }

  const attempt = service.play('notification');
  if (!attempt || typeof attempt.then !== 'function') return;

  const mine = (soundAttempt += 1);
  attempt
    .then((outcome) => {
      // A newer receipt/gesture owns the queued state now; this older answer must not clear
      // or re-create a queue for it.
      if (mine !== soundAttempt) return;
      if (outcome?.ok === true) {
        pendingSound = false;
        return;
      }
      if (outcome?.ok === false && outcome.reason === 'blocked') pendingSound = true;
    })
    .catch(() => {
      // The audio service already reports failures as a result; a stray rejection is ignored.
    });
}

/**
 * Every user gesture: prime once, then drain ONE queued sound.
 *
 * THE GESTURE LISTENER IS PERSISTENT ON PURPOSE. A sound can be blocked even after the first
 * interaction (the first muted priming may not have unlocked unmuted playback). If the listener
 * were `{ once: true }`, that sound would stay queued forever. A gesture is user-driven, never a
 * retry loop; at most one queued sound is attempted per gesture.
 */
function onGesture() {
  if (pendingSound) {
    // Drain the queued sound IN this gesture. Do NOT prime the same elements first: `prime()`
    // pauses each element when its muted play resolves, which can cut off the sound we just
    // started. The real playback attempt is itself the unlock.
    pendingSound = false;
    primed = true;
    playNotificationSound();
    return;
  }

  if (!primed) {
    primed = true;
    try {
      audioService().prime();
    } catch {
      // The service never throws, but a broken Audio implementation must not break the shell.
    }
  }
}

/** Installs persistent gesture listeners for the authenticated session. */
function attachGestureUnlock() {
  if (gestureBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  gestureBound = true;
  // Capture: a page control that stops propagation must not be able to swallow the unlock.
  window.addEventListener('pointerdown', onGesture, { passive: true, capture: true });
  window.addEventListener('keydown', onGesture, { capture: true });
}

/** Removes the gesture listeners when the session ends. */
function detachGestureUnlock() {
  if (!gestureBound || typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
  gestureBound = false;
  window.removeEventListener('pointerdown', onGesture, true);
  window.removeEventListener('keydown', onGesture, true);
}

/** Handles one stream frame. A duplicate id is dropped before anything is announced or played. */
function handleReceipt(payload) {
  if (!started) return;

  const notification = payload?.notification;
  if (!notification || typeof notification.id !== 'string' || seen.has(notification.id)) return;

  remember(notification.id);

  // A receipt is newer than any count read that was already in flight.
  unreadToken += 1;

  const next = Number(payload?.unread);
  unreadCount = Number.isFinite(next) && next >= 0 ? Math.floor(next) : unreadCount + 1;

  announce(notification);
  playNotificationSound();
}

/** One stream: first-save receipts, plus a silent count re-read on a reconnect. */
function listen() {
  if (typeof EventSource !== 'function') return;

  source = new EventSource('/api/notifications/stream');
  source.addEventListener('notification.received', (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data ?? '{}');
    } catch {
      return;
    }
    handleReceipt(payload);
  });
  source.addEventListener('open', () => {
    // The first open follows the initial count read. A later open is a reconnect: restore
    // the count and let a mounted page merge what it missed — silently. A stored card is
    // never a reason to replay a sound.
    if (opened) {
      refreshUnread();
      announce(null, { reconnected: true });
    }
    opened = true;
  });
}

/**
 * Sets the shared unread count (a read/remove/clear response, or an initial read).
 * A count change is announced even without a notification, so the sidebar repaints.
 */
export function setUnread(value) {
  // Any explicit count update invalidates a count read that is already in flight.
  unreadToken += 1;

  const next = Number(value);
  const clean = Number.isFinite(next) ? Math.max(0, Math.floor(next)) : 0;
  if (clean === unreadCount) return unreadCount;
  unreadCount = clean;
  announce(null);
  return unreadCount;
}

/** Re-reads the count from the local server without producing a sound. */
export async function refreshUnread() {
  const mine = ++unreadToken;

  try {
    const result = await api.get('/api/notifications/unread');
    if (mine !== unreadToken) return unreadCount;
    setUnread(result?.unread ?? 0);
  } catch {
    // A count that cannot be read is reported by the page's own state; the badge stays put.
  }
  return unreadCount;
}

/** The current unread count. */
export function unread() {
  return unreadCount;
}

/** Subscribes to count changes and live receipts. Returns the unsubscribe function. */
export function subscribe(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Starts listening for the authenticated shell. Idempotent. */
export function start() {
  if (started) return false;
  started = true;
  seen.clear();
  pendingSound = false;
  attachGestureUnlock();
  refreshUnread();
  listen();
  return true;
}

/** Stops listening and forgets this session's count/ids (sign-out). Idempotent. */
export function stop() {
  if (!started && !source) return false;

  started = false;
  if (source) {
    try {
      source.close();
    } catch {
      // Already closed.
    }
  }
  source = null;
  opened = false;
  unreadToken += 1;
  soundAttempt += 1;
  seen.clear();
  pendingSound = false;
  detachGestureUnlock();

  if (unreadCount !== 0) {
    unreadCount = 0;
    announce(null);
  }

  return true;
}

