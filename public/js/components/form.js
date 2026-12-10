/**
 * Form pieces, including the one button every action on this panel uses.
 *
 * `actionButton` is the reason a user cannot start the same session twice: while its work is in
 * flight the button is disabled, `aria-busy`, and says so, and the same handler cannot be re-entered.
 * A failure is reported as a toast (the action's own result) and the page decides whether it also needs
 * an inline message.
 *
 * THE PENDING STATE IS BORROWED, NOT OWNED. It is `setBusy` from `core/ui.js`, the same helper a card
 * uses to say "Starting…" in place, so there is exactly one implementation of a busy button.
 */

import { button, el, setBusy } from '../core/ui.js';
import { failed } from '../core/notify.js';

/**
 * A button that runs one async action, with a pending state.
 *
 * @param {string} label
 * @param {object} options
 * @param {'primary'|'secondary'|'ghost'|'danger'|''} [options.kind] - the variant (`variant` is accepted too).
 * @param {'sm'|'md'|'lg'|''} [options.size]
 * @param {string} [options.title]
 * @param {string} [options.iconName]
 * @param {string} [options.busyLabel] - what it says while running; the label itself by default.
 * @param {() => Promise<any>} options.run
 * @param {(result: any) => void} [options.onDone]
 * @returns {HTMLButtonElement} the button, with `setBusy(busy, {label})` attached for a caller that
 *   drives the pending state from somewhere else (a card reflecting a lifecycle, for example).
 */
export function actionButton(
  label,
  {
    kind = '',
    variant = '',
    size = '',
    title = '',
    iconName = '',
    busyLabel = '',
    managed = false,
    run,
    onDone = null
  } = {}
) {
  const node = button(label, { variant: variant || kind, size, title, iconName });

  node.addEventListener('click', async () => {
    if (node.disabled) return;

    // `managed` means the CALLER owns the pending state: the session card drives it from the lifecycle
    // layer, because a start can still be running after this click's own request has answered.
    if (!managed) setBusy(node, true, { label: busyLabel || label });

    try {
      const result = await run();
      if (onDone) onDone(result);
    } catch (error) {
      failed(label, error);
    } finally {
      // A removed button (its card was replaced) is simply not painted again.
      if (!managed) {
        if (node.isConnected) setBusy(node, false);
        else node.disabled = false;
      }
    }
  });

  /** Lets a page/card own the pending state (a lifecycle that outlives this click). */
  node.setBusy = (busy, options = {}) => setBusy(node, busy, { label: busyLabel || label, ...options });

  return node;
}

/** A row of form controls. */
export const formActions = (...children) => el('div', { class: 'form-actions' }, ...children);

/** An inline message slot: created empty, filled by `setMessage`. */
export const messageSlot = () => el('div', { class: 'state-msg', role: 'status' });

/**
 * Fills a message slot.
 *
 * @param {HTMLElement} node
 * @param {string} message - empty clears it.
 * @param {'error'|'warning'|'info'} [tone]
 */
export function setMessage(node, message, tone = 'info') {
  if (!message) {
    node.replaceChildren();
    node.className = 'state-msg';
    return;
  }
  node.className = `notice is-${tone}`;
  node.replaceChildren(document.createTextNode(message));
}
