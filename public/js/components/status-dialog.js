/**
 * THE SHARED STATUS DIALOG — a modal that reads like a card: a title, label/value ROWS, an action row.
 *
 * It composes the two things that already own those looks — `core/dialog.js` for the modal chrome and
 * `card-shell.js` for the rows — instead of inventing a third one, so the same message read in a dialog and
 * read on a card is the same object with the same rhythm.
 *
 * WHAT IT IS NOT: a form, a confirmation, or a place a page builds its own footer. A caller hands over rows
 * and actions, and nothing else.
 */

import { el, button } from '../core/ui.js';
import { openModal } from '../core/dialog.js';
import { cardFields } from './card-shell.js';

/**
 * Opens a status dialog.
 *
 * @param {object} [options]
 * @param {string} [options.title] - the header's title.
 * @param {string} [options.desc] - one sentence under the title.
 * @param {string} [options.iconName] - a key of the icon registry.
 * @param {Array<[string, unknown]>} [options.rows] - the body, in `cardFields`' own shape.
 * @param {HTMLElement[]} [options.actions] - the footer's actions, before Close.
 * @param {boolean} [options.wide]
 * @returns {{ close: () => void, body: HTMLElement, footer: HTMLElement }}
 */
export function openStatusDialog({
  title = 'Details',
  desc = '',
  iconName = '',
  rows = [],
  actions = [],
  wide = false
} = {}) {
  const { body, footer, close } = openModal(title, { desc, iconName, wide });

  const fields = cardFields(rows);
  body.append(fields ?? el('p', { class: 'modal-text', text: 'Nothing to show.' }));

  footer.append(
    el(
      'div',
      { class: 'modal-actions' },
      el('span', { class: 'modal-actions-spacer' }),
      button('Close', { onclick: () => close() }),
      ...(Array.isArray(actions) ? actions.filter((action) => action !== null && action !== undefined) : [])
    )
  );

  return { close, body, footer };
}
