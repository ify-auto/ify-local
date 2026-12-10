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

// ------------------------------------------------------------------ [1] the rule, in one place
section(1, 'ONE rule decides the empty state, and it counts BOTH kinds of card');

const content = bodyOf(pages, 'pageHasContent');
const standalone = bodyOf(pages, 'standaloneSessions');

check(content.length > 0, 'the page states the rule as a function of its own');
check(/standaloneSessions\(\)/.test(content), 'it counts the STANDALONE sessions', content.replace(/\s+/g, ' ').trim());
check(
  /sessionState\.groups\(\)/.test(content),
  'and the PARENT containers — the half that was missing',
  content.replace(/\s+/g, ' ').trim()
);
check(standalone.length > 0 && /!session\.groupId/.test(standalone), 'the gallery collection is the standalone ones');

// ------------------------------------------------- [2] the gallery asks the rule, every paint
section(2, 'the gallery’s empty slot asks the rule instead of assuming');

const emptyAt = pages.indexOf('empty: ()');
const emptySlot = emptyAt < 0 ? '' : pages.slice(emptyAt, emptyAt + 900);
check(emptySlot.length > 0, 'the gallery is given an `empty` callback');
check(/pageHasContent\(\)/.test(emptySlot), 'that callback asks `pageHasContent()`', emptySlot.slice(0, 120));
check(/hidden:\s*'hidden'/.test(emptySlot), 'and renders a HIDDEN placeholder when the page has content', emptySlot.slice(0, 160));
check(/'No sessions yet'/.test(emptySlot), 'the empty state itself keeps its own words');
check(/actionButton\('New session'/.test(emptySlot), 'and the way out of it is still the New session action');

// --------------------------------------------------- [3] the lifecycle points that re-ask it
section(3, 'every content change re-asks it — after the parents are painted');

const paintBody = bodyOf(pages, 'paint');
check(paintBody.length > 0, 'the page has its one `paint()`');
check(/paintGroups\(\)/.test(paintBody), 'which paints the parents first', paintBody.replace(/\s+/g, ' ').trim());
check(
  /repaintGallery\(\)/.test(paintBody) && paintBody.indexOf('paintGroups()') < paintBody.indexOf('repaintGallery()'),
  'and the gallery LAST, so the slot sees them',
  paintBody.replace(/\s+/g, ' ').trim()
);

const repaintBody = bodyOf(pages, 'repaintGallery');
check(repaintBody.length > 0, '`repaintGallery()` is the one place that re-renders the slot');
check(/sessionsGallery\.render\(/.test(repaintBody), 'through the shared gallery’s own render');
check(!/replaceChildren/.test(repaintBody), 'never by rebuilding the region');

const groupsBranch = /change === 'groups'[\s\S]{0,400}?return;/.exec(pages)?.[0] ?? '';
check(groupsBranch.length > 0, 'the parent-container frame has its own branch');
check(/repaintGallery\(\)/.test(groupsBranch), 'and re-asks the rule', groupsBranch.replace(/\s+/g, ' ').trim());

check(
  /created\?\.groupId[\s\S]{0,300}?repaintGallery\(\)/.test(pages),
  'a session created INTO a group re-asks it too'
);
check(
  /if \(change === 'reset' \|\| change === 'init' \|\| change === 'removed'\)/.test(pages),
  'a re-read and a removal go through the full paint'
);

// ---------------------------------------------------------------- [4] the shared gallery
section(4, 'the shared gallery keeps doing what it did');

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
  /sessionGroupCard\(/.test(pages) && /sessionsPanel\.append\(noticeHost, groupsHost/.test(pages),
  'and the parents keep their own region above the gallery'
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

