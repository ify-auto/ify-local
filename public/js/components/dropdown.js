/**
 * The IFY dropdown — a real listbox, not a restyled `<select>`.
 *
 * WHY NOT `<select>`: the panel is a dark, branded interface with hints and long labels, and a native
 * select renders the OPERATING SYSTEM's popup (white, unstyleable, a different font). This is the same
 * control everywhere: a branded trigger, a branded list, and real keyboard and screen-reader behaviour.
 *
 * POSITIONING. The panel renders in a PORTAL at the end of `<body>` and is placed with `fixed` coordinates
 * measured from the trigger. That is what keeps it out of the clipping and stacking contexts of dialogs,
 * cards and scroll containers — the reason a dropdown inside a modal usually ends up cut off.
 *
 * PAGINATION, NOT SCROLLING. The list shows ONE PAGE of options (six by default; `pageSize` changes it)
 * with a compact footer: Previous, `current / total`, Next. It never scrolls — and that is also what makes
 * it reliable: a scrolling list has to fight the global `scroll` dismissal, so a scroll INSIDE the list
 * looked like the page scrolling and the list closed under the pointer. The footer is a SIBLING of the
 * listbox, never inside it (a listbox holds options and groups only), and a paged list reserves its rows so
 * the panel keeps ONE height while the operator clicks through the pages.
 *
 * ACCESSIBILITY. `role="combobox"` + `aria-expanded` + `aria-controls` on the trigger, `role="listbox"`
 * with `role="option"`/`aria-selected` on the list, `aria-activedescendant` for the highlighted row,
 * Escape to dismiss (returning focus), Enter/Space to choose, Home/End/Arrows to move (across pages too),
 * Tab to leave. The pager is two real buttons plus a polite live region carrying the page number.
 */

import { el } from '../core/ui.js';
import { icon } from './icon.js';
import { DEFAULT_PAGE_SIZE, pageOfIndex, pageSizeOf, pageWindow } from './paging.js';

/** One portal for every open list, so lists never fight over stacking order. */
function portal() {
  let root = document.getElementById('dropdown-portal');
  if (!root) {
    root = el('div', { id: 'dropdown-portal' });
    document.body.append(root);
  }
  return root;
}

let sequence = 0;

/**
 * Builds one dropdown.
 *
 * @param {object} options
 * @param {string} [options.label] - the visible field label.
 * @param {string} [options.description] - one line of help under the trigger.
 * @param {Array<{ value: string, label: string, hint?: string }>} options.options
 * @param {string} [options.value] - the selected value.
 * @param {string} [options.placeholder]
 * @param {boolean} [options.disabled]
 * @param {string} [options.emptyLabel]
 * @param {number} [options.pageSize] - options per page (default 6); the ONE place the size is decided.
 * @param {(value: string, option: object) => void} [options.onChange]
 */
export function createDropdown({
  label = '',
  description = '',
  options = [],
  value = '',
  placeholder = 'Select…',
  disabled = false,
  emptyLabel = 'Nothing to choose from',
  pageSize = DEFAULT_PAGE_SIZE,
  onChange = null
} = {}) {
  const id = `dd-${(sequence += 1)}`;
  const size = pageSizeOf(pageSize);
  let items = Array.isArray(options) ? options.slice() : [];
  let current = String(value ?? '');
  let open = false;
  let active = -1;
  let page = 1;

  const valueNode = el('span', { class: 'dd-value' });
  const trigger = el('button', {
    class: 'dd-trigger',
    type: 'button',
    role: 'combobox',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': `${id}-list`,
    'aria-label': label || placeholder,
    onclick: () => (open ? close() : show())
  });
  trigger.append(valueNode, icon('chevron', 'dd-chevron'));

  const list = el('ul', { class: 'dd-list', id: `${id}-list`, role: 'listbox', tabindex: '-1' });

  // The pager is a SIBLING of the listbox. `mousedown` is swallowed so the trigger keeps focus and the list
  // does not blur-close before the page changes.
  const pagerPrev = el('button', {
    class: 'dd-pager-button dd-pager-prev',
    type: 'button',
    'aria-label': 'Previous page',
    title: 'Previous page',
    onmousedown: (event) => {
      event.preventDefault();
      goTo(page - 1);
    }
  });
  pagerPrev.append(icon('chevron', 'dd-pager-icon'));

  const pagerNext = el('button', {
    class: 'dd-pager-button dd-pager-next',
    type: 'button',
    'aria-label': 'Next page',
    title: 'Next page',
    onmousedown: (event) => {
      event.preventDefault();
      goTo(page + 1);
    }
  });
  pagerNext.append(icon('chevron', 'dd-pager-icon'));

  const pagerInfo = el('span', { class: 'dd-pager-info', 'aria-live': 'polite' });
  const pager = el(
    'div',
    { class: 'dd-pager', role: 'group', 'aria-label': `${label || placeholder} pages`, hidden: 'hidden' },
    pagerPrev,
    pagerInfo,
    pagerNext
  );

  const panel = el('div', { class: 'dd-panel', hidden: 'hidden' }, list, pager);

  const root = el(
    'div',
    { class: 'dd' },
    label ? el('span', { class: 'dd-label', id: `${id}-label`, text: label }) : null,
    trigger,
    description ? el('span', { class: 'dd-hint', text: description }) : null
  );

  /** The ONE page window this dropdown is showing: bounds, page count and button states. */
  function windowOf() {
    return pageWindow(page, items.length, size);
  }

  /**
   * The visible options, rebuilt from the current page — never the whole list, and never a scroller.
   *
   * The option id carries the GLOBAL index (`…-option-3`), so a highlight, a choice and
   * `aria-activedescendant` keep meaning the same option while pages change underneath them.
   */
  function renderOptions(view) {
    list.replaceChildren();

    if (!items.length) {
      list.classList.remove('is-paged');
      list.append(el('li', { class: 'dd-empty', role: 'presentation', text: emptyLabel }));
      return;
    }

    // A paged list reserves a FULL page of rows, so the footer does not jump between pages and the panel
    // keeps one height while the operator clicks through it. CSS reads the row count from `--dd-rows`.
    list.classList.toggle('is-paged', view.pages > 1);
    list.style.setProperty('--dd-rows', String(size));

    for (let index = view.from; index < view.to; index += 1) {
      const option = items[index];
      const selected = String(option.value) === current;
      const node = el(
        'li',
        {
          class: `dd-option${selected ? ' is-selected' : ''}`,
          role: 'option',
          id: `${id}-option-${index}`,
          'aria-selected': selected ? 'true' : 'false',
          // A listbox that shows ONE page of a longer list must say where each row sits in the WHOLE list,
          // or a screen reader would announce "1 of 6" for what is really option 7 of 13.
          'aria-setsize': String(items.length),
          'aria-posinset': String(index + 1),
          onmousedown: (event) => {
            // mousedown, not click: the trigger must not blur-close the list before the choice lands.
            event.preventDefault();
            choose(index);
          }
        },
        el('span', { class: 'dd-option-label', text: option.label ?? String(option.value) }),
        option.hint ? el('span', { class: 'dd-option-hint', text: option.hint }) : null,
        selected ? icon('check', 'dd-check') : null
      );
      node.dataset.value = String(option.value);
      node.dataset.index = String(index);
      list.append(node);
    }
  }

  /** The footer: hidden for a single page (nothing to page through) and for an empty list. */
  function renderPager(view) {
    const multi = view.pages > 1;
    pager.hidden = !multi;

    if (!multi) {
      pagerInfo.textContent = '';
      pagerPrev.disabled = true;
      pagerNext.disabled = true;
      return;
    }

    pagerPrev.disabled = !view.hasPrev;
    pagerNext.disabled = !view.hasNext;
    pagerInfo.textContent = `${view.page} / ${view.pages}`;
  }

  /** Renders the current page, the footer and the highlight — the ONE place the panel is drawn. */
  function render() {
    const view = windowOf();
    page = view.page;
    renderOptions(view);
    renderPager(view);
    highlight();
    return view;
  }

  /** Places the portal panel against the trigger, flipping above when the room below is short. */
  function position() {
    const rect = trigger.getBoundingClientRect();
    const view = windowOf();
    const gap = 6;
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;

    // The height is the PAGE, not the content: a paged list reserves its rows, and the pager adds a footer.
    const rows = view.pages > 1 ? size : Math.max(1, view.count);
    const height = rows * 38 + 12 + (view.pages > 1 ? 34 : 0) + 2;

    const below = viewportHeight - rect.bottom - gap - 8;
    const above = rect.top - gap - 8;
    const placeAbove = below < height && above > below;
    const top = placeAbove ? rect.top - gap - height : rect.bottom + gap;
    const width = Math.max(rect.width, 220);
    const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));

    panel.style.minWidth = `${Math.round(rect.width)}px`;
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(Math.max(8, Math.min(top, viewportHeight - height - 8)))}px`;
  }


  function show() {
    if (disabled || open) return;
    open = true;

    // INITIAL PAGE: the page the CURRENT value lives on, so the selected option is visible and its styling
    // is never hidden by pagination. With nothing selected, the list opens at the first page.
    const selectedIndex = items.findIndex((option) => String(option.value) === current);
    page = selectedIndex >= 0 ? pageOfIndex(selectedIndex, size) : 1;
    active = selectedIndex >= 0 ? selectedIndex : items.length ? 0 : -1;

    render();
    portal().append(panel);
    panel.hidden = false;
    list.hidden = false;
    position();
    trigger.setAttribute('aria-expanded', 'true');
    root.classList.add('is-open');
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
  }

  function close({ focus = false } = {}) {
    if (!open) return;
    open = false;
    panel.remove();
    panel.hidden = true;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    root.classList.remove('is-open');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('scroll', onScroll, true);
    if (focus) trigger.focus();
  }

  /**
   * The dismissal rule for scrolling.
   *
   * A `scroll` event from INSIDE the panel is the panel's own business. This is the exact event that used
   * to close a long list the moment the operator scrolled it — the reason the old scrollbar "did not work".
   * Nothing scrolls in the panel any more, but the rule stays: it is a rule, not a workaround.
   */
  function onScroll(event) {
    if (panel.contains(event.target) || list.contains(event.target)) return;
    close();
  }

  function onOutside(event) {
    if (!root.contains(event.target) && !panel.contains(event.target)) close();
  }

  /** Moves to another page WITHOUT touching the selection, keeping the highlight on a visible row. */
  function goTo(next) {
    if (!open) return;
    const view = pageWindow(next, items.length, size);
    if (view.pages === 0 || view.page === page) return;

    page = view.page;
    // If the active option is not on this page, the page's first row becomes active, so Enter always
    // chooses something that is on screen.
    if (active < 0 || pageOfIndex(active, size) !== page) active = view.from;

    render();
    position();
  }

  function highlight() {
    const nodes = [...list.querySelectorAll('.dd-option')];
    nodes.forEach((node) => node.classList.toggle('is-active', Number(node.dataset.index) === active));
    const node = nodes.find((entry) => Number(entry.dataset.index) === active);
    if (node) {
      trigger.setAttribute('aria-activedescendant', node.id);
    } else {
      // The highlighted option is on another page: naming a row that is not rendered would be a lie.
      trigger.removeAttribute('aria-activedescendant');
    }
  }

  function choose(index) {
    const option = items[index];
    const changed = option ? String(option.value) !== current : false;
    if (option) current = String(option.value);
    renderValue();
    close({ focus: true });
    if (changed) onChange?.(current, option);
  }

  /** Follows the highlight onto its own page, so arrow keys cross page boundaries naturally. */
  function moveToActive() {
    if (active < 0) return;
    const wanted = pageOfIndex(active, size);
    if (wanted !== page) {
      page = wanted;
      render();
      position();
      return;
    }
    highlight();
  }

  function onKey(event) {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        show();
      }
      return;
    }

    // A key pressed ON a pager button belongs to that button (Enter activates it). Only Escape and Tab
    // mean the same thing there as anywhere else in the dropdown.
    if (pager.contains(event.target) && event.key !== 'Escape' && event.key !== 'Tab') return;

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        close({ focus: true });
        break;
      case 'ArrowDown':
        event.preventDefault();
        active = Math.min(items.length - 1, active + 1);
        moveToActive();
        break;
      case 'ArrowUp':
        event.preventDefault();
        active = Math.max(0, active - 1);
        moveToActive();
        break;
      case 'Home':
        event.preventDefault();
        active = 0;
        moveToActive();
        break;
      case 'End':
        event.preventDefault();
        active = items.length - 1;
        moveToActive();
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        choose(active);
        break;
      case 'Tab':
        close();
        break;
      default:
        break;
    }
  }


  /** The visible value: the selected option's label, the placeholder, or the empty label. */
  function renderValue() {
    const selected = items.find((option) => String(option.value) === current);
    valueNode.textContent = items.length === 0 ? emptyLabel : selected ? selected.label ?? String(selected.value) : placeholder;
    valueNode.classList.toggle('is-placeholder', !selected);
    trigger.disabled = disabled || items.length === 0;
    trigger.classList.toggle('is-empty', items.length === 0);
  }

  /** Keeps the page valid, and shows the row the current value lives on when it has one. */
  function followValue() {
    const index = items.findIndex((option) => String(option.value) === current);
    if (index >= 0) {
      page = pageOfIndex(index, size);
      active = index;
      return;
    }

    const view = pageWindow(page, items.length, size);
    page = view.page;
    if (active < 0 || active >= items.length) active = view.count > 0 ? view.from : -1;
  }

  renderValue();

  return {
    root,
    /** The selected value, as the API expects it. */
    get value() {
      return current;
    },
    /** The page on screen (1-based), and how many there are — for a caller, a test, a diagnostic. */
    get page() {
      return page;
    },
    get pages() {
      return pageWindow(page, items.length, size).pages;
    },
    /** The page size this instance was built with. */
    get pageSize() {
      return size;
    },
    /** Selects a value without firing `onChange` (the caller drives the state). */
    set(value) {
      current = String(value ?? '');
      renderValue();
      if (open) {
        followValue();
        render();
        position();
      }
    },
    setOptions(next) {
      items = Array.isArray(next) ? next.slice() : [];
      if (!items.some((option) => String(option.value) === current)) current = '';
      renderValue();
      if (open) {
        // A shorter list can strand the page: re-clamp FIRST, then render, so an empty page is never shown.
        followValue();
        render();
        position();
      }
    },
    setDisabled(next) {
      disabled = Boolean(next);
      renderValue();
      if (disabled) close();
    },
    close
  };
}

