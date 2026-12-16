/**
 * Unit test: THE SESSIONS PAGE AND THE PARENT CARD, as source contracts.
 *
 * No browser, no DOM: this suite reads the modules the cPanel serves and pins the things a reviewer would
 * otherwise have to trust — that the creation dialog asks for a COUNT and a proxy TOGGLE (and no longer for a
 * proxy), that a parent card exists and reconciles in place, that the page talks to the group routes, and that
 * the state layer understands a group snapshot.
 *
 * The behaviour those sources produce is exercised for real in
 * `test/integration/cpanel-sessions.test.js` and `test/integration/sessions-browser-ui.test.js` (real Chrome);
 * this suite is the fast guard that the wiring is still THERE.
 *
 * Run with: node test/unit/session-groups-page.test.js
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
const read = (path) => readFileSync(join(root, path), 'utf8');

/** A module's CODE, without its prose — the comments deliberately name what was removed. */
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const page = read('public/js/pages/sessions.js');
const pageCode = codeOf(page);
const group = read('public/js/components/session-group.js');
const state = read('public/js/core/session-state.js');
const server = read('src/server.js');
const manager = read('src/session/manager.js');

/** The `openCreate` function's own body — the create dialog is what changed, and only it. */
function createDialogSource(source) {
  const start = source.indexOf('async function openCreate()');
  if (start < 0) return '';
  const end = source.indexOf('return sessionsPanel.parentElement', start);
  return source.slice(start, end < 0 ? source.length : end);
}

const dialog = codeOf(createDialogSource(page));

// ------------------------------------------------------------------ [1] the create dialog
section(1, 'the create dialog asks for a count and a proxy toggle — and never for a proxy');

check(/async function openCreate/.test(pageCode), 'the page still has ONE creation entry point');
check(/type: "number"/.test(dialog), 'the dialog carries a numeric session-count input');
check(/min: "1"/.test(dialog) && /step: "1"/.test(dialog), 'a whole count of one or more');
check(!/max:/.test(dialog), 'and NO maximum attribute: the ceiling is gone from the input');
check(!/BATCH_MAX|SESSION_BATCH_MAX/.test(pageCode), 'and no application-level limit is named anywhere in the page');
check(/DEFAULT_COUNT/.test(dialog), 'the count starts from a named default');
check(/count: countValue\(\)/.test(dialog), 'the count is sent as a number');
check(/Number\.isSafeInteger\(wanted\)/.test(dialog), 'only a safe whole number is accepted');
check(/includeProxy: proxyChoice\.value === "yes"/.test(dialog), 'the proxy is a yes/no choice, not an id');
check(/createChoice\(\{/.test(dialog), 'which is the shared segmented choice');
check(!/createProxySelect\(/.test(dialog), 'the MANUAL proxy selector is gone from the dialog');
check(!/proxy\.value/.test(dialog), 'and no proxy id is read from it any more');
check(!/proxyId/.test(dialog), 'nothing in the dialog names an individual proxy');
check(
  /availableProxies\(\)/.test(dialog) && /renderAvailability\(\)/.test(dialog),
  'the dialog reports how many unique proxies are available'
);
check(/is-warning/.test(dialog), 'and warns when the request is larger than the pool');
check(/countInput\.addEventListener/.test(dialog), 'recomputing the hint when the count changes');

// ---- THE DEFAULTS: proxies included, browser headless -------------------------------------------
section(1.5, 'the dialog OPENS with proxies included and the browser headless');

check(/DEFAULT_INCLUDE_PROXY = true/.test(pageCode), 'the proxy default is ON');
check(/value: DEFAULT_INCLUDE_PROXY \? "yes" : "no"/.test(dialog), 'and the toggle starts on it');
check(/DEFAULT_VISIBILITY = 'headless'/.test(pageCode), 'the visibility default is HEADLESS');
check(/DEFAULT_VISIBILITY/.test(dialog), 'and the visibility choice starts on it');
check(
  /"Include proxy"/.test(dialog) && /"No proxy"/.test(dialog),
  'both proxy segments remain available, so it can be turned OFF',
  ''
);
check(/VISIBILITY_OPTIONS/.test(dialog), 'and both visibility segments remain available, so headed is still reachable');

// ------------------------------------------------------------------ [2] the parent card is wired
section(2, 'the parent card is COMPACT, and its children live in the Manage view');

check(/sessionGroupCard\(/.test(pageCode), 'the page builds parents with the shared component');
check(/groupsPanel/.test(pageCode) && /main sessions/.test(pageCode), 'in the GR tab of its own');
check(/paintGroups\(/.test(pageCode) && /updateGroupCard\(/.test(pageCode), 'repainting one parent, not the page');
check(/childrenOf\(/.test(pageCode), 'its children come from the state layer (live record first)');
check(
  /start: \(target\) => runGroupAction\(target, 'start'\)/.test(pageCode) &&
    /stop: \(target\) => runGroupAction\(target, 'stop'\)/.test(pageCode) &&
    /remove: \(target\) => deleteGroup\(target\)/.test(pageCode) &&
    /manage: \(target\) => openManage\(target\)/.test(pageCode) &&
    /open: \(target\) => openCompletedChild\(target\)/.test(pageCode),
  'with exactly Start, Stop, Delete, Manage and Open'
);
check(!/rotateAll/.test(pageCode), 'and NO parent-level rotation handler');
check(
  /items: standaloneSessions\(\)/.test(pageCode) && /filter\(\(session\) => !session\.groupId\)/.test(pageCode),
  'the gallery holds the STANDALONE sessions: a grouped one belongs to its parent’s Manage view'
);
check(!/setInterval/.test(pageCode), 'and still no polling anywhere');
check(/openSessionManage\(/.test(pageCode), 'Manage opens the full-screen component');
check(/store\.requestProfileView\(/.test(pageCode), 'a winner’s profile window is asked for through the shared store');

// ------------------------------------------------------------------ [3] the routes it uses
section(3, 'the page talks to the group routes, and only to them');

check(/\/api\/session-groups\/\$\{seg\(id\)\}/.test(pageCode), 'the group route is built from the id alone');
check(/GROUP_ACTIONS/.test(pageCode), 'the operations are named once');
check(!/rotate|rotation/i.test(pageCode), 'and NO rotation is asked for at group level');
check(/\/api\/sessions\/from-profile/.test(pageCode), 'creation still goes through the ONE creation route');
check(/absorbGroup\(/.test(pageCode), 'and the answer’s children are adopted through the state layer');
check(/api\.del\(`\/api\/session-groups/.test(pageCode), 'Delete uses the group DELETE route');
check(/answer\?\.ok !== true/.test(pageCode) && /settleGroupOperation\(/.test(pageCode), 'and a refusal is reported, not assumed');

// ------------------------------------------------------------------ [4] the state layer
section(4, 'the state layer holds parents apart from sessions, and knows the new frames');

check(/'session\.group'/.test(state), 'it understands the group event');
check(/function applyDocument/.test(state) && /document\?\.groups/.test(state), 'and reads groups from the initial read');
check(/groups\(\) \{/.test(state) && /group\(id\) \{/.test(state), 'exposing them by id');
check(/groups\.clear\(\)/.test(state), 'a sign-out clears them');
check(/'session\.group\.result'/.test(state), 'it understands a parent-wide operation’s result');
check(/'session\.group\.completed'/.test(state), 'and the completion frame');
check(/change: 'won'/.test(state), 'which is announced as a win');
check(/removeGroup\(id\) \{/.test(state), 'a deleted parent is dropped');

// ------------------------------------------------------------------ [5] the parent component
section(5, 'the parent component shows seven facts and four actions — and nothing else');

check(/export function groupCounts\(/.test(group), 'the counts are a pure function of the children');
check(/running === list\.length/.test(group), 'and the summary state comes from them');
check(
  /import \{ groupProgressRegion, teamStepsRegion \} from '\.\/progress\.js'/.test(group),
  'the card draws the SERVER aggregate through the shared progress renderer'
);
check(!/groupProgress\(|children\.reduce/.test(group), 'and never sums the children itself');
check(!/childrenNode|session-group-children/.test(group), 'and no child list inside it');
check(!/toggleChildren|setExpanded/.test(group), 'nothing to expand or collapse');
check(!/Rotate/i.test(group), 'and NO rotation control');
for (const label of ['Sessions', 'Running', 'Idle', 'Stopped', 'Failed', 'Profile', 'Proxy']) {
  check(new RegExp(`\\['${label}'`).test(group), `it renders the "${label}" field`);
}
for (const label of ['Delete', 'Manage', 'Open']) {
  check(new RegExp(`actionButton\\('${label}'`).test(group), `and the "${label}" action`);
}
check(/actionButton\(isStopAction\(\) \? 'Stop' : 'Start'/.test(group), 'and ONE Start/Stop toggle — the same single action a session card carries');
check(
  (group.match(/actionButton\(/g) ?? []).length === 4,
  'exactly four actions (one toggle + three), no more',
  String((group.match(/actionButton\(/g) ?? []).length)
);
check(/card\.update = update/.test(group), 'it is updatable in place');
check(!/setInterval|MutationObserver/.test(group), 'with no timer and no observer');
check(!/new EventSource/.test(group), 'and no stream of its own');

// ------------------------------------------------------------------ [5.2] ONE toggle + three actions
section(5.2, 'the parent card carries ONE Start/Stop toggle, then Delete, Manage and Open — no rotation');

check(
  (group.match(/actionButton\(/g) ?? []).length === 4,
  'exactly four actions (one toggle + three), no more',
  String((group.match(/actionButton\(/g) ?? []).length)
);
for (const label of ['Delete', 'Manage', 'Open']) {
  check(new RegExp(`actionButton\\('${label}'`).test(group), `and one of them is "${label}"`);
}
check(/actionButton\(isStopAction\(\) \? 'Stop' : 'Start'/.test(group), 'the first is ONE toggle, labelled by the group like a session card');
check(/const isStopAction = \(\) => canStop\(\) \|\| isStarting\(\)/.test(group), 'Stop while a child is up OR a start is still coming up');
check(
  /const toggleLocked = \(\) => view\.busy === true && view\.operation !== 'start'/.test(group),
  'and a START in flight keeps Stop available — that is the cancel'
);
check(/toggle\.disabled = toggleLocked\(\)/.test(group), 'so only a stop/delete in flight locks it');
check(/patch\.operation !== undefined/.test(group), 'the card is told which operation is in flight');
check(!/Rotate/i.test(group), 'and NONE of them rotates a proxy', '');
check(
  /open\.disabled = busy \|\| view\.canOpen !== true/.test(group),
  'Open is unavailable while the card is busy, or when no child completed',
  ''
);
check(
  /view\.canOpen = Boolean\(view\.group\?\.winner\) \|\| summary\.completed > 0/.test(group),
  'and that decision comes from the group’s winner or a completed child',
  ''
);
check(/end: \[remove, manage, open, toggle\]/.test(group), 'all four are in the shared footer, in one documented order', '');

// THE PAGE keeps the toggle honest: it passes the in-flight operation and lets a Stop supersede a Start.
check(
  /operation: state\.groupOps\.get\(group\.id\)\?\.operation \?\? null/.test(pageCode),
  'the page passes which operation is in flight'
);
check(/action === 'stop' && inFlight === 'start'/.test(pageCode), 'a Stop is ACCEPTED while a Start is in flight');
check(
  /if \(expected && entry && entry\.operation !== expected\) return/.test(pageCode),
  'and the superseded start cannot settle the stop'
);

// ------------------------------------------------------------------ [5.3] the SHARED shell
section(5.3, 'the parent card is built with the SHARED card shell — there is no second one');

check(
  /import \{ cardFields, cardShell, setCardProgress \} from '\.\/card-shell\.js'/.test(group),
  'it imports the shared shell, its fields and its progress seam'
);
check(/cardShell\(\{/.test(group), 'and composes the card with it');
check(/cardFields\(\s*\[/.test(group), 'with the shared label/value rows');
check(!/el\('article'|el\("article"|createElement\('article'\)/.test(group), 'and never builds a card element of its own', '');
check(
  /footer: \{ class: 'session-actions session-group-actions'/.test(group),
  'its actions sit in the shared footer region',
  ''
);
check(
  ['Sessions', 'Running', 'Idle', 'Stopped', 'Failed', 'Profile', 'Proxy', 'Appointment proxy'].every(
    (label) => new RegExp(`\\['${label}'`).test(group)
  ),
  'all eight facts are still there'
);
check(
  /appointmentProxy/.test(group) && /progress\?\.appointmentProxy/.test(group),
  'and the appointment’s proxy is read from the children the payload reported it on'
);
check(/function update\(patch = \{\}\)/.test(group) && /card\.update = update/.test(group), 'and it is still patched in place (no rebuild)');

// ------------------------------------------------------------------ [5.4] the session card design
section(5.4, 'a parent is drawn as a SESSION CARD — same badge strip, same fields, the GROUP progress');

check(
  /import \{ badge, el, setBusy \} from '\.\.\/core\/ui\.js'/.test(group),
  'it uses the shared badge component, like every other card'
);
check(/badges: \[stateNode\]/.test(group), 'the card carries the shared BADGE STRIP (one derived state)');
check(/stateNode\.className = `badge badge-\$\{spec\.tone\} session-state`/.test(group), 'with the session-state hook the cards share');
check(
  /progress: groupProgressRegion\(view\.group\?\.progress \?\? null\)/.test(codeOf(group)),
  'and the GROUP progress region, from the server`s aggregate'
);
check(
  /setCardProgress\(card, progressStack\(aggregate, team\)\)/.test(codeOf(group)),
  'patched in place when the aggregate moves, so the bar keeps its node'
);
const cardsCss = read('public/css/cards.css');
check(
  /A PARENT IS A SESSION CARD WITHOUT THE PROGRESS REGION/.test(cardsCss),
  'the stylesheet states the same rule'
);
check(
  !/\.session-group \.card-shell-head \{/.test(cardsCss) && !/\.session-group \.card-shell-body/.test(cardsCss),
  'so the card keeps the shell’s own padding (no compact override)',
  ''
);

// ------------------------------------------------------------------ [5.5] the Manage view
section(5.5, 'the Manage view is a full-screen overlay over the shared gallery');

const manage = read('public/js/components/session-manage.js');
check(/openModal\([\s\S]{0,200}full: true/.test(manage), 'it opens the shared modal FULL-SCREEN');
check(/createCardGallery\(/.test(manage), 'and paginates with the shared gallery (not a second pager)');
check(/createTabs\(/.test(manage), 'its categories are the shared tab strip');
check(/setBadge\(/.test(manage), 'with a live count per category');
for (const category of ['Running', 'Idle', 'Stopped', 'Failed', 'Completed']) {
  check(new RegExp(`title: '${category}'`).test(manage), `it has the "${category}" category`);
}
check(/session\.completed === true/.test(manage), 'a completed workflow is classified first');
check(/gallery\.destroy\(\)/.test(manage) && /tabs\.destroy\(\)/.test(manage), 'closing drops its observer and listeners');
check(/cardFor\(sessionId\)/.test(manage), 'and it can hand a child card to the page for an in-place patch');

// ------------------------------------------------------------------ [5.4] shared pagination
section(5.4, 'the Sessions page paginates with the SHARED gallery — one implementation, no local pager');

check(/import \{ createCardGallery \} from '\.\.\/components\/gallery\.js'/.test(pageCode), 'it imports the shared gallery');
check(
  (pageCode.match(/createCardGallery\(/g) ?? []).length === 2,
  'and creates one per tab — the SAME component for both',
  String((pageCode.match(/createCardGallery\(/g) ?? []).length)
);
check(!/from '\.\.\/components\/pagination\.js'/.test(pageCode), 'it does not re-implement the pager');
check(!/\bpagination\(\{/.test(codeOf(pageCode)), 'and never builds a pager control of its own', '');
check(!/\bpageOf\(/.test(codeOf(pageCode)), 'nor does it slice pages itself', '');
check(!/state\.page\b/.test(pageCode), 'and keeps no page index of its own (the gallery owns it)', '');
check(
  // The standalone collection is stated ONCE, by name (`standaloneSessions()`), and the gallery is fed from it.
  /items: standaloneSessions\(\)/.test(pageCode) && /filter\(\(session\) => !session\.groupId\)/.test(pageCode),
  'the paginated collection is exactly the STANDALONE sessions'
);
check(/paintGroups\(/.test(pageCode), 'while parent groups are painted separately (never split into the gallery)');
check(
  /sessionsGallery\.render\(\{\s*items:[^}]*change:/.test(pageCode) || /change: sessionId \? \{ type: 'add', id: sessionId \} : null/.test(pageCode),
  'and a creation is APPENDED, so the page index is not reset for it',
  ''
);
check(/if \(sessionId\) patchCard\(sessionId\);/.test(pageCode), 'a status change patches ONE card instead of re-rendering the page');
check(
  /function patchCard\(sessionId\)/.test(pageCode) && !/function patchCard\(sessionId\)[\s\S]{0,600}sessionsGallery\.render/.test(pageCode),
  'and that patch never repaints the gallery',
  ''
);

// ------------------------------------------------------------------ [6] the server's contract
section(6, 'the server owns the relationship, the proxies, the completion and the deletes');

check(/\/api\/session-groups/.test(server), 'the group routes exist');
check(/\/api\/session-groups\/:id\/start/.test(server), 'start');
check(/\/api\/session-groups\/:id\/stop/.test(server), 'stop');
check(/server\.delete\('\/api\/session-groups\/:id'/.test(server), 'and delete');
check(!/\/api\/session-groups\/:id\/rotation/.test(server), 'there is NO parent-level rotation route');
check(/\/api\/session-groups\/:id\/open/.test(server), 'and ONE Open route, naming the parent only');
check(/openWinner\(req\.params\.id\)/.test(server), 'which resolves the child on the server, not from the request');
check(/status\(202\)/.test(server), 'start/stop answer immediately (202), not when the browsers are up');
check(/count: body\.count === undefined/.test(server), 'the creation route accepts a count');
check(/createFromProfile/.test(manager), 'and the manager owns the batch');
check(!/export const SESSION_BATCH_MAX/.test(manager), 'the manager EXPORTS no batch ceiling', '');
check(/Number\.isSafeInteger\(requested\)/.test(manager), 'only a safe whole number is accepted as a count');
check(/DEFAULT_INCLUDE_PROXY = true/.test(manager), 'and its default is to include proxies');
check(/DEFAULT_MODE = 'headless'/.test(manager), 'with headless as the default visibility');
check(/reserveBatch\(/.test(manager), 'reserving proxies atomically, per batch');
check(/rolledBack: true/.test(manager), 'and rolling a failed batch back');
check(/insufficient_proxies/.test(manager), 'refusing a batch the pool cannot serve');
check(!/rotateGroupProxies/.test(manager), 'the parent-level rotation is GONE from the manager');
check(/Promise\.allSettled/.test(manager), 'the parent starts and stops its children CONCURRENTLY');
check(/claimGroupWinner/.test(manager), 'the completion is claimed atomically');
check(/deleteGroup\(groupId\)/.test(manager), 'and a delete stops before it removes');
check(/async openWinner\(groupId\)/.test(manager), 'the manager owns the Open operation');
check(/#completedChildOf\(group\)/.test(manager), 'resolving the completed child from the parent’s own children');
check(/winner_not_completed/.test(manager) && /no_completed_session/.test(manager), 'with an explicit refusal for "not completed" and "none"');
check(/session_not_loaded/.test(manager), 'and one for a child this process holds no browser for');

// ------------------------------------------------------------------ [7] stacked modals
section(7, 'the shared dialog STACKS: a second modal never closes the first');

const dialogSource = read('public/js/core/dialog.js');
check(!/replaceChildren\(\)/.test(dialogSource), 'opening a modal no longer clears the modal root');
check(/const layers = \[\]/.test(dialogSource), 'the dialogs are kept in a stack');
check(/layers\.push\(/.test(dialogSource) && /layers\.splice\(/.test(dialogSource), 'pushed on open and removed on close');
check(/modalLayerCount/.test(dialogSource), 'the stack size is readable');
check(
  /topLayer\(\)\?\.id !== id/.test(dialogSource),
  'Escape dismisses ONLY the topmost layer',
  ''
);
check(/is-covered/.test(dialogSource), 'a covered layer is marked');
check(
  /below\.modal\.removeAttribute\('aria-hidden'\)/.test(dialogSource),
  'and the layer beneath becomes interactive and announced again',
  ''
);
check(/if \(event\.target === backdrop && topLayer\(\)\?\.id === id\)/.test(dialogSource), 'the backdrop dismisses only its own top layer');
const css = readFileSync(new URL('../../public/css/app.css', import.meta.url), 'utf8');
check(/\.modal-backdrop\.is-covered\s*\{\s*pointer-events:\s*none/.test(css), 'and CSS makes a covered layer unreachable');
check(/\.modal-full\s*\{/.test(css) && /height:\s*100vh/.test(css), 'while the full-screen layer still fills the window');

// ------------------------------------------------------------------ [8] the recovery surface
section(8, 'the main session card shows the workflow in the SERVER’s words, and offers the one action a person owns');

const progressUi = read('public/js/components/progress.js');
check(/export function teamStepsRegion\(/.test(progressUi), 'the step row is one shared function');
check(
  /step\.presentation \?\? \{\}/.test(progressUi) && /presentation\.label/.test(progressUi),
  'every word it prints comes from the server’s own presentation'
);
check(
  /needs === 'user'/.test(progressUi),
  'and only a step the server says needs a PERSON gets the Resume action'
);
check(/actionButton\('Resume'/.test(progressUi), 'which is the shared action button, not a second implementation');
check(
  /teamStepsRegion\(team/.test(codeOf(group)) && /team\.steps/.test(codeOf(group)),
  'the main session card draws that row from `group.team` — the server’s team view'
);
check(
  /onResume: typeof view\.handlers\.resume === 'function'/.test(codeOf(group)),
  'and hands the operator’s Resume back to the page'
);
check(
  /resume: \(target, step\) => resumeGroupStep\(target, step\)/.test(pageCode),
  'the page wires it to the one route that resumes a step'
);
check(
  /\/api\/session-groups\/\$\{seg\(id\)\}\/steps\/\$\{seg\(name\)\}\/resume/.test(pageCode),
  'POST …/steps/:step/resume'
);
check(
  /presentation\?\.key/.test(codeOf(group)),
  'the card re-renders when a step’s presentation moves (Retrying → Running), not only when the counts do'
);
check(
  /progress\?\.appointmentProxy/.test(codeOf(group)),
  'the appointment proxy is read from the SERVER’s aggregate first'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
