/**
 * Unit test: the shared card shell and the responsive gallery — without a browser.
 *
 * The shell is judged on what it is FOR: three independent regions, no record knowledge, and one visual
 * identity. The gallery is judged on arithmetic that must never be a guess: the capacity of a page is
 * `rendered columns × 2`, every record is reachable exactly once, and the page index can never point at a
 * page that does not exist.
 *
 * WHAT IS REAL HERE: the two modules as the panel serves them, and their pure functions.
 * WHAT IS NOT: a DOM. The layout questions ("how many columns?") belong to the browser and are covered by
 * the three page integration suites; what is checked here is that the code ASKS the browser and does not
 * assume an answer.
 *
 * Run with: node test/unit/card-shell.test.js
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { columnsForWidth, capacityOf, ROWS_PER_PAGE } from '../../public/js/components/gallery.js';
import { pageOf } from '../../public/js/components/pagination.js';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const here = dirname(fileURLToPath(import.meta.url));
const publicRoot = join(here, '..', '..', 'public');
const read = (...parts) => readFileSync(join(publicRoot, ...parts), 'utf8');

/** Source without its prose: the comments deliberately explain what was NOT done. */
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

const shellSource = read('js', 'components', 'card-shell.js');
const shellCode = codeOf(shellSource);
const gallerySource = read('js', 'components', 'gallery.js');
const galleryCode = codeOf(gallerySource);

// ------------------------------------------------------------- [1] the five regions
section(1, 'the shell is HEADER → BADGES → BODY → PROGRESS → FOOTER, and each region stands alone');

check(/export function cardShell\(/.test(shellSource), 'one exported shell builder');
check(
  /const TAG = \{ head: 'header', badges: 'div', body: 'div', progress: 'div', foot: 'footer' \}/.test(shellSource),
  'each region has its own element'
);
check(
  ['card-shell-head', 'card-shell-badges', 'card-shell-body', 'card-shell-progress', 'card-shell-foot'].every(
    (name) => shellSource.includes(name)
  ),
  'and its own class, so a region can be styled and queried on its own'
);
check(
  /region\('head', header\),\s*region\('badges', badges\),\s*region\('body', body\),\s*region\('progress', progress\),\s*region\('foot', footer\)/.test(
    shellSource
  ),
  'and they are rendered in ONE order: header, badges, body, progress, footer'
);
check(/progress = null/.test(shellSource), 'progress is an optional region between the body and the footer');
check(/export function setCardProgress\(/.test(shellSource), 'an existing card can update its progress row');
check(/querySelector\(':scope > \.card-shell-progress'\)/.test(shellSource), 'the helper finds the shell’s own region');
check(/existing\.replaceChildren\(\.\.\.nodes\)/.test(shellSource), 'and updates it in place');
check(/existing\.remove\(\)/.test(shellSource), 'removing the row when there is no content');
check(/foot\.before\(progress\)/.test(shellSource), 'inserting it before the footer');
check(/badges = null/.test(shellSource), 'badges are a region of their own, never part of the header');
check(/export function cardHeading\(/.test(shellSource), 'the identity block is an optional builder');
check(/export const cardBadges/.test(shellSource), 'a badge GROUP can still be supplied by the page');
check(/export function cardFields\(/.test(shellSource), 'fields are supplied by the page, in the page order');
check(/export const cardLine/.test(shellSource), 'a body line is supplied by the page');
check(/export const cardEmpty/.test(shellSource), 'an absent value is worded by the page');

// REGIONS ARE INDEPENDENTLY OPTIONAL: the builder renders a region only when it has content.
check(/function region\(kind, value\)/.test(shellSource), 'regions are built in one place');
check(/if \(value === null \|\| value === undefined\) return null;/.test(shellSource), 'a missing region renders nothing');
check(/content\.length \? el\(tag, \{ class: base \}, content\) : null/.test(shellSource), 'an empty region renders nothing');
check(/if \(start\.length === 0 && end\.length === 0\) return null;/.test(shellSource), 'so a split region with no halves renders nothing');

// A region may be raw content, an array, or { start, end } — the shell never decides which.
check(/contentOf\(value\.start\)/.test(shellSource) && /contentOf\(value\.end\)/.test(shellSource), 'a region supports left and right content');
check(/'start' in value \|\| 'end' in value/.test(shellSource), 'detected by shape, without a fixed number of elements');
check(/Array\.isArray\(value\) \? value\.flat\(4\)/.test(shellSource), 'any number of nodes may be passed');

// NOTHING ABOUT A RECORD, A PAGE OR AN API IS ALLOWED IN THE SHELL.
const RECORD_WORDS = /\b(profile|profiles|session|sessions|proxy|proxies|extension|extensions|gmail)\b/i;
check(!RECORD_WORDS.test(shellCode), 'the shell names no record type', (shellCode.match(RECORD_WORDS) ?? []).join(','));
check(!/\/api\//.test(shellCode), 'it knows no endpoint');
check(!/\.(id|label|status|state|url)\b/.test(shellCode), 'and no field of any record');
check(!/'(Start|Stop|Delete|Edit|Remove|Test)'/.test(shellCode), 'and no fixed action label');

// ---------------------------------------------------------------- [1b] the body
section('1b', 'the body is label/value pairs: label ABOVE value, one divider per row');

check(
  /export function cardFields\(entries = \[\], \{ columns = 1 \} = \{\}\)/.test(shellSource),
  'one field builder, with an optional column count'
);
check(
  /el\('dt', \{ class: 'card-label'/.test(shellSource) && /el\('dd', \{ class: 'card-value' \}/.test(shellSource),
  'each field is a definition term and a definition'
);
check(
  /class: `card-field\$\{wide \? ' is-wide' : ''\}\$\{line === lastRow \? ' is-last-row' : ''\}`/.test(shellSource),
  'a field is ONE row wrapper (so the row, not the two cells, is what a divider separates)'
);
check(
  shellSource.indexOf("el('dt'") < shellSource.indexOf("el('dd'"),
  'the label is rendered BEFORE its value — never beside it'
);
check(/const lastRow = placed\.length > 0 \? placed\[placed\.length - 1\]\.row : -1;/.test(shellSource), 'the last row is worked out, not guessed');
check(/setProperty\('--card-field-columns'/.test(shellSource), 'the column count is a custom property the grid reads');
check(/absent\(content\) \? dash\(\) : content/.test(shellSource), 'an absent value uses the shared empty-value convention');
check(/import \{ el, dash \}/.test(shellSource), 'and that convention is the shared one, not a second dash');

// ------------------------------------------------------------------ [2] the capacity
section(2, 'a page holds the rendered columns × TWO ROWS — never a fixed six');

check(ROWS_PER_PAGE === 2, 'two rows per page is the shared default', String(ROWS_PER_PAGE));
check(columnsForWidth(1280, { min: 248, gap: 12 }) === 4, 'a 1280px grid of 248px cards holds 4 columns');
check(columnsForWidth(640, { min: 248, gap: 12 }) === 2, 'a 640px one holds 2');
check(columnsForWidth(232, { min: 248, gap: 12 }) === 1, 'and it never reports zero columns for a narrow grid');
check(columnsForWidth(0, { min: 248, gap: 12 }) === 0, 'a widthless grid reports nothing, so it can be told apart');
check(capacityOf(2) === 4, '2 columns × 2 rows = 4 cards');
check(capacityOf(3) === 6, '3 columns × 2 rows = 6 cards');
check(capacityOf(4) === 8, '4 columns × 2 rows = 8 cards');
check(capacityOf(5) === 10, '5 columns × 2 rows = 10 cards');
check(capacityOf(1) === 2, 'and one column still holds two rows');
check(capacityOf(0) === 2, 'an unmeasurable grid falls back to one column, not to zero cards');
check(capacityOf(3, 3) === 9, 'the row count is a parameter, so a page may change it without changing the module');

// --------------------------------------------------------------- [3] every record once
section(3, 'pagination reaches every record exactly once, and never leaves an invalid page');

const pool = Array.from({ length: 14 }, (_, index) => ({ id: `R-${String(index + 1).padStart(2, '0')}` }));
const walk = (items, size) => {
  const seen = [];
  let slice = pageOf(items, 0, size);
  for (let step = 0; step < 20; step += 1) {
    seen.push(...slice.items.map((item) => item.id));
    if (slice.page >= slice.pages - 1) break;
    slice = pageOf(items, slice.page + 1, size);
  }
  return seen;
};

for (const size of [4, 6, 8, 10]) {
  const seen = walk(pool, size);
  check(seen.length === pool.length, `${size} per page walks all ${pool.length} records`, `${seen.length}`);
  check(new Set(seen).size === pool.length, `${size} per page shows none of them twice`);
}

const clamped = pageOf(pool, 9, 6);
check(clamped.page === clamped.pages - 1, 'a page past the end is clamped to the last one', String(clamped.page));
check(pageOf(pool.slice(0, 5), 1, 6).page === 0, 'removing records clamps the page back into range');
check(pageOf([], 3, 6).total === 0 && pageOf([], 3, 6).items.length === 0, 'an empty collection renders no records');
check(pageOf([], 3, 6).pages === 1, 'and still owns a (single) valid page');

// ------------------------------------------------------- [4] the gallery's own contract
section(4, 'the gallery asks the browser for the layout and observes it — it never polls');

check(/export function createCardGallery\(/.test(gallerySource), 'one exported gallery factory');
check(/export function renderedColumns\(/.test(gallerySource), 'the rendered column count is measured');
check(/getComputedStyle\(node\)\.gridTemplateColumns/.test(gallerySource), 'from the grid the browser laid out');
check(/new ResizeObserver\(/.test(gallerySource), 'a ResizeObserver watches the grid');
check(/observer\.observe\(grid\)/.test(gallerySource), 'the grid itself is observed');
check(/observer\?\.disconnect\(\)/.test(gallerySource), 'and the observer is disconnected when the gallery is destroyed');
check(/if \(!grid\.isConnected\)/.test(gallerySource), 'a grid that left the document stops the observer');
check(!/setInterval|setTimeout|requestAnimationFrame/.test(galleryCode), 'no timer, no polling, no animation loop');
check(/pageOf\(items, current, capacity\)/.test(gallerySource), 'the page is a slice of the collection');
check(/capacityOf\(nextColumns, rowsPerPage\)/.test(gallerySource), 'the capacity is the rendered columns × the rows per page');
check(/if \(nextCapacity === capacity\)/.test(gallerySource), 'a change in HEIGHT does not repaint (only columns do)');
check(/onPage\?\.\(current\)/.test(gallerySource), 'the parent is told whenever the effective page changes');
check(/el\('div', \{ class: 'card-gallery-host' \}, grid, pagerHost\)/.test(gallerySource), 'the pager is a SIBLING of the grid');
check(/replaceWith\(next\)/.test(gallerySource), 'one changed record replaces its own card');
check(/grid\.append\(next\)/.test(gallerySource), 'a new record is appended, without rebuilding the others');
check(/String\(key\(item, index\)\)/.test(gallerySource), 'a card is identified by the page\'s stable key');
const GALLERY_RECORD_WORDS = /\b(profile|profiles|session|sessions|proxy|proxies|extension|extensions)\b/i;
check(!GALLERY_RECORD_WORDS.test(galleryCode), 'the gallery names no record type', (galleryCode.match(GALLERY_RECORD_WORDS) ?? []).join(','));
check(!/\/api\//.test(galleryCode), 'and knows no endpoint or data model');

// -------------------------------------------------------- [5] one visual identity
section(5, 'the shell and the gallery have tokens, and one stylesheet loaded last');

const tokens = read('css', 'tokens.css');
const cardStyles = read('css', 'cards.css');

for (const token of [
  '--card-shell-bg',
  '--card-shell-border-width',
  '--card-shell-border-color',
  '--card-shell-radius',
  '--card-shell-pad-block',
  '--card-shell-pad-inline',
  '--card-shell-gap',
  '--card-shell-head-gap',
  '--card-shell-badges-gap',
  '--card-shell-body-gap',
  '--card-shell-foot-gap',
  '--card-shell-title-size',
  '--card-shell-subtitle-size',
  '--card-shell-label-size',
  '--card-shell-value-size',
  '--card-shell-divider',
  '--card-shell-field-pad',
  '--card-shell-field-gap',
  '--card-shell-field-label-gap',
  '--card-shell-content-align',
  '--card-shell-action-align',
  '--card-shell-hover-border',
  '--card-shell-focus-ring',
  '--card-gallery-gap',
  '--card-gallery-min'
]) {
  check(tokens.includes(`${token}:`), `the token ${token} exists in tokens.css`);
}

check(/\.card-shell \{/.test(cardStyles), 'the card has one rule for its identity');
check(/\.card-shell > \.card-shell-head \{/.test(cardStyles), 'the header has its own spacing and alignment');
check(/\.card-shell > \.card-shell-badges \{/.test(cardStyles), 'the badges strip has its own rule, under the header');
check(/\.card-shell > \.card-shell-badges:empty \{/.test(cardStyles), 'an empty badges strip takes no space');
check(/\.card-shell > \.card-shell-body \{/.test(cardStyles), 'the body has its own spacing');
check(/\.card-shell > \.card-shell-progress \{/.test(cardStyles), 'and so does the optional progress region');
check(
  /\.card-shell > \.card-shell-progress \{[\s\S]*?align-self: stretch;[\s\S]*?width: 100%;/.test(cardStyles),
  'the progress row spans the card content width'
);
check(/\.session-progress-track \{/.test(cardStyles), 'the bar has a track of its own');
check(/\.session-progress-fill \{/.test(cardStyles), 'and a fill whose width the page sets');
check(/\.card-shell > \.card-shell-foot \{/.test(cardStyles), 'the footer has its own spacing');
check(/border-top: var\(--card-shell-border-width\) solid var\(--card-shell-divider\)/.test(cardStyles), 'the footer divider is a token');
check(
  /grid-template-columns: repeat\(var\(--card-field-columns, 1\), minmax\(0, 1fr\)\)/.test(cardStyles),
  'the fields are a grid whose column count the card decides'
);
// ONE SELECTOR LIST PER RULE: a card's body and a status dialog's body are the same rows, so each rule names
// both hosts (`… .card-field,\n.modal-body .card-field {`).
check(/\.card-shell \.card-field[^{]*\{/.test(cardStyles), 'one field = one row');
check(
  /\.card-shell \.card-field[^{]*\{[\s\S]*?border-bottom: var\(--card-shell-border-width\) solid var\(--card-shell-divider\);/.test(cardStyles),
  'the rows are separated by the shared divider token'
);
check(
  /\.card-shell \.card-field\.is-last-row[^{]*\{[\s\S]*?border-bottom: 0;/.test(cardStyles),
  'and the last row carries no trailing rule'
);
check(
  /\.card-shell \.card-field[^{]*\{[\s\S]*?flex-direction: column;/.test(cardStyles),
  'a field stacks its label over its value'
);
check(/\.card-shell \.card-field\.is-wide[^{]*\{/.test(cardStyles), 'a wide field spans every column');
check(!/\.card-shell \.card-label \{[^}]*white-space: nowrap/.test(cardStyles), 'a long label wraps instead of clipping');
check(/\.card-shell:focus-within \{/.test(cardStyles), 'focus is visible on the card');
check(/\.card-shell:hover \{/.test(cardStyles), 'hover is defined once, for every migrated card');
check(
  /grid-template-columns: repeat\(auto-fill, minmax\(var\(--card-gallery-min\), 1fr\)\)/.test(cardStyles),
  'the gallery is an auto-fill grid with a minimum card width'
);
check(/\.card-gallery > \.state \{/.test(cardStyles), 'an empty state spans the whole gallery');
check(/\.card-gallery-pager/.test(cardStyles), 'the pager has its own rule, outside the grid');
// THE SAME CARD ON BOTH TABS OF THE SESSIONS PAGE: one minimum width, one box, so a session card and an
// extension card are the same size.
const minOf = (name) => {
  const block = cardStyles.match(new RegExp(`\\.${name} \\{[\\s\\S]*?\\}`))?.[0] ?? '';
  return block.match(/--card-gallery-min:\s*([0-9]+)px/)?.[1] ?? null;
};
const sessionMin = minOf('session-gallery');
const proxyMin = minOf('proxy-gallery');
check(
  sessionMin !== null && sessionMin === proxyMin,
  'a session card and a proxy card share one minimum width',
  `${sessionMin} vs ${proxyMin}`
);
check(/^248$/.test(String(sessionMin)), 'and it is the width the galleries were designed around', String(sessionMin));

// THE DIALOG'S ROWS ARE THE CARD'S ROWS: a message read in the status dialog and one read on a card are
// built and styled by the same rules.
check(/\.modal-body \.card-fields/.test(cardStyles), 'the status dialog’s body uses the card row grid');
check(/\.modal-body \.card-field\.is-last-row/.test(cardStyles), 'with the same last-row rule');

check(!/\.record-card \{/.test(cardStyles), 'cards.css does not restyle the shared record card of the excluded pages');

const html = read('index.html');
const appAt = html.indexOf('/css/app.css');
const cardsAt = html.indexOf('/css/cards.css');
check(cardsAt > 0 && cardsAt > appAt, 'cards.css is linked AFTER app.css, so the shell owns its rhythm');

// ------------------------------------------------------------------- [6] the scope
section(6, 'only Profiles, Sessions and Proxies use the shared shell and gallery');

const pageDir = join(publicRoot, 'js', 'pages');
const pages = readdirSync(pageDir).filter((name) => name.endsWith('.js'));
const users = pages.filter((name) => {
  const source = readFileSync(join(pageDir, name), 'utf8');
  return source.includes('components/card-shell.js') || source.includes('components/gallery.js');
});

check(
  users.sort().join(',') === ['notifications.js', 'profiles.js', 'proxies.js', 'sessions.js'].join(','),
  'exactly the four included pages compose them',
  users.join(',')
);
check(
  !readFileSync(join(pageDir, 'dashboard.js'), 'utf8').includes('components/gallery.js'),
  'the Dashboard is untouched'
);
check(
  !readFileSync(join(pageDir, 'account.js'), 'utf8').includes('components/card-shell.js'),
  'the Account page is untouched'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
