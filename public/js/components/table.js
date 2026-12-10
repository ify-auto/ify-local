/**
 * A data table.
 *
 * Every cell is text unless its column supplies a renderer, so a value from the runtime (a URL, a
 * proxy host, a mailbox subject) can never become markup. The table scrolls inside its own box:
 * a long list must not push the rest of the page out of the viewport.
 */

import { el, valueOr } from '../core/ui.js';
import { emptyState } from './states.js';

/**
 * @param {object} options
 * @param {Array<{ key: string, label: string, render?: (row: object) => any, className?: string }>} options.columns
 * @param {object[]} options.rows
 * @param {{ title: string, message?: string, action?: HTMLElement|null }} [options.empty]
 * @param {string} [options.maxHeight] - e.g. '320px'
 * @param {string} [options.label] - the table's accessible name.
 */
export function dataTable({ columns, rows, empty = null, maxHeight = '', label = '' }) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return empty ? emptyState(empty) : emptyState({ title: 'Nothing to show' });
  }

  const head = el(
    'thead',
    {},
    el('tr', {}, columns.map((column) => el('th', { scope: 'col', text: column.label })))
  );

  const body = el(
    'tbody',
    {},
    rows.map((row) =>
      el(
        'tr',
        {},
        columns.map((column) => {
          const rendered = typeof column.render === 'function' ? column.render(row) : valueOr(row[column.key]);
          return el('td', { class: column.className ?? null }, rendered);
        })
      )
    )
  );

  return el(
    'div',
    {
      class: 'table-wrap',
      style: maxHeight ? `--table-max: ${maxHeight}` : null,
      ...(label ? { role: 'region', 'aria-label': label, tabindex: '0' } : {})
    },
    el('table', { class: 'data-table' }, head, body)
  );
}

/** A badge/button cluster for a table's action cell. */
export const actionsCell = (...children) => el('td', { class: 'actions' }, ...children);
