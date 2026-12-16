/**
 * Unit test: THE SESSIONS PAGE'S EMPTY STATE — the rule, and the lifecycle points that apply it.
 *
 * THE BUG: the empty state lived inside the shared gallery, which the page fills with STANDALONE sessions
 * only. The PARENT containers (session groups) are painted in a region of their own, so a page whose only
 * cards were parents still said "No sessions yet" underneath them — and the first parent to arrive over the
 * stream did not change that until something else forced a full repaint.
 *
 * WHAT IS CHECKED HERE: the source contract. The DECISION is `pageHasContent()`, it counts BOTH kinds of
 * card, the gallery's `empty` asks it, and every change to the page's content passes through the one place
 * that re-asks it (`repaintGallery()`), after the parents have been painted. The rendered behaviour is
 * exercised in a real browser by `test/integration/sessions-empty-state.test.js`.
 *
 * Run with: node test/unit/sessions-empty-state.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const root = join(here, '..', '..');
const pages = readFileSync(join(root, 'public', 'js', 'pages', 'sessions.js'), 'utf8');
const gallery = readFileSync(join(root, 'public', 'js', 'components', 'gallery.js'), 'utf8');

/** The body of one function, by name — enough to ask what the page DOES, not merely what it mentions. */
function bodyOf(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  let depth = 0;
  const open = source.indexOf('{', start);
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  return source.slice(open);
}

// ------------------------------------------------------ [1] one rule, per tab
section(1, 'ONE rule decides each list: `groupId` says which tab a session belongs to');

const standalone = bodyOf(pages, 'standaloneSessions');
check(standalone.length > 0, 'the page states the classification as a function of its own');
check(
  /!session\.groupId/.test(standalone),
  'a SINGLE session is one the server says belongs to no main session',
  standalone.replace(/\s+/g, ' ').trim()
);
check(
  !bodyOf(pages, 'pageHasContent').length,
  'and there is no second, page-wide rule left to disagree with it'
);

// ------------------------------------------------- [2] each tab has its own empty state
section(2, 'each gallery explains ITS OWN empty list — never the other tab’s');

const empties = [...pages.matchAll(/empty: \(\) =>/g)];
check(empties.length === 2, 'both galleries are given an `empty` callback', String(empties.length));
check(/'No sessions yet'/.test(pages), 'the single sessions keep their own words');
check(/'No main sessions yet'/.test(pages), 'and the main sessions say what they are, in their own tab');
check(
  (pages.match(/actionButton\('New session'/g) ?? []).length >= 2,
  'with the way out of an empty list still being the New session action'
);
check(!/hidden:\s*'hidden'/.test(pages), 'and no hidden placeholder is needed: a tab holds one dataset');

// --------------------------------------------------- [3] the lifecycle points that repaint
section(3, 'every content change repaints the tab it belongs to');

const paintBody = bodyOf(pages, 'paint');
check(paintBody.length > 0, 'the page has its one `paint()`');
check(/paintGroups\(\)/.test(paintBody), 'which repaints the main sessions', paintBody.replace(/\s+/g, ' ').trim());
check(/repaintGallery\(\)/.test(paintBody), 'and the single sessions');

const repaintBody = bodyOf(pages, 'repaintGallery');
check(repaintBody.length > 0, '`repaintGallery()` is the one place that re-renders the single-session slice');
check(/sessionsGallery\.render\(/.test(repaintBody), 'through the shared gallery’s own render');
check(!/replaceChildren/.test(repaintBody), 'never by rebuilding the region');

const groupsBranch = /change === 'groups'[\s\S]{0,400}?return;/.exec(pages)?.[0] ?? '';
check(groupsBranch.length > 0, 'the main-session frame has its own branch');
check(/paintGroups\(\)/.test(groupsBranch), 'and touches ONLY its own gallery', groupsBranch.replace(/\s+/g, ' ').trim());
check(
  !/repaintGallery\(\)/.test(groupsBranch),
  'so a main-session frame never repaints (or re-pages) the single sessions'
);

check(
  /created\?\.groupId[\s\S]{0,300}?paintGroups\(\)/.test(pages),
  'a session created INTO a main session repaints that gallery'
);
check(
  /if \(change === 'reset' \|\| change === 'init' \|\| change === 'removed'\)/.test(pages),
  'a re-read and a removal go through the full paint'
);

// ---------------------------------------------------------------- [4] the shared gallery
section(4, 'the shared gallery keeps doing what it did — for BOTH lists');

check(/function paintEmpty\(slice\)/.test(gallery), 'the gallery still paints its empty state');
check(
  /const tracked = new Set\(nodes\.values\(\)\)/.test(gallery) && /if \(!tracked\.has\(child\)\) child\.remove\(\)/.test(gallery),
  'and still removes a placeholder before placing cards'
);
check(/if \(!slice\.total\) \{\s*paintEmpty\(slice\);\s*return;\s*\}/.test(gallery), 'on an empty slice, and only then');
check(!/sessionState/.test(gallery), 'the gallery still knows nothing about sessions');
check(/sessionsGallery\.render\(/.test(pages), 'the page still renders through it');
check(/rowsPerPage: CARD\.rows/.test(pages) && /label: 'sessions'/.test(pages), 'with its pagination untouched');
check(
  /sessionGroupCard\(/.test(pages) && /groupsPanel\.append\(groupsGallery\.element\)/.test(pages),
  'and the main sessions are paged by the SAME component, in their own panel'
);
check(
  /signature: \(group\) => group\.id/.test(pages),
  'whose cards are kept and updated in place, so a group’s numbers move without a rebuild'
);

// ------------------------------------------------------------- [5] nothing else was added
section(5, 'no polling, no observer, no second source of truth');

check(!/MutationObserver/.test(pages), 'no MutationObserver');
check(!/setInterval/.test(pages), 'no interval');
check(!/new WebSocket/.test(pages), 'no WebSocket');
check(/sessionState\.subscribe\(/.test(pages), 'the page still follows the ONE store');
check(
  /EventSource/.test(readFileSync(join(root, 'public', 'js', 'core', 'session-stream.js'), 'utf8')),
  'and SSE is still the transport'
);
check(!/searchInput|filterSessions|state\.filter/.test(pages), 'no filter UI was invented on this page');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

