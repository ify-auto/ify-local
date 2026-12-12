/**
 * Toasts — the result of an ACTION, not of a page load.
 *
 * A page states its own loading/empty/error condition inline; a toast is for something the
 * user just did ("the session started"), so it is transient and never the only place a
 * failure is reported.
 */

import { el } from './ui.js';
import { afterExit } from './motion.js';

const LIFETIME = 6000;

/**
 * Shows a toast.
 *
 * IT LEAVES THE WAY IT ARRIVED — over one short transition instead of vanishing. The node is removed after
 * the exit (or immediately when motion is reduced), and a second dismissal (the timer and a click) does
 * nothing at all, so a toast cannot be removed twice.
 *
 * @param {string} title - what happened.
 * @param {string} [message] - the detail, if there is one.
 * @param {'info'|'success'|'error'|'warning'} [kind]
 */
export function toast(title, message = '', kind = 'info') {
  const root = document.getElementById('toasts');
  if (!root) return;

  const node = el(
    'div',
    { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    el('div', { class: 'toast-title', text: title }),
    message ? el('div', { class: 'toast-msg', text: message }) : null
  );

  let leaving = false;
  const dismiss = () => {
    if (leaving) return;
    leaving = true;
    clearTimeout(timer);
    node.classList?.add('is-leaving');
    afterExit(node, () => node.remove());
  };

  const timer = setTimeout(dismiss, LIFETIME);
  node.addEventListener('click', dismiss);

  root.append(node);
}

/** A success toast. */
export const ok = (title, message = '') => toast(title, message, 'success');

/**
 * Reports a failed action.
 *
 * The message is whatever the API said — the code and the sentence are already user-facing —
 * and the transport case is named as such, so "refused" and "unreachable" never read alike.
 */
export function failed(action, error) {
  const message =
    error?.name === 'NetworkError'
      ? 'the local runtime did not answer'
      : (error?.message ?? 'the request was refused');
  toast(`${action} failed`, message, 'error');
}
