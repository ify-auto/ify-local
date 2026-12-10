/**
 * Pagination for any collection that could outgrow the viewport.
 *
 * Pages never scroll (§2.5), so a long list is bounded by a page size and this control. It owns no
 * data: the caller keeps the page index and re-renders, which keeps one source of truth per list.
 *
 * Accessible by construction: a labelled group, `disabled` on the ends, `aria-current` on the page.
 */

import { el, button } from '../core/ui.js';

/** How many records one page holds, for every list in the panel. */
export const PAGE_SIZE = 4;

/** The slice of `items` for `page` (0-based), clamped so a shrinking list cannot land out of range. */
export function pageOf(items, page = 0, size = PAGE_SIZE) {
  const list = Array.isArray(items) ? items : [];
  const pages = Math.max(1, Math.ceil(list.length / size));
  const index = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  return { items: list.slice(index * size, index * size + size), page: index, pages, total: list.length };
}

/**
 * The control itself.
 *
 * @param {{ page: number, pages: number, total?: number, onPage: (page: number) => void, label?: string }} options
 * @returns {HTMLElement|null} null when everything fits on one page and there is nothing to say.
 */
export function pagination({ page = 0, pages = 1, total = 0, onPage, label = 'items' } = {}) {
  if (pages <= 1) return null;

  const go = (next) => (event) => {
    event.preventDefault();
    if (next < 0 || next > pages - 1 || next === page) return;
    onPage?.(next);
  };

  return el(
    'nav',
    { class: 'pagination', 'aria-label': `Pages of ${label}` },
    el(
      'button',
      {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        text: 'Previous',
        disabled: page <= 0,
        onclick: go(page - 1),
        'aria-label': 'Previous page'
      }
    ),
    el('span', {
      class: 'pagination-info',
      role: 'status',
      'aria-current': 'page',
      text: `Page ${page + 1} of ${pages}${total ? ` \u00b7 ${total} ${label}` : ''}`
    }),
    button('Next', { kind: '', size: 'sm', onclick: go(page + 1), disabled: page >= pages - 1, title: 'Next page' })
  );
}
