/**
 * ONE SELECTABLE ROW — the row of a list the operator may choose several of (the OAuth audience).
 *
 * THE CONTROL IS REAL, THE MARK IS DRAWN. Underneath is a checkbox, so focus, Space, `aria-checked` and the
 * platform's own keyboard behaviour are the browser's; what is SEEN is `css/components.css` §28 — a square that
 * fills with the accent and pops its glyph in. A browser-default checkbox is never shown, and the row is a
 * `<label>`, so a click anywhere on the row is a click on its input.
 *
 * `set()` is the ONE place the state moves: it writes the input and re-derives the class, so the mark and the
 * control cannot disagree — a row repainted from a fresh document never lies about what is ticked.
 *
 * @param {object} options
 * @param {string} [options.id] - the row's identity, handed back to `onToggle` and kept on `data-id`.
 * @param {string} options.title - the row's own name, shown in the mono face.
 * @param {string} [options.subtitle] - one quiet line under the title.
 * @param {HTMLElement|HTMLElement[]} [options.meta] - right-aligned trailing content (a badge, an action).
 * @param {boolean} [options.checked]
 * @param {boolean} [options.disabled]
 * @param {(checked: boolean, id: string) => void} [options.onToggle]
 * @returns {{ root: HTMLElement, input: HTMLInputElement, checked: boolean, set: (checked: boolean) => void }}
 */

import { el } from '../core/ui.js';
import { icon } from './icon.js';

export function selectRow({
  id = '',
  title = '',
  subtitle = '',
  meta = null,
  checked = false,
  disabled = false,
  onToggle = null
} = {}) {
  const input = el('input', {
    class: 'select-row-input',
    type: 'checkbox',
    checked: checked === true,
    disabled: disabled === true
  });

  const mark = el('span', { class: 'select-row-mark', 'aria-hidden': 'true' }, icon('check', 'select-row-glyph'));

  const root = el(
    'label',
    { class: `select-row${checked ? ' is-selected' : ''}` },
    input,
    mark,
    el(
      'span',
      { class: 'select-row-text' },
      el('span', { class: 'select-row-title mono', text: title }),
      subtitle ? el('span', { class: 'select-row-sub', text: subtitle }) : null
    ),
    meta ? el('span', { class: 'select-row-meta' }, meta) : null
  );
  root.dataset.id = id;

  /** Reflects the state on the row — the ONE place the class and the input agree. */
  const render = () => {
    root.classList.toggle('is-selected', input.checked);
  };

  input.addEventListener('change', () => {
    render();
    if (onToggle) onToggle(input.checked, id);
  });
  render();

  return {
    root,
    input,
    get checked() {
      return input.checked;
    },
    set(next) {
      input.checked = next === true;
      render();
    }
  };
}
