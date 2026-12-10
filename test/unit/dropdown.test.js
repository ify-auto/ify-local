/**
 * Unit test: the dropdown's pagination, without a browser.
 *
 * The dropdown renders ONE page and a footer; the arithmetic that decides how many pages exist, which page
 * a row is on, and whether Previous/Next may be pressed lives in `components/paging.js` so it can be tested
 * as plain functions. This suite also pins the two structural rules of the component: the page size is
 * decided in ONE place, and the option list does not scroll.
 *
 * The rendered behaviour (six rows, the pager, selection across pages, keyboard) is exercised in a real
 * Chromium by `test/integration/cpanel.test.js`.
 *
 * Run with: node test/unit/dropdown.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PAGE_SIZE,
  clampPage,
  pageCount,
  pageOfIndex,
  pageSizeOf,
  pageSlice,
  pageWindow
} from '../../public/js/components/paging.js';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const publicRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');

// --------------------------------------------------------------------------- [1] the default
section(1, 'the page size: six by default, decided in one place');

check(DEFAULT_PAGE_SIZE === 6, 'the default page size is six', String(DEFAULT_PAGE_SIZE));
check(pageSizeOf(undefined) === 6, 'an absent size means six');
check(pageSizeOf(null) === 6 && pageSizeOf('') === 6, 'so does an empty one');
check(pageSizeOf(4) === 4, 'a configured size is honoured');
check(pageSizeOf('3') === 3, 'a numeric string is understood');
for (const bad of [0, -2, 2.5, 'many', NaN]) {
  check(pageSizeOf(bad) === 6, `an unusable size (${String(bad)}) falls back to six`);
}

const dropdownSource = readFileSync(join(publicRoot, 'js', 'components', 'dropdown.js'), 'utf8');
const pagingSource = readFileSync(join(publicRoot, 'js', 'components', 'paging.js'), 'utf8');
check(/from '\.\/paging\.js'/.test(dropdownSource), 'the dropdown uses the shared pagination module');
check(
  (dropdownSource.match(/\bpageSize = DEFAULT_PAGE_SIZE\b/g) ?? []).length === 1,
  'the default is applied in exactly one parameter, not scattered'
);
check(/export const DEFAULT_PAGE_SIZE = 6;/.test(pagingSource), 'and the constant is defined once');

// --------------------------------------------------------------------------- [2] page counts
section(2, 'page counts, including the boundaries');

for (const [total, pages] of [
  [0, 0],
  [1, 1],
  [5, 1],
  [6, 1],
  [7, 2],
  [12, 2],
  [13, 3],
  [18, 3],
  [19, 4]
]) {
  check(pageCount(total, 6) === pages, `${total} options produce ${pages} page(s)`, String(pageCount(total, 6)));
}
check(pageCount(9, 4) === 3, 'a different page size changes the count (9 at 4 per page = 3 pages)');
check(pageCount(0, 4) === 0, 'an empty list has no pages at all');

// --------------------------------------------------------------------------- [3] clamping
section(3, 'the page is always valid');

check(clampPage(1, 7, 6) === 1, 'page 1 stays page 1');
check(clampPage(2, 7, 6) === 2, 'page 2 stays page 2');
check(clampPage(9, 7, 6) === 2, 'past the end clamps to the last page');
check(clampPage(0, 7, 6) === 1, 'below the start clamps to the first page');
check(clampPage(-4, 7, 6) === 1, 'so does a negative page');
check(clampPage(3, 0, 6) === 1, 'an empty list reports page 1');
check(clampPage(Number.NaN, 13, 6) === 1, 'a non-number is page 1');

// --------------------------------------------------------------------------- [4] which page a row is on
section(4, 'a row belongs to exactly one page');

check(pageOfIndex(0, 6) === 1, 'row 0 is on page 1');
check(pageOfIndex(5, 6) === 1, 'row 5 ends page 1');
check(pageOfIndex(6, 6) === 2, 'row 6 starts page 2');
check(pageOfIndex(11, 6) === 2, 'row 11 ends page 2');
check(pageOfIndex(12, 6) === 3, 'row 12 starts page 3');
check(pageOfIndex(3, 3) === 2, 'with three rows per page, row 3 starts page 2');
check(pageOfIndex(-1, 6) === 1, 'a negative index cannot leave the first page');

// --------------------------------------------------------------------------- [5] the window
section(5, 'the window: bounds and button states');

const first = pageWindow(1, 7, 6);
check(first.page === 1 && first.pages === 2, 'page 1 of 2');
check(first.from === 0 && first.to === 6 && first.count === 6, 'the first page holds rows 0..5');
check(first.hasPrev === false, 'Previous is unavailable on the first page');
check(first.hasNext === true, 'Next is available on the first page');

const last = pageWindow(2, 7, 6);
check(last.from === 6 && last.to === 7 && last.count === 1, 'the last page holds the remaining row');
check(last.hasPrev === true, 'Previous is available on the last page');
check(last.hasNext === false, 'Next is unavailable on the last page');

const single = pageWindow(1, 6, 6);
check(single.pages === 1 && single.count === 6, 'six options fit on one page');
check(single.hasPrev === false && single.hasNext === false, 'a single page has no navigation at all');

const empty = pageWindow(1, 0, 6);
check(empty.pages === 0 && empty.count === 0 && empty.from === 0 && empty.to === 0, 'an empty list has an empty window');
check(empty.hasPrev === false && empty.hasNext === false, 'and no navigation');

const overflow = pageWindow(99, 13, 6);
check(overflow.page === 3 && overflow.pages === 3, 'an out-of-range page is clamped by the window itself');
check(overflow.from === 12 && overflow.to === 13 && overflow.count === 1, 'and lands on the real last page');

// --------------------------------------------------------------------------- [6] the slice
section(6, 'the rows a page actually shows');

const items = Array.from({ length: 13 }, (_, index) => `option-${index}`);
check(JSON.stringify(pageSlice(items, 1, 6)) === JSON.stringify(items.slice(0, 6)), 'page 1 is the first six');
check(JSON.stringify(pageSlice(items, 2, 6)) === JSON.stringify(items.slice(6, 12)), 'page 2 is the next six');
check(JSON.stringify(pageSlice(items, 3, 6)) === JSON.stringify(items.slice(12)), 'page 3 is the last one');
check(pageSlice(items, 9, 6).length === 1, 'a page past the end yields the clamped page, never nothing');
check(JSON.stringify(pageSlice([], 1, 6)) === '[]', 'an empty list yields no rows');
check(JSON.stringify(pageSlice(items.slice(0, 7), 2, 6)) === JSON.stringify(['option-6']), 'seven options: page 2 is one row');

// --------------------------------------------------------------------------- [7] no scrollbar, no leak
section(7, 'the component: no scrolling list, no scrolling code');

const css = readFileSync(join(publicRoot, 'css', 'app.css'), 'utf8');
const listBlock = /\.dd-list \{([^}]*)\}/.exec(css)?.[1] ?? '';
check(listBlock.length > 0, 'the option list has its own rule');
check(/overflow:\s*hidden/.test(listBlock), 'and it clips instead of scrolling', listBlock.trim());
check(!/overflow(-y)?:\s*(auto|scroll)/.test(listBlock), 'no scroll container remains in the list');
check(/\.dd-pager \{/.test(css), 'the footer has its own rule');
check(/\.dd-pager-button:disabled/.test(css), 'and disabled navigation is styled');
check(!/scrollIntoView/.test(dropdownSource), 'the component never scrolls a row into view');
check(
  /window\.removeEventListener\('scroll', onScroll, true\)/.test(dropdownSource),
  'the scroll listener it adds is removed again (no handler leak)'
);
check(
  /if \(panel\.contains\(event\.target\) \|\| list\.contains\(event\.target\)\) return;/.test(dropdownSource),
  'a scroll INSIDE the panel does not dismiss it (the old bug)'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

