/**
 * Loading, empty, unavailable and error states — the words a user actually reads.
 *
 * TWO RULES, and they are why this file exists:
 *
 *  1. NOTHING technical reaches the screen: no endpoint paths, no HTTP methods, no status codes, no
 *     exception text. That detail already exists in the runtime's own log; a person in front of the
 *     panel gets a sentence and a way forward.
 *  2. NOT EVERY FAILURE IS THE SAME. Missing data, temporary unavailability and a definitive failure
 *     are different sentences, because "try again" is wrong advice for "this will not exist".
 *
 * Every state has the same shape, so a page can put one anywhere without inventing its own wording.
 */

import { el, button } from '../core/ui.js';
import { icon } from './icon.js';

/** A spinner with a sentence. */
export const loadingState = (label = 'Loading\u2026') =>
  el(
    'div',
    { class: 'state state-loading', role: 'status', 'aria-live': 'polite' },
    el('span', { class: 'spinner', 'aria-hidden': 'true' }),
    el('p', { class: 'state-msg', text: label })
  );

/** Placeholder cards, for a list that is still being read. */
export function skeletonCards(count = 3) {
  return el(
    'div',
    { class: 'record-list', 'aria-hidden': 'true' },
    Array.from({ length: count }, () => el('div', { class: 'record-card skeleton' }))
  );
}

/**
 * Nothing exists yet — and what would create something.
 *
 * @param {{ title?: string, message?: string, action?: HTMLElement|null, iconName?: string }} [options]
 */
export const emptyState = ({ title = 'Nothing here yet', message = '', action = null, iconName = 'inbox' } = {}) =>
  el(
    'div',
    { class: 'state state-empty' },
    el('span', { class: 'state-icon', 'aria-hidden': 'true' }, icon(iconName)),
    el('p', { class: 'state-title', text: title }),
    message ? el('p', { class: 'state-msg', text: message }) : null,
    action ? el('div', { class: 'state-action' }, action) : null
  );

/** The information is not available right now, with the option to ask again. */
export function unavailableState({ title = 'Unavailable', message = 'This cannot be shown right now.', onRetry = null } = {}) {
  return el(
    'div',
    { class: 'state state-warning', role: 'status' },
    el('span', { class: 'state-icon', 'aria-hidden': 'true' }, icon('warning')),
    el('p', { class: 'state-title', text: title }),
    el('p', { class: 'state-msg', text: message }),
    onRetry ? el('div', { class: 'state-action' }, button('Try again', { size: 'sm', onclick: onRetry })) : null
  );
}

/**
 * A failure the user can act on.
 *
 * `method` and `path` are still ACCEPTED so existing call sites keep working, and are deliberately not
 * rendered: they belong in the runtime log, not on a panel.
 *
 * A message that looks like a programming error ("x is not defined", "Cannot read properties of…") is
 * REPLACED, not shown: a page can pass the exception it caught, and the person reading the screen must
 * still get a sentence instead of a stack-trace fragment.
 */
const TECHNICAL = /is not defined|is not a function|Cannot read|undefined is not|null is not|SyntaxError|TypeError|at \w+ \(|\.js:\d+/i;

export function errorState({ title = 'Something went wrong', message = '', onRetry = null, action = null } = {}) {
  const shown = !message || TECHNICAL.test(String(message)) ? 'This information is unavailable right now.' : message;

  return el(
    'div',
    { class: 'state state-error', role: 'alert' },
    el('span', { class: 'state-icon', 'aria-hidden': 'true' }, icon('warning')),
    el('p', { class: 'state-title', text: title }),
    el('p', { class: 'state-msg', text: shown }),
    action || onRetry
      ? el('div', { class: 'state-action' }, action, onRetry ? button('Try again', { size: 'sm', onclick: onRetry }) : null)
      : null
  );
}

/**
 * Turns a thrown request into the same friendly state.
 *
 * The distinction that matters: a connection failure is TEMPORARY, so it offers Try again; anything
 * else is not fixed by clicking, so it does not pretend a retry would help.
 */
export function errorFor(error, what, onRetry = null) {
  const temporary = error?.name === 'NetworkError';
  const status = Number(error?.status ?? 0);

  if (temporary) {
    return errorState({
      title: 'Connection unavailable',
      message: `Could not reach ${what}. Check the connection, then try again.`,
      onRetry
    });
  }

  if (status === 401 || status === 403) {
    return errorState({ title: 'Not allowed', message: `${what} is not available to this account.`, onRetry });
  }

  if (status === 404) {
    return errorState({ title: 'Not found', message: `${what} does not exist any more.`, onRetry });
  }

  return errorState({ title: 'Unavailable', message: `${what} could not be loaded. Try again.`, onRetry });
}
