/**
 * A RESPONSIVE CARD GALLERY with capacity-aware pagination.
 *
 * WHAT THIS LAYER OWNS, and nothing else:
 *
 *   the collection · the current page · the page capacity · the rows per page · the rendered column
 *   count · page navigation · dataset changes · page clamping · the empty state.
 *
 * WHAT IT KNOWS NOTHING ABOUT: profiles, sessions, proxies, extensions, any record's fields, any API
 * response or any action. A page hands it records and a function that builds ONE card; everything a
 * card says stays in that page.
 *
 * CAPACITY IS MEASURED, NEVER ASSUMED. The stylesheet decides the columns (`auto-fill, minmax(...)`),
 * so the browser has already answered the question: `getComputedStyle(...).gridTemplateColumns` is the
 * resolved track list, and its length is the column count. A page holds `columns × 2` cards — two rows
 * — which is 4 on a two-column panel, 6 on three, 8 on four.
 *
 * A grid that cannot be measured (a hidden tab, or a grid not laid out yet) falls back to the width
 * arithmetic and then to the column count already known, because "I cannot see it" must never be read
 * as "it is one column wide". The observer re-measures as soon as the panel is shown again.
 *
 * A ResizeObserver, never a timer: the capacity is recalculated exactly when the grid's column count
 * changes, and only then does the gallery repaint. No polling, no reload.
 */

import { el } from '../core/ui.js';
import { pageOf, pagination } from './pagination.js';

/** TWO ROWS PER PAGE, by default, on every gallery that uses this module. */
export const ROWS_PER_PAGE = 2;

/** The fallback minimum card width, matching the stylesheet's own default. */
const DEFAULT_MIN_CARD = 248;

/** The fallback gallery gap, matching the stylesheet's own default. */
const DEFAULT_GAP = 12;

/**
 * How many columns a `width`-wide grid of `min`-wide cards holds.
 *
 * The same arithmetic `repeat(auto-fill, minmax(min, 1fr))` performs: `floor((width + gap) / (min + gap))`.
 * Used only when the resolved track list cannot be read (a detached or not-yet-laid-out grid).
 */
export function columnsForWidth(width, { min = DEFAULT_MIN_CARD, gap = DEFAULT_GAP } = {}) {
  const available = Math.max(0, Number(width) || 0);
  if (!available) return 0;
  const cardWidth = Math.max(1, Number(min) || DEFAULT_MIN_CARD);
  const spacing = Math.max(0, Number(gap) || 0);
  return Math.max(1, Math.floor((available + spacing) / (cardWidth + spacing)));
}

/** Cards one page holds: the rendered columns × the rows a page shows. */
export function capacityOf(columns, rows = ROWS_PER_PAGE) {
  const safeColumns = Math.max(1, Math.trunc(Number(columns) || 1));
  const safeRows = Math.max(1, Math.trunc(Number(rows) || 1));
  return safeColumns * safeRows;
}

/** The number of tracks the browser actually laid out, or 0 when that cannot be measured. */
export function renderedColumns(node) {
  if (!node || typeof getComputedStyle !== 'function') return 0;
  const template = getComputedStyle(node).gridTemplateColumns;
  return String(template ?? '')
    .split(' ')
    .filter((part) => part && part !== 'none' && part !== 'normal').length;
}

/** The card map's key: the page's own stable id, never a rendered label. */
const defaultKey = (item, index) => String(item?.id ?? index);

/**
 * Creates one gallery: a grid, a pager host, and the arithmetic between them.
 *
 * @param {object} options
 * @param {string} [options.className] - the grid's classes (a shared one plus the page's own).
 * @param {string} [options.pagerClassName] - the pager host's classes.
 * @param {'list'|'presentation'|null} [options.role]
 * @param {string} [options.ariaLabel]
 * @param {number} [options.minCard] - the stylesheet's minimum card width, for the fallback measure.
 * @param {number} [options.gap] - the gallery gap, for the fallback measure.
 * @param {number} [options.rowsPerPage] - two by default.
 * @param {number} [options.page] - the page to start on.
 * @param {string} [options.label] - what the pager calls the collection ("profiles", "sessions", …).
 * @param {(item: any, index: number) => string} [options.key]
 * @param {(item: any) => HTMLElement} options.card - builds ONE card; the page owns this entirely.
 * @param {(() => HTMLElement)|null} [options.empty] - what an empty collection shows.
 * @param {((page: number) => void)|null} [options.onPage] - called whenever the current page changes.
 * @param {boolean} [options.observe] - watch the grid for a column-count change (default true).
 */
export function createCardGallery({
  className = 'card-gallery',
  pagerClassName = 'card-gallery-pager',
  role = 'list',
  ariaLabel = '',
  minCard = DEFAULT_MIN_CARD,
  gap = DEFAULT_GAP,
  rowsPerPage = ROWS_PER_PAGE,
  page = 0,
  label = 'items',
  key = defaultKey,
  signature = null,
  card,
  empty = null,
  onPage = null,
  observe = true
} = {}) {
  if (typeof card !== 'function') throw new TypeError('createCardGallery needs a `card` builder');

  const grid = el('div', { class: className, role, 'aria-label': ariaLabel || null });
  const pagerHost = el('div', { class: pagerClassName });
  const element = el('div', { class: 'card-gallery-host' }, grid, pagerHost);

  let items = [];
  let current = Math.max(0, Math.trunc(Number(page) || 0));
  /** Until the grid can be measured the page is ONE column: the honest floor, not a guess of six. */
  let capacity = capacityOf(1, rowsPerPage);
  let columns = 1;
  let observer = null;

  /** The nodes currently in the grid, by key, so ONE record can be repainted in place. */
  const nodes = new Map();

  /** key → the signature its CURRENT node was built from. */
  const signatures = new Map();

  const keyOf = (item, index) => String(key(item, index));
  /**
   * What a card's rendering depends on, as a string — or null when the page has not opted in.
   *
   * A null signature means "always rebuild this card", which is exactly the behaviour every page had
   * before, so opting in is per page and never a change forced on the others.
   */
  function signatureOf(item) {
    if (typeof signature !== 'function') return null;
    try {
      const mark = signature(item);
      return mark === null || mark === undefined ? null : String(mark);
    } catch {
      return null;
    }
  }


  /**
   * Reads the grid's own answer. Returns true only when the CAPACITY changed, so a height change (which
   * a ResizeObserver also reports) never causes a repaint of its own.
   */
  function measure() {
    if (!grid.isConnected) return false;
    const width = Math.max(0, Math.round(grid.clientWidth ?? 0));
    // The resolved track list is the browser's own answer. A grid inside a HIDDEN panel has no width, so
    // the resolved list may not be available either; the last measured column count then stands, because
    // "I cannot see it" must never be read as "it is one column wide". The observer re-measures the
    // moment the panel is shown again.
    const nextColumns = renderedColumns(grid) || columnsForWidth(width, { min: minCard, gap }) || columns;
    const nextCapacity = capacityOf(nextColumns, rowsPerPage);
    if (nextCapacity === capacity) {
      columns = nextColumns;
      return false;
    }
    columns = nextColumns;
    capacity = nextCapacity;
    return true;
  }

  /** Sets the page, unclamped, and tells the parent when it changed. */
  function setPage(next) {
    const wanted = Math.max(0, Math.trunc(Number(next) || 0));
    if (wanted === current) return false;
    current = wanted;
    onPage?.(current);
    return true;
  }

  /** The pager: created only when there is more than one page, and always OUTSIDE the grid. */
  /** What the pager last said, so an unchanged pager is not rebuilt under a focused button. */
  let pagerMark = '';

  function paintPager(slice) {
    const mark = `${slice.page}|${slice.pages}|${slice.total}`;
    if (mark === pagerMark) return;
    pagerMark = mark;

    const control = pagination({
      page: slice.page,
      pages: slice.pages,
      total: slice.total,
      label,
      onPage: (next) => {
        setPage(next);
        paint();
      }
    });
    pagerHost.replaceChildren(...(control ? [control] : []));
  }

  function paintEmpty(slice) {
    nodes.clear();
    // The signature map describes the NODES that exist; with none, it holds nothing either.
    signatures.clear();
    grid.replaceChildren(...(typeof empty === 'function' ? [empty()] : []));
    paintPager(slice);
  }

  /**
   * Paints the current page.
   *
   * `change` is how a targeted update is asked for: `{ type: 'update', id }` replaces exactly that
   * card, `{ type: 'add', id }` appends a card that is the last one on the page. Anything else — a
   * different order, a page change, a dataset change — is reconciled in full, so the DOM always matches
   * the slice that was rendered.
   */
  function paint({ change = null } = {}) {
    measure();

    const slice = pageOf(items, current, capacity);
    // A shrinking dataset or a smaller grid must not leave the gallery on a page that does not exist.
    if (slice.page !== current) {
      current = slice.page;
      onPage?.(current);
    }

    if (!slice.total) {
      paintEmpty(slice);
      return;
    }

    const visible = new Map();
    slice.items.forEach((item, index) => visible.set(keyOf(item, index), item));

    // Cards that are no longer on this page (a removal, a page change, a smaller grid) go first.
    for (const [id, node] of [...nodes]) {
      if (visible.has(id)) continue;
      node.remove();
      nodes.delete(id);
      signatures.delete(id);
    }

    // A PLACEHOLDER IS NOT A CARD.
    //
    // The grid may still hold the page's loading state, or the empty state the last paint left there. Both
    // must go BEFORE the cards are placed, or the collection would show "nothing here yet" underneath its
    // own cards (and the cards would be inserted around the placeholder instead of replacing it). Only the
    // nodes this gallery is tracking are cards.
    const tracked = new Set(nodes.values());
    for (const child of [...grid.children]) {
      if (!tracked.has(child)) child.remove();
    }

    const changed = change ? String(change.id ?? '') : '';
    const only = changed && visible.has(changed) ? visible.get(changed) : null;
    const lastKey = [...visible.keys()].at(-1);

    if (change?.type === 'update' && only && nodes.has(changed)) {
      const next = card(only);
      nodes.get(changed).replaceWith(next);
      nodes.set(changed, next);
    } else if (change?.type === 'add' && only && !nodes.has(changed) && nodes.size > 0 && lastKey === changed) {
      // Appended in order, so the existing nodes are not rebuilt: a creation disturbs nothing else.
      const next = card(only);
      grid.append(next);
      nodes.set(changed, next);
    } else {
      // RECONCILE IN PLACE, and keep every node whose card still says the same thing.
      //
      // A page that supplies `signature(item)` gets node reuse: a re-read that found the same data
      // leaves the DOM ALONE, so a focused button, an open control, a scroll position and a running
      // transition survive it. Without a signature every card is rebuilt, as before.
      const order = [...visible.keys()];
      let cursor = grid.firstElementChild;

      for (const key of order) {
        const item = visible.get(key);
        const mark = signatureOf(item);
        const existing = nodes.get(key);

        if (existing && mark !== null && signatures.get(key) === mark) {
          // Same key, same rendering: keep the node, and keep it in position.
          if (existing !== cursor) grid.insertBefore(existing, cursor);
          cursor = existing.nextElementSibling;
          continue;
        }

        const built = card(item);
        if (existing) existing.replaceWith(built);
        else grid.insertBefore(built, cursor);

        cursor = built.nextElementSibling;
        nodes.set(key, built);
        signatures.set(key, mark);
      }
    }

    paintPager(slice);
  }

  if (observe && typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => {
      /**
       * A GRID THAT IS MOMENTARILY DETACHED IS NOT A GRID THAT IS GONE.
       *
       * This used to disconnect on the first notification that found the grid outside the document — and a page that
       * then re-attached its panel was never measured again, so the gallery kept the capacity it had before a viewport
       * change (a pager that never appeared, a page of cards that never re-flowed). The observer now stays, because the
       * browser reports the size of a re-attached element again; `destroy()` is what ends it, and only the page that
       * owns the gallery calls that.
       */
      if (!grid.isConnected) return;
      if (!measure()) return;
      paint();
    });
    observer.observe(grid);
  }

  return {
    /** The grid itself — for a page that places the pager somewhere of its own. */
    grid,
    /** The pager host — always a SIBLING of the grid, never an item inside it. */
    pager: pagerHost,
    /** Grid + pager, for a page that just wants to drop the gallery into a panel. */
    element,

    /**
     * Renders a page of `items`.
     *
     * @param {{ items?: any[], change?: { type: 'update'|'add'|'remove', id: string }|null }} [options]
     */
    render({ items: nextItems = null, change = null } = {}) {
      if (nextItems) items = nextItems;
      paint({ change });
      return this;
    },

    /** Moves to a page and paints it. */
    goTo(next) {
      setPage(next);
      paint();
      return this;
    },

    /**
     * Turns to the page that holds `index` in the collection and returns that card — so a page can
     * point at one record without knowing the capacity arithmetic.
     */
    reveal(index) {
      const position = Math.trunc(Number(index));
      if (!Number.isFinite(position) || position < 0 || position >= items.length) return null;
      measure();
      setPage(Math.floor(position / Math.max(1, capacity)));
      paint();
      return nodes.get(keyOf(items[position], position)) ?? null;
    },

    /** Re-measures a gallery whose panel just became visible. True when the capacity changed. */
    resize() {
      if (!measure()) return false;
      paint();
      return true;
    },

    /** Stops observing and drops the card references. Called when the gallery's page is torn down. */
    destroy() {
      observer?.disconnect();
      observer = null;
      nodes.clear();
      return this;
    },

    /** The page currently rendered (0-based, always valid for the current collection). */
    get page() {
      return pageOf(items, current, capacity).page;
    },

    /** How many cards one page holds right now. */
    get capacity() {
      return capacity;
    },

    /** How many columns the grid is laid out in right now. */
    get columns() {
      return columns;
    },

    /** The collection the gallery is paging through. */
    get items() {
      return items;
    }
  };
}
