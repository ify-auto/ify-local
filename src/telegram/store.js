/**
 * THE TELEGRAM CONFIGURATION AND ITS DELIVERY LEDGER — the two persisted facts this integration owns.
 *
 * ONE CONFIGURATION, ONE PLACE. The whole telegram configuration is ONE settings row
 * (`settings.read/write`, the same store Agency OAuth and the browser options use), so a token, a chat
 * id, the enabled flag and the selected events can never disagree or be duplicated. The bot token is
 * never stored in it in clear text: it is SEALED (AES-256-GCM, `../secrets.js`, under
 * `data/config/telegram.key`, which lives outside the database).
 *
 * The row's shape (nothing here is ever returned to a page as it is):
 *
 *   tokenCipher       the sealed `{ token }` — never read by anything but the controller
 *   tokenFingerprint  a hash of the token, so a change is detectable without storing it twice
 *   chatId            the destination
 *   enabled           whether an event may produce a message
 *   events            the event TYPES the operator selected (pruned against the active manifest)
 *   onboarding        the guided setup record (state, screen, suggestion, bot, per-step results, offset)
 *   lastTest          the last connection test's result (safe: a code, a sentence and a time)
 *   updatedAt/syncedAt
 *
 * THE LEDGER is `telegram_deliveries` (migration 22): one row per event considered, keyed by the
 * event's stable identity, with the status, the attempt count and a safe error code. Nothing
 * sensitive is written to it — no message text, no chat id, no token, no event data.
 */

import * as db from '../sqlite/index.js';
import * as settings from '../config/settings.js';

/** The one settings key this integration occupies. */
export const TELEGRAM_SETTINGS_KEY = 'telegram';

/** How many delivery rows are kept. A diagnostic history, not an archive. */
export const TELEGRAM_HISTORY_LIMIT = 200;

/** The most rows one read returns. */
export const TELEGRAM_READ_LIMIT = 100;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The stored record, or null. A malformed value reads as none rather than as a half configuration. */
export function readRecord() {
  const value = settings.read(TELEGRAM_SETTINGS_KEY, null);
  return isPlainObject(value) ? value : null;
}

/** Writes the record (one row, replacing the previous one). */
export function writeRecord(record) {
  if (!isPlainObject(record)) throw new Error('a telegram configuration must be an object');
  settings.write(TELEGRAM_SETTINGS_KEY, record);
  return record;
}

/** Forgets the configuration entirely (the sealed token goes with the row). */
export function clearRecord() {
  settings.remove(TELEGRAM_SETTINGS_KEY);
  return { ok: true };
}
/** Maps one ledger row to the object the page reads. */
function mapDelivery(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    eventName: row.event_name ?? null,
    sessionId: row.session_id ?? null,
    executionId: row.execution_id ?? null,
    at: row.at,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * CLAIMS one event for delivery.
 *
 * The claim is `INSERT ... ON CONFLICT DO NOTHING` on the event's stable identity, so the FIRST caller
 * wins and every duplicate — a retried frame, a reconnect, a restart — is told it lost. That single
 * write is the duplicate-message guarantee.
 *
 * @returns {{ok: true, claimed: boolean}}
 */
export function claimDelivery({ id, type, eventName = null, sessionId = null, executionId = null, at } = {}) {
  const identity = String(id ?? '');
  const eventType = String(type ?? '');
  const when = typeof at === 'string' && at ? at : new Date().toISOString();

  const result = db
    .get()
    .prepare(
      `INSERT INTO telegram_deliveries (id, type, event_name, session_id, execution_id, at, status, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0)
       ON CONFLICT (id) DO NOTHING`
    )
    .run(identity, eventType, eventName, sessionId, executionId, when);

  return { ok: true, claimed: Number(result?.changes ?? 0) > 0 };
}

/** Records how one delivery ended. `status` is 'sent' or 'failed'. */
export function settleDelivery(id, { status, attempts = 0, error = null } = {}) {
  const state = status === 'sent' ? 'sent' : 'failed';
  db.get()
    .prepare(
      `UPDATE telegram_deliveries
          SET status = ?, attempts = ?, error = ?, updated_at = ?
        WHERE id = ?`
    )
    .run(state, Math.max(0, Number(attempts) || 0), error, new Date().toISOString(), String(id ?? ''));
  return { ok: true };
}

/** The most recent deliveries, newest first. Bounded, because the page is a diagnostic list. */
export function listDeliveries({ limit = TELEGRAM_READ_LIMIT } = {}) {
  const cap =
    Number.isInteger(limit) && limit > 0 ? Math.min(limit, TELEGRAM_HISTORY_LIMIT) : TELEGRAM_READ_LIMIT;
  return db
    .get()
    .prepare(
      `SELECT id, type, event_name, session_id, execution_id, at, status, attempts, error, created_at, updated_at
         FROM telegram_deliveries
        ORDER BY at DESC, created_at DESC
        LIMIT ?`
    )
    .all(cap)
    .map(mapDelivery);
}

/** How many rows the ledger holds (a diagnostic count). */
export function countDeliveries() {
  return Number(db.get().prepare('SELECT COUNT(*) AS n FROM telegram_deliveries').get()?.n ?? 0);
}

/** Removes everything beyond the newest `keep` rows. */
export function pruneDeliveries({ keep = TELEGRAM_HISTORY_LIMIT } = {}) {
  const cap = Number.isInteger(keep) && keep > 0 ? keep : TELEGRAM_HISTORY_LIMIT;
  const result = db
    .get()
    .prepare(
      `DELETE FROM telegram_deliveries
        WHERE id NOT IN (
          SELECT id FROM telegram_deliveries ORDER BY created_at DESC, rowid DESC LIMIT ?
        )`
    )
    .run(cap);
  return { ok: true, removed: Number(result?.changes ?? 0) };
}

/** Forgets the delivery ledger (used by a full reset; never by a normal save). */
export function clearDeliveries() {
  const result = db.get().prepare('DELETE FROM telegram_deliveries').run();
  return { ok: true, removed: Number(result?.changes ?? 0) };
}

