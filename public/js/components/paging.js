/**
 * The arithmetic behind a paginated list — no DOM, no state, no side effects.
 *
 * The dropdown renders ONE page of options and a pager under them, so a list never scrolls. Keeping the
 * arithmetic here is what makes the rules testable without a browser: how many pages a list has, which
 * page a highlighted option belongs to, and the exact bounds of a page (including the clamped page and
 * whether Previous/Next may be pressed).
 *
 * The page size has ONE default, and a caller may override it per dropdown — never per call site.
 */

/** Six rows fit under a trigger without turning the list into a scrolling panel. */
export const DEFAULT_PAGE_SIZE = 6;

/** A usable page size: a positive integer, or the default. */
export function pageSizeOf(value, fallback = DEFAULT_PAGE_SIZE) {
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? size : fallback;
}

/** How many pages a list of `total` options needs. An empty list has NO pages (0), not one empty page. */
export function pageCount(total, pageSize = DEFAULT_PAGE_SIZE) {
  const count = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
  if (count === 0) return 0;
  return Math.ceil(count / pageSizeOf(pageSize));
}

/** The nearest valid page: 1 for an empty list, otherwise clamped into `1..pages`. */
export function clampPage(page, total, pageSize = DEFAULT_PAGE_SIZE) {
  const pages = pageCount(total, pageSize);
  if (pages === 0) return 1;
  const wanted = Number.isFinite(page) ? Math.trunc(page) : 1;
  return Math.min(Math.max(1, wanted), pages);
}

/** The page (1-based) that holds the option at `index` (0-based). */
export function pageOfIndex(index, pageSize = DEFAULT_PAGE_SIZE) {
  const size = pageSizeOf(pageSize);
  const position = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
  return Math.floor(position / size) + 1;
}

/**
 * The exact window one page shows: the clamped page, the total, the half-open `[from, to)` range, the
 * number of rows on it, and whether Previous/Next are available.
 */
export function pageWindow(page, total, pageSize = DEFAULT_PAGE_SIZE) {
  const size = pageSizeOf(pageSize);
  const count = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
  const pages = pageCount(count, size);
  const current = clampPage(page, count, size);
  const from = pages === 0 ? 0 : (current - 1) * size;
  const to = Math.min(count, from + size);

  return {
    page: current,
    pages,
    size,
    total: count,
    from,
    to,
    count: Math.max(0, to - from),
    hasPrev: pages > 1 && current > 1,
    hasNext: pages > 1 && current < pages
  };
}

/** The options of one page, as a slice of the caller's array. */
export function pageSlice(items, page, pageSize = DEFAULT_PAGE_SIZE) {
  const list = Array.isArray(items) ? items : [];
  const window = pageWindow(page, list.length, pageSize);
  return list.slice(window.from, window.to);
}
