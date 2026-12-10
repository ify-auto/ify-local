/**
 * Panel, metric row and page header — the three containers every page is built from.
 *
 * A page is: a header, then one or more panels. A panel holds ONE subject, so a page never repeats
 * the same fact in two panels, and an action always lives in the header of the panel it acts on.
 */

import { el } from '../core/ui.js';
import { metric } from '../core/format.js';
import { icon } from './icon.js';

/**
 * A content container.
 *
 * @param {object} options
 * @param {string} [options.title]
 * @param {string} [options.desc]
 * @param {HTMLElement[]} [options.actions]
 * @param {HTMLElement|HTMLElement[]} [options.content]
 * @param {HTMLElement|HTMLElement[]} [options.footer]
 * @param {boolean} [options.accent]
 */
export function panel({ title = '', desc = '', actions = [], content = null, footer = null, accent = false } = {}) {
  const head =
    title || desc || actions.length
      ? el(
          'div',
          { class: 'panel-head' },
          el(
            'div',
            { class: 'panel-heading' },
            title ? el('h2', { class: 'panel-title', text: title }) : null,
            desc ? el('p', { class: 'panel-desc', text: desc }) : null
          ),
          actions.length ? el('div', { class: 'panel-actions' }, actions) : null
        )
      : null;

  return el(
    'section',
    { class: `panel${accent ? ' accent' : ''}` },
    head,
    content ? el('div', { class: 'panel-content' }, content) : null,
    footer ? el('div', { class: 'panel-footer' }, footer) : null
  );
}

/** A page header: eyebrow, title, description, actions. */
export function pageHeader({ eyebrow = 'Client', title, desc = '', actions = [] }) {
  return el(
    'div',
    { class: 'page-header' },
    el(
      'div',
      { class: 'page-header-main' },
      eyebrow ? el('div', { class: 'page-eyebrow', text: eyebrow }) : null,
      el('h1', { class: 'page-title', text: title }),
      desc ? el('p', { class: 'page-desc', text: desc }) : null
    ),
    actions.length ? el('div', { class: 'page-actions' }, actions) : null
  );
}

/**
 * The page's TWO content columns (§2.7).
 *
 * One grid, `1fr 1fr`, and the header and any status strip stay outside it. Everything else on a page
 * belongs in one of the two columns, which is what keeps a page inside one viewport.
 */
export const pageColumns = (...columns) => el('div', { class: 'page-columns' }, columns);

/** One column of that grid. */
export const column = (...children) => el('div', { class: 'page-column' }, children);

/**
 * ONE RECORD AS ONE CARD (§2.3).
 *
 * Every list in the panel renders with this: an icon, a title, a status, a few labelled fields and the
 * actions for that record. A record never becomes a table row, so no two lists look like two products.
 *
 * @param {object} options
 * @param {string} [options.iconName]
 * @param {string} options.title - the record's own name.
 * @param {string} [options.subtitle]
 * @param {HTMLElement|null} [options.status] - a status badge.
 * @param {Array<[string, unknown]>} [options.fields] - labelled values (already formatted).
 * @param {HTMLElement[]} [options.actions]
 */
export function recordCard({ iconName = '', title, subtitle = '', status = null, fields = [], actions = [] }) {
  // A caller may pass ONE action element: normalise it, because a DOM node has no `length` and the
  // actions row would silently disappear (which is exactly what it used to do).
  const actionList = Array.isArray(actions) ? actions.filter(Boolean) : actions ? [actions] : [];

  return el(
    'article',
    { class: 'record-card' },
    el(
      'div',
      { class: 'record-head' },
      iconName ? el('span', { class: 'record-icon', 'aria-hidden': 'true' }, icon(iconName)) : null,
      el(
        'div',
        { class: 'record-heading' },
        el('h3', { class: 'record-title', text: title }),
        subtitle ? el('p', { class: 'record-subtitle', text: subtitle }) : null
      ),
      status ? el('div', { class: 'record-status' }, status) : null
    ),
    fields.length
      ? el(
          'dl',
          { class: 'record-fields' },
          fields.flatMap(([label, value]) => [
            el('dt', { text: label }),
            el('dd', {}, value === null || value === undefined || value === '' ? el('span', { class: 'empty-value', text: 'Unavailable' }) : value)
          ])
        )
      : null,
    actionList.length ? el('div', { class: 'record-actions' }, actionList) : null
  );
}


/**
 * A row of headline numbers.
 *
 * @param {Array<{ label: string, value: unknown, sub?: string, tone?: string }>} items
 */
export function metricRow(items) {
  return el(
    'div',
    { class: 'metric-row' },
    items.map((item) => metric(item.label, item.value, { sub: item.sub ?? '', tone: item.tone ?? '' }))
  );
}

