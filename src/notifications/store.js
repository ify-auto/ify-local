/**
 * The local notification inbox.
 *
 * A notification is the standard five-field envelope the main server sends over the EXISTING
 * update socket, OPTIONALLY followed by the event's own `data` object when the main-server
 * rule that produced it is configured to include it. This module is the only place that
 * validates, stores, expires and lists one — nothing here knows about payloads, sessions or
 * the extension bridge.
 *
 * DATA IS OPTIONAL AND STORED VERBATIM. It is written as the JSON text that arrived and read
 * back as the same structure; the server neither filters nor reshapes it, and the local
 * server never invents one. A value that cannot be serialized simply leaves the notification
 * without data — it is still stored and still displayed.
 *
 * TWO RULES SHAPE IT
 *
 *   DEDUPLICATE BY `id`. The server id is the primary key and the write is
 *   `ON CONFLICT DO NOTHING`, so a reconnect, a repeated frame or a retried delivery cannot
 *   create a second inbox entry.
 *
 *   EXPIRE AFTER 24 HOURS FROM RECEIPT. `expires_at` is computed when the frame is accepted
 *   (not from the server's own `at`), and every read sweeps what has expired. The row is
 *   gone after that: an inbox entry is a recent message, not an archive.
 *
 * Storage is the local SQLite database (`notifications`, migration 14), so entries survive
 * a local-server restart exactly like every other local record.
 */

import * as db from '../sqlite/index.js';

/** How long a received notification stays in the inbox. */
export const NOTIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** The most entries one read returns. The page is a recent-messages list, not an archive. */
export const NOTIFICATION_LIMIT = 200;

const REQUIRED_FIELDS = Object.freeze(['id', 'event', 'title', 'message', 'at']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** A refused notification, in the same shape the socket reports other bad frames. */
function refused(error, message) {
  return { ok: false, error, message };
}

/** A Date, a millisecond value or an ISO string, as a canonical ISO timestamp. */
function asTimestamp(value, fallback = new Date()) {
  const date = value instanceof Date ? value : new Date(value ?? fallback);
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

/**
 * The event's data object as the JSON text that is stored, or null when no data was sent.
 *
 * The text is a faithful encoding of exactly what arrived: nothing is filtered, renamed or
 * reshaped. A value JSON cannot represent (a circular structure, a BigInt) yields null, so
 * the notification is still accepted and displayed without data rather than refused.
 */
function encodeData(value) {
  if (value === undefined || value === null) return null;
  try {
    return db.writeJson(value);
  } catch {
    return null;
  }
}

/** Maps one row to the object a surface reads. */
function map(row) {
  if (!row) return null;
  const data = db.readJson(row.data, null);
  return {
    id: row.id,
    event: row.event,
    title: row.title,
    message: row.message,
    at: row.at,
    // A notification that carried no data has no `data` member at all: the page then renders
    // it normally and offers no data view.
    ...(data === null ? {} : { data }),
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    readAt: row.read_at ?? null,
    unread: row.read_at === null || row.read_at === undefined
  };
}

/**
 * Validates one notification payload (the frame's `data` object).
 *
 * Every required field must be a non-empty string, and `at` must be a timestamp. `data` is
 * OPTIONAL: when present it is kept exactly as received (as JSON), when absent the
 * notification simply has none. Other arbitrary fields are ignored rather than stored: this
 * is a standard notification, and the one optional member is the event's own data.
 *
 * @returns {{ok: true, notification: object, dataJson: string|null}
 *   | {ok: false, error: string, message: string}}
 */
export function validate(input) {
  if (!isPlainObject(input)) {
    return refused('invalid_notification', 'a notification must be an object');
  }

  for (const field of REQUIRED_FIELDS) {
    if (field === 'at') continue;
    if (!isNonEmptyString(input[field])) {
      return refused('invalid_notification', `the notification names no ${field}`);
    }
  }

  if (!isNonEmptyString(input.at) || Number.isNaN(new Date(input.at).getTime())) {
    return refused('invalid_notification', 'the notification time is not a timestamp');
  }

  const dataJson = encodeData(input.data);

  const notification = {
    id: input.id.trim(),
    event: input.event.trim(),
    title: input.title.trim(),
    message: input.message.trim(),
    at: new Date(input.at).toISOString()
  };

  // Attached only when it is actually present; `undefined` means "this frame carried none".
  if (dataJson !== null) notification.data = input.data;

  return { ok: true, notification, dataJson };
}

/**
 * Removes every entry whose 24 hours are over.
 *
 * @param {Date|string|number} [now]
 * @returns {{ok: true, removed: number}}
 */
export function prune(now = new Date()) {
  const at = asTimestamp(now);
  const result = db.get().prepare('DELETE FROM notifications WHERE expires_at <= ?').run(at);
  return { ok: true, removed: Number(result?.changes ?? 0) };
}

/**
 * Stores one received notification. A repeat of an id already held is a NO-OP, not an error.
 *
 * @param {object} input - the frame's data object.
 * @param {{receivedAt?: Date|string|number, ttlMs?: number}} [options]
 * @returns {{ok: true, saved: boolean, duplicate: boolean, notification: object} | {ok: false, error: string, message: string}}
 */
export function record(input, { receivedAt = new Date(), ttlMs = NOTIFICATION_TTL_MS } = {}) {
  const valid = validate(input);
  if (!valid.ok) return valid;

  const received = asTimestamp(receivedAt);
  const expires = new Date(Date.parse(received) + Math.max(0, Number(ttlMs) || 0)).toISOString();

  // Expired entries are cleared on the write path too, so a long-idle process never lets the
  // inbox grow past its window just because nobody opened the page.
  prune(received);

  const result = db
    .get()
    .prepare(
      `INSERT INTO notifications (id, event, title, message, at, received_at, expires_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`
    )
    .run(
      valid.notification.id,
      valid.notification.event,
      valid.notification.title,
      valid.notification.message,
      valid.notification.at,
      received,
      expires,
      valid.dataJson
    );

  const saved = Number(result?.changes ?? 0) > 0;
  return {
    ok: true,
    saved,
    duplicate: !saved,
    notification: {
      ...valid.notification,
      receivedAt: received,
      expiresAt: expires,
      readAt: null,
      unread: true
    }
  };
}

/**
 * The unexpired inbox, newest first.
 *
 * `at` is the server's timestamp (what the page shows as "when"); `received_at` breaks a tie
 * so two frames carrying the same instant still have a stable order.
 *
 * @param {{now?: Date|string|number, limit?: number}} [options]
 */
export function list({ now = new Date(), limit = NOTIFICATION_LIMIT } = {}) {
  const at = asTimestamp(now);
  prune(at);

  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, NOTIFICATION_LIMIT) : NOTIFICATION_LIMIT;

  return db
    .get()
    .prepare(
      `SELECT id, event, title, message, at, received_at, expires_at, read_at, data
         FROM notifications
        WHERE expires_at > ?
        ORDER BY at DESC, received_at DESC, id DESC
        LIMIT ?`
    )
    .all(at, cap)
    .map(map);
}

/** How many entries are currently held (expired ones are swept first). */
export function count({ now = new Date() } = {}) {
  const at = asTimestamp(now);
  prune(at);
  return db.get().prepare('SELECT COUNT(*) AS n FROM notifications WHERE expires_at > ?').get(at).n;
}

/** How many unexpired notifications have NOT been displayed yet. */
export function unread({ now = new Date() } = {}) {
  const at = asTimestamp(now);
  prune(at);
  return db
    .get()
    .prepare('SELECT COUNT(*) AS n FROM notifications WHERE expires_at > ? AND read_at IS NULL')
    .get(at).n;
}

/**
 * Marks every unexpired notification as read (the Notifications page displayed it).
 *
 * @param {{now?: Date|string|number, at?: Date|string|number}} [options]
 * @returns {{ok: true, read: number, unread: number}}
 */
export function markAllRead({ now = new Date(), at = new Date() } = {}) {
  const when = asTimestamp(at);
  prune(now);
  const result = db
    .get()
    .prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND expires_at > ?')
    .run(when, when);

  return { ok: true, read: Number(result?.changes ?? 0), unread: 0 };
}

/**
 * Removes one notification permanently.
 *
 * @param {string} id
 * @param {{now?: Date|string|number}} [options]
 * @returns {{ok: true, removed: boolean, unread: number}}
 */
export function remove(id, { now = new Date() } = {}) {
  const at = asTimestamp(now);
  prune(at);
  const result = db.get().prepare('DELETE FROM notifications WHERE id = ?').run(String(id ?? ''));
  return { ok: true, removed: Number(result?.changes ?? 0) > 0, unread: unread({ now: at }) };
}

/**
 * Removes every notification from the inbox.
 *
 * @param {{now?: Date|string|number}} [options]
 * @returns {{ok: true, removed: number, unread: number}}
 */
export function clear({ now = new Date() } = {}) {
  const at = asTimestamp(now);
  prune(at);
  const result = db.get().prepare('DELETE FROM notifications').run();
  return { ok: true, removed: Number(result?.changes ?? 0), unread: 0 };
}

