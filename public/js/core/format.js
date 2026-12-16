/**
 * Status badges, headline metrics and the date formatters.
 *
 * Kept apart from `ui.js` so the DOM builder stays small: these are the pieces that carry a
 * CONVENTION (a state always shows its label, a metric always shows one number), and a page
 * that invents its own would be the start of a second visual language.
 */

import { el, dash } from './ui.js';

/** State name → badge tone. A label this table does not know falls back to `idle`. */
const TONES = {
  ok: 'success',
  success: 'success',
  ready: 'success',
  running: 'running',
  open: 'running',
  active: 'active',
  available: 'success',
  idle: 'idle',
  stopped: 'idle',
  closed: 'idle',
  completed: 'success',
  signed_in: 'success',
  connected: 'success',
  defer: 'idle',
  restart: 'running',
  pending: 'warning',
  starting: 'warning',
  warning: 'warning',
  limited: 'warning',
  unavailable: 'error',
  error: 'error',
  failed: 'error',
  blocked: 'error',
  incompatible: 'error',
  invalid: 'error',
  missing: 'warning',
  not_configured: 'warning',
  disconnected: 'idle',
  signed_out: 'idle'
};

/**
 * A status badge that ALWAYS carries its text, so state is never conveyed by colour alone.
 *
 * @param {string} label - the state as the backend named it.
 * @param {string} [tone] - force a tone; otherwise the table decides.
 */
/**
 * Friendly names for the states this panel actually receives.
 *
 * The server speaks in identifiers (`signed_in`, `no_payload`, `delete when done`); a user reads
 * sentences. Anything not listed here is made readable mechanically rather than shown raw, so a new
 * server value degrades into words instead of an underscore soup.
 */
const STATE_LABELS = Object.freeze({
  signed_in: 'Signed in',
  signed_out: 'Signed out',
  signing_in: 'Signing in',
  invalid_key: 'Key refused',
  account_error: 'Account problem',
  connected: 'Connected',
  disconnected: 'Disconnected',
  checking: 'Checking',
  unknown: 'Unknown',
  unavailable: 'Unavailable',
  no_payload: 'No payload',
  not_configured: 'Not configured',
  configured: 'Configured',
  ready: 'Ready',
  'not ready': 'Not ready',
  verifying: 'Verifying',
  idle: 'Idle',
  open: 'Open',
  starting: 'Starting',
  running: 'Running',
  failed: 'Failed',
  closed: 'Closed',
  active: 'Active',
  revoked: 'Revoked',
  disabled: 'Disabled',
  enabled: 'Enabled',
  pending: 'Pending',
  expired: 'Expired',
  kept: 'Kept',
  delete: 'Delete when done',
  deleted: 'Deleted',
  available: 'Available',
  unavailable_now: 'Unavailable',
  none: 'None',
  selected: 'Default',
  root: 'Root',
  lts: 'LTS',
  ok: 'Working',
  sealed: 'Sealed',
  draft: 'Draft'
});

/** `some_state_id` -> `Some state id`, for anything the table above does not name. */
const readable = (value) =>
  String(value)
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/^./, (first) => first.toUpperCase());

/** One status badge: a tone, a dot and a human word. Never a raw identifier. */
export function statusBadge(label, tone = '') {
  const key = String(label ?? '').toLowerCase();
  const cls = tone || TONES[key] || 'idle';
  const shown = STATE_LABELS[key] ?? readable(label ?? 'Unknown');
  return el('span', { class: `badge badge-${cls}`, text: shown });
}

/**
 * A headline number, set as a FIGURE.
 *
 * A number is the loudest thing in its tile; a value that is a word (`Connected`,
 * `blsify@4.8.5`) is not a figure and is set at text size, so the strip never
 * shouts a status at the size of a count. The test is on the value itself, not on
 * its length: `9` and `12` are figures, `None` is not.
 */
const FIGURE = /^-?\d[\d.,]*\s*%?$/;
const isFigure = (value) => FIGURE.test(String(value ?? '').trim());

/** One headline number with its label and an optional sub-line. */
export function metric(label, value, { sub = '', tone = '' } = {}) {
  const shown = String(value ?? '\u2014');
  return el(
    'div',
    { class: 'metric' },
    el('div', { class: 'metric-label', text: label }),
    el('div', {
      class: `metric-value${tone ? ` ${tone}` : ''}${isFigure(shown) ? '' : ' is-text'}`,
      text: shown,
      title: shown
    }),
    sub ? el('div', { class: 'metric-sub', text: sub }) : null
  );
}

/** A label/value pair rendered as a `dt`/`dd` inside a caller's `dl`. */
export const kvPair = (label, value) => [el('dt', { text: label }), el('dd', {}, value ?? dash())];

/** ISO → 2026-10-30 14:21:08 (UTC). */
export function fmtDate(iso) {
  if (!iso) return '\u2014';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toISOString().replace('T', ' ').slice(0, 19);
}

/** ISO → HH:MM:SS. */
export function fmtTime(iso) {
  if (!iso) return '\u2014';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toISOString().slice(11, 19);
}

/** ISO → 42s ago / 12m ago / 3h ago / 2d ago. */
export function fmtAgo(iso) {
  if (!iso) return '\u2014';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return String(iso);
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** A long technical value, shortened for a table cell. */
export function short(value, length = 16) {
  const value2 = String(value ?? '');
  if (!value2) return '\u2014';
  return value2.length > length ? `${value2.slice(0, length)}\u2026` : value2;
}

/**
 * WHICH ACCOUNT an appointment-proxy record belongs to, as a card names it.
 *
 * The server attributes every appointment to the profile the session is bound to (`account.profileId` /
 * `account.localProfileId`) and carries the address the payload reported, when it named one. A record with none of
 * them describes the profile the operator is signed in as, and says exactly that instead of looking blank.
 */
export function accountLabel(account) {
  if (!account || typeof account !== 'object') return 'current authenticated profile';
  if (typeof account.email === 'string' && account.email) return account.email;
  if (typeof account.localProfileId === 'string' && account.localProfileId) return account.localProfileId;
  if (typeof account.profileId === 'string' && account.profileId) return account.profileId;
  return 'current authenticated profile';
}
