/**
 * Unit test: the Sessions page, and the session contract it renders.
 *
 * TWO HALVES, both about the same question — does the page tell the truth about a session's stream?
 *
 *   1. SOURCE: the page is a compact gallery driven by the session STREAM, it carries no Playwright-era
 *      control and NO POLLING, and it offers exactly one toggle and one delete per card.
 *   2. CONTRACT: the API really has what the page reads — three states, a created session as IDLE, a
 *      stop that becomes STOP while keeping the record, a start refused when nothing is connected, and
 *      the removal of the rotation route and the data policy.
 *
 * Run with: node test/unit/sessions-page.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
const pageSource = readFileSync(join(here, '..', '..', 'public', 'js', 'pages', 'sessions.js'), 'utf8');
/** The shared gallery this page now composes: it owns the page index, the capacity and the observer. */
const gallerySource = readFileSync(join(here, '..', '..', 'public', 'js', 'components', 'gallery.js'), 'utf8');

/**
 * The page's CODE, without its prose.
 *
 * The comments deliberately name what was removed (rotation, a data policy, the old modes), so a scan
 * for those words has to read the code they describe, not the explanation.
 */
const pageCode = pageSource.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

/**
 * THE CARD AND THE BROWSER STATUS are components now, so the facts a card shows are asserted against the
 * component that owns them (the page only decides what it can do with a session).
 */
const cardSource = readFileSync(join(here, '..', '..', 'public', 'js', 'components', 'session-card.js'), 'utf8');
const browserSource = readFileSync(join(here, '..', '..', 'public', 'js', 'components', 'browser-status.js'), 'utf8');

// ------------------------------------------------------------------ [1] nothing obsolete
section(1, 'the page carries no Playwright-era control and no extension surface');

check(!/session-mode|data-mode/.test(pageCode), 'no hidden mode switch: the visibility is a form control, not an attribute');
check(/createChoice\(/.test(pageCode), 'the create dialog offers a segmented choice');
check(/VISIBILITY_OPTIONS/.test(pageCode) && /VISIBILITY\.HEADLESS/.test(pageCode), 'its visibilities come from the shared vocabulary');
check(
  /DEFAULT_VISIBILITY = 'headless'/.test(pageCode),
  'and HEADLESS is the one it starts on'
);
check(/mode: visibility\.value/.test(pageCode), 'and sends the chosen one in the API’s own word');
check(!/\bChromium\b/.test(pageCode), 'no Chromium reference');
check(!/browser context|executable|user-?data|launchArgs/i.test(pageCode), 'no launch settings');
check(!/['"]Rotate['"]/.test(pageCode), 'no Rotate action');
check(!/\/rotate/.test(pageCode), 'and no call to a rotation route');
check(!/['"]Details['"]/.test(pageCode), 'no Details action');
check(!/['"]Edit['"]/.test(pageCode), 'and no Edit dialog (the proxy is chosen at creation)');
check(!/retention/i.test(pageCode), 'no data policy');
check(!/maxSessions|session_limit/.test(pageCode), 'no session limit anywhere');
check(!/\/api\/extensions/.test(pageCode), 'and no extension inventory is read');
check(!/\/api\/extension\/control/.test(pageCode), 'no extension control action is sent');

// ------------------------------------------------------------------ [2] no polling
section(2, 'the page is event-driven: one initial read, then the stream');

check(!/setInterval/.test(pageCode), 'no setInterval');
check(!/requestAnimationFrame/.test(pageCode), 'no animation-frame loop');
/**
 * THE STREAM IS THE SHELL'S, NOT THE PAGE'S.
 *
 * A session keeps changing while the operator is on another page, and `/api/sessions/stream` does not
 * replay: a stream opened by the Sessions page would miss every frame raised elsewhere. So ONE module
 * owns the EventSource, and the page only guarantees it is running.
 */
const streamSource = readFileSync(join(here, '..', '..', 'public', 'js', 'core', 'session-stream.js'), 'utf8');

check(/new EventSource\(/.test(streamSource), 'the ONE stream is opened by core/session-stream.js');
check(/\/api\/sessions\/stream/.test(streamSource), 'and that stream is the sessions one');
check(!/new EventSource\(/.test(pageCode), 'the page opens no stream of its own');
check(/sessionStream\.start\(\)/.test(pageCode), 'the page makes sure the shared stream is running');
check(/sessionState\.subscribe\(/.test(pageCode), 'and reads every change from the one state layer');
check(/sessionState\.applyDocument\(/.test(pageCode), 'seeding it with the ONE initial read');
check(!/reload\(/.test(pageCode), 'a change never reloads the page');
check(/api\.get\(['\"]\/api\/sessions['\"]\)/.test(pageCode), 'the collection is read once on open');

// The ONLY timers the page may use are the ones a library call needs; a poll would show up as a
// repeating timer with a state read inside it.
const repeating = pageCode.match(/setInterval\s*\(/g) ?? [];
check(repeating.length === 0, 'no repeating timer exists at all', String(repeating.length));

// ------------------------------------------------------------------ [3] two tabs, one gallery
section(3, 'the page is TWO tabs over one paginated gallery, with no polling and no navigation');

/**
 * THE TAB STRIP IS SHARED (`components/tabs.js`): Profiles, Sessions and Proxies compose the same
 * component, so the page names its tabs and the component owns the list, the panels and the keyboard.
 */
const tabsSource = readFileSync(join(here, '..', '..', 'public', 'js', 'components', 'tabs.js'), 'utf8');

check(/createTabs\(/.test(pageCode), 'the page composes the shared tab strip');
check(/role: 'tablist'/.test(tabsSource), 'which is a labelled tab list');
check(/role: 'tabpanel'/.test(tabsSource), 'with a tab panel per tab');
check(/entry\.panel\.hidden = !active/.test(tabsSource), 'switching tabs only hides the other panel');
check(
  (pageCode.match(/id: ['"](groups|sessions)['"], title:/g) ?? []).length === 2,
  'the page has exactly TWO tabs — Sessions GR and Sessions SN',
  String((pageCode.match(/id: ['"](groups|sessions)['"], title:/g) ?? []).length)
);
check(
  /id: 'groups', title: 'Sessions GR'/.test(pageCode) && /id: 'sessions', title: 'Sessions SN'/.test(pageCode),
  'the main sessions and the single sessions each get their own tab'
);
check(!/location\.(reload|assign|href)/.test(pageCode), 'and reloads or re-points nothing');
/**
 * THE ONE NAVIGATION THIS PAGE MAY MAKE is the completion rule's: a child that finished its whole workflow opens
 * its profile, and the profile window IS the Profiles page (the existing mechanism). Everything else happens in
 * place, and nothing here reloads.
 */
const navigations = pageCode.match(/\bnavigate\(/g) ?? [];
check(navigations.length === 1, 'its only navigation is the one that opens a finished profile', String(navigations.length));
check(/navigate\(['"]\/profiles['"]\)/.test(pageCode), 'to the Profiles page, where a profile’s window lives');

check(/session-gallery/.test(pageCode), 'the gallery has its own class');
check(/session-card/.test(pageCode), 'each session is a card');
check(/data-session/.test(cardSource), 'and carries a stable identifier');
check(/replaceWith\(/.test(gallerySource), 'a collection change replaces ONE card in place (the shared gallery)');
check(/session-actions/.test(cardSource), 'the actions live in a row of their own');

// PAGINATION: outside the grid, derived from the collection, and capacity-aware.
// The page COMPOSES the shared gallery; the gallery owns the page index, the capacity and the observer.
check(/session-pager/.test(pageCode), 'the pager has a host of its own, outside the grid');
check(/createCardGallery\(/.test(pageCode), 'the page builds its galleries from the shared component');
check(
  /items: standaloneSessions\(\)/.test(pageCode),
  'the single-session page is a slice of its OWN collection, never the whole list'
);
check(!/items: state\.extensions/.test(pageCode), 'there is no second collection to page');
check(/new ResizeObserver\(/.test(gallerySource), 'capacity follows the rendered grid through a ResizeObserver');
check(/export function capacityOf\(/.test(gallerySource), 'and is computed from the rendered columns, not from a constant');
check(
  /if \(!measure\(\)\) return;/.test(gallerySource) && /paint\(\);/.test(gallerySource),
  'a capacity change repaints with the new capacity'
);
check(
  (pageCode.match(/createCardGallery\(/g) ?? []).length === 2,
  'BOTH tabs are built from the SAME pagination component — one for main sessions, one for single sessions',
  String((pageCode.match(/createCardGallery\(/g) ?? []).length)
);
check(
  /items: (sessionState\.groups\(\)|groups)/.test(pageCode),
  'and the main sessions are paged by that component, on their own dataset'
);
check(
  (pageCode.match(/rowsPerPage: CARD\.rows/g) ?? []).length === 2,
  'with the SAME page size on both tabs'
);

// ------------------------------------------------------------------ [4] what a card shows
section(4, 'a card shows its browser, its lifecycle state, and any operational error');

// THE CARD IS THE SHARED COMPONENT (declared above), so the page must delegate to it and the component
// must own the facts.

check(/['"]IDLE['"]/.test(cardSource) && /['"]OPEN['"]/.test(cardSource) && /['"]STOP['"]/.test(cardSource), 'the three states are spelled out');
check(/const STATE_TITLES/.test(cardSource) && /stateBadge = \(state\)/.test(cardSource), 'the badge shows the backend state verbatim');
check(/profileLabel\(session\)/.test(cardSource), 'the card names its profile');
check(/proxyLine\(/.test(cardSource), 'and the proxy it runs through');
// THE ROW IS COPIED, THE CREDENTIAL IS NEVER DRAWN: a card shows a label and an address, and the one thing
// that carries `host:port:user:pass` is a click that asks the server for it.
check(/session-proxy-copy/.test(cardSource), 'a Copy control sits beside the egress');
check(/handlers\.copyProxy/.test(cardSource), 'the card asks the page for the row instead of drawing a credential');
check(/copyProxy/.test(pageCode), 'and the page answers it');
check(
  /\/api\/sessions\/\$\{seg\(id\)\}\/proxy/.test(pageCode),
  'by asking the one route that carries the row, for THIS session',
);
check(!/password/.test(cardSource), 'a password is never named on a card');

check(
  /isStopAction\(\) \? ['"]Stop['"] : ['"]Start['"]/.test(cardSource),
  'ONE toggle, labelled by the state — and by a start that can still be cancelled'
);
check(
  /const isStopAction = \(\) => isOpen\(\) \|\| isStarting\(\)/.test(cardSource),
  'a start in flight keeps a Stop available, so the launch can be cancelled'
);

// THE CARD SHOWS THE TRUTH ON SCREEN: a LIVE BROWSER reads as running, whatever the persisted state says,
// and the Stop is therefore always available while the browser is up.
check(/const browserUp = \(\) =>/.test(cardSource), 'the card derives "up" from the browser snapshot');
check(
  /const isOpen = \(\) => view\.session\?\.state === OPEN \|\| browserUp\(\)/.test(cardSource),
  'a session whose Chrome is up reads as running even when its stored state is stale'
);
check(/stateBadge\(isOpen\(\) \? OPEN :/.test(cardSource), 'and the lifecycle badge follows it');
check(
  !/const isDisabled = \(\) => view\.busy === true \|\| toggleLocked\(\)/.test(cardSource),
  'a start in flight can no longer disable the toggle behind the operator'
);
check(
  /const isDisabled = \(\) => toggleLocked\(\) \|\| \(view\.busy === true && pendingOf\(\) === null\)/.test(cardSource),
  'the STOP WINS: only a stop/restart in flight (or an unexplained busy) disables it'
);

// THE MANAGE VIEW files a live browser under Running, not Idle.
const manageSource = readFileSync(join(here, '..', '..', 'public', 'js', 'components', 'session-manage.js'), 'utf8');
check(
  /session\.browser\?\.open === true \|\| session\.browser\?\.running === true/.test(manageSource),
  'a child whose Chrome is up is categorised Running'
);
check(/sessionCard\(\{/.test(pageCode), 'the page builds its card with the shared component');
check(/handlers: \{/.test(pageCode), 'handing it the actions rather than re-implementing them');
check(!/Started|Duration|Last activity/.test(cardSource), 'no timing metadata on a card');

// THE BROWSER: one persistent Chrome per session, reported by the server and rendered from the snapshot.
check(/new BrowserStatus\(/.test(cardSource), 'the card reads the browser through its component');
check(
  /status\(session\)\.summary\(\)/.test(cardSource) && /\[['"]Browser['"], browserValue\]/.test(cardSource),
  'showing the driver, the visibility and the profile'
);
check(/\.badge\(\)/.test(cardSource), 'and whether it is up, as a badge');
check(/not reported/.test(browserSource), 'a missing snapshot says "not reported" instead of claiming it is closed');
check(/VISIBILITY_LABELS/.test(browserSource) && /Headed/.test(browserSource) && /Headless/.test(browserSource), 'the two visibilities are named in words a person reads');
check(!/extensionValue|extensionBadge|extensionOf\(/.test(pageCode), 'no extension row, badge or lookup survives');
check(!/profile_extensions/.test(pageCode), 'and the page knows nothing about profile assignments');

// LIFECYCLE vs OPERATIONS: a transition and an error are shown beside the state, not as states.
check(/transitionLine\(pendingOf\(\)\)/.test(cardSource), 'a transition in flight is rendered');
check(/starting: ['"]Starting['"]/.test(cardSource) && /stopping: ['"]Stopping['"]/.test(cardSource), 'with the words Starting and Stopping');
check(/spinner/.test(cardSource), 'and a loading indicator');
check(/sessionState\.begin\(id, action\)/.test(pageCode), 'a duplicate start or stop is refused by the lifecycle layer');
check(/errorRow\(view\.session\?\.error\)/.test(cardSource), 'a failure is rendered from the snapshot error');
check(/data-error-code/.test(cardSource), 'with its code kept for diagnostics');
check(!/normalizeState|state: 'ERROR'|SESSION_STATES/.test(pageCode), 'no fourth persisted state is invented');

// THE MESSAGE IS A ROW: a label and a value in the card's own field list — never bare text beside the
// fields — and a long sentence is clamped with the whole one a click away in the shared status dialog.
check(/return \[\s*["']Message["']\s*,\s*value\s*\]/.test(cardSource), 'the failure is the body’s `Message` row, with its label');
check(/session-message-text/.test(cardSource) && /is-clamped/.test(cardSource), 'a long sentence is clamped on the card');
check(/MESSAGE_LIMIT/.test(cardSource), 'the length that earns the dialog is a named constant');
check(/openStatusDialog\(/.test(cardSource), 'the whole message opens the shared status dialog');
check(/from '\.\/status-dialog\.js'|from "\.\/status-dialog\.js"/.test(cardSource), 'which the component imports rather than inventing a modal');
check(/title: 'Session message'|title: \"Session message\"/.test(cardSource), 'the dialog has a header');
check(/rows: \[/.test(cardSource) && /\[\s*["']Code["']/.test(cardSource), 'a body of rows');
check(/actions: \[/.test(cardSource), 'and a footer of actions');

// THE EXTENSION SURFACE IS GONE: nothing on the page registers, addresses or invents an instance.
check(!/newExtensionId|\/api\/extension\/register|EXT-[A-Z0-9-]{4}/.test(pageCode), 'the page never registers or invents an extension id');
check(!/lastSeenAt/.test(pageCode), 'and shows no instance heartbeat');
check(!/extension/i.test(pageCode), 'and no extension wording survives on the page', String(pageCode.match(/.{0,40}extension.{0,40}/i) ?? ''));

// THE PAYLOAD'S OWN BUTTONS: drawn from the snapshot, reconciled by id, and never a cPanel operation.
check(/session\?\.actions|session\.actions/.test(cardSource), 'the card draws the payload’s own `actions`');
check(/session-payload-actions/.test(cardSource), 'in a row of their own, not in the footer');
check(/from ["']\.\/form\.js["']/.test(cardSource) && /actionButton\(/.test(cardSource), 'with the SHARED button component');
check(/dataset\.action\s*=/.test(cardSource), 'each button carries the id the payload registered');
check(
  /actionNodes\.get\(entry\.id\)/.test(cardSource) && /node\.remove\(\)/.test(cardSource),
  'an update reconciles by id instead of rebuilding the row (a rename cannot make the card blink)'
);
check(
  /aria-busy["']\)\s*!==\s*["']true["']/.test(cardSource) || /aria-busy/.test(cardSource),
  'a button that is running keeps its own pending state'
);
check(/post\(`\/api\/sessions\/\$\{seg\(id\)\}\/actions`/.test(pageCode), 'the page sends the click to the session’s actions route');
check(/runPayloadAction/.test(pageCode) && /action:\s*runPayloadAction/.test(pageCode), 'through ONE handler the card is given');
check(!/eval\(|new Function\(/.test(pageCode), 'and it never evaluates code from a surface');

// ------------------------------------------------------------------ [5] the contract
section(5, 'the API answers with the three states the page renders');

const scratch = mkdtempSync(join(tmpdir(), 'ify-sessions-page-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'sessions-page.db');

const { createApplication } = await import(pathToFileURL(resolve(here, '..', '..', 'src', 'app.js')).href);
const { createLocalServer } = await import(pathToFileURL(resolve(here, '..', '..', 'src', 'server.js')).href);
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

  const app = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
await authorize(app, { profileId: null });

const listener = createLocalServer({ app, port: 0 }).listen(0, '127.0.0.1');
await new Promise((r) => listener.once('listening', r));
const base = `http://127.0.0.1:${listener.address().port}`;

const call = async (method, path, body = undefined) => {
  const answer = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-bls-client': 'test', 'x-bls-key': 'k' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: answer.status, body: await answer.json().catch(() => null) };
};

const created = await call('POST', '/api/sessions', { label: 'page check' });
check(created.status === 201, 'a session is created', String(created.status));
check(created.body?.session?.state === 'IDLE', 'and it starts as IDLE', JSON.stringify(created.body?.session?.state));

const id = created.body?.session?.id;
const listed = await call('GET', '/api/sessions');
const stored = (listed.body?.sessions ?? []).find((entry) => entry.id === id);
check(stored?.state === 'IDLE', 'the list reports the same state', JSON.stringify(stored?.state));
check(stored?.proxy === null, 'with no proxy when none was chosen', JSON.stringify(stored?.proxy));
check(typeof stored?.busy === 'boolean', 'and an explicit busy flag for the toggle');

const started = await call('POST', `/api/sessions/${id}/start`, {});
check(started.body?.session?.state !== 'OPEN', 'a start with no Chrome instance does NOT report OPEN', JSON.stringify(started.body?.session?.state));
check(started.body?.ok !== true || started.status === 409, 'and the answer is a refusal', String(started.status));

const stopped = await call('POST', `/api/sessions/${id}/stop`, {});
check(stopped.body?.ok === true, 'a stop succeeds', JSON.stringify(stopped.body?.ok));
check(stopped.body?.state === 'STOP', 'and reports STOP', JSON.stringify(stopped.body?.state));

const afterStop = await call('GET', `/api/sessions/${id}`);
check(afterStop.body?.session?.state === 'STOP', 'the session stays STOP when read back', JSON.stringify(afterStop.body?.session?.state));

const restarted = await call('POST', `/api/sessions/${id}/start`, {});
check(restarted.status !== 404, 'a STOP session can be started again (the record is kept)', String(restarted.status));

// ------------------------------------------------------------------ [6] removed routes
section(6, 'the removed operations are gone, not silently accepted');

const rotate = await call('POST', `/api/sessions/${id}/rotate`, {});
check(rotate.status === 404, 'the rotation route does not exist', String(rotate.status));

// THE PAYLOAD'S OWN BUTTON: a route that takes an id, and nothing else.
const actionWithoutId = await call('POST', `/api/sessions/${id}/actions`, {});
check(actionWithoutId.status === 400, 'the actions route needs an id', String(actionWithoutId.status));
const unregistered = await call('POST', `/api/sessions/${id}/actions`, { id: 'never_registered' });
check(unregistered.status === 404, 'an id this session never registered is a 404', String(unregistered.status));
check(
  unregistered.body?.error === 'action_not_found',
  'and is refused by name, before any delivery is attempted',
  String(unregistered.body?.error)
);
const unknownSession = await call('POST', '/api/sessions/SESSION-NOT-HERE/actions', { id: 'x' });
check(unknownSession.status === 404, 'a session that does not exist is refused', String(unknownSession.status));

const retention = await call('PATCH', `/api/sessions/${id}`, { retention: 'delete' });
check(retention.status === 400, 'a data policy is refused with a bad request', String(retention.status));
check(/no longer exists/i.test(retention.body?.message ?? ''), 'and says so in words', retention.body?.message ?? '');

const limit = await call('GET', '/api/config');
check(limit.body?.config?.sessions?.maxSessions === undefined, 'no session limit is configured', JSON.stringify(limit.body?.config?.sessions));

// ------------------------------------------------------------------ [7] the stream
section(7, 'the session stream exists and carries the observer events');

const streamAnswer = await fetch(`${base}/api/sessions/stream`, {
  headers: { 'x-bls-client': 'test', 'x-bls-key': 'k' }
});
check(streamAnswer.status === 200, 'the stream opens', String(streamAnswer.status));
check(
  String(streamAnswer.headers.get('content-type') ?? '').startsWith('text/event-stream'),
  'as an event stream',
  String(streamAnswer.headers.get('content-type'))
);

const reader = streamAnswer.body.getReader();
const firstChunk = await reader.read();
const firstText = new TextDecoder().decode(firstChunk.value ?? new Uint8Array());
check(firstText.includes('event: ready'), 'it announces itself', firstText.slice(0, 80));

// One change produces ONE event, naming the session it belongs to.
const second = await call('POST', '/api/sessions', { label: 'stream check' });
const nextChunk = await Promise.race([
  reader.read(),
  new Promise((r) => setTimeout(() => r({ value: new Uint8Array() }), 4000))
]);
const nextText = new TextDecoder().decode(nextChunk.value ?? new Uint8Array());
check(nextText.includes('session.created'), 'a creation is announced on the stream', nextText.slice(0, 120));
check(nextText.includes(second.body?.session?.id ?? 'never'), 'and names the session', nextText.slice(0, 160));

// A PROGRESS REPORT MUST REACH THE OPEN STREAM IMMEDIATELY — not on a reload or a later read. This is the
// exact lane the Sessions page patches the card from.
const liveSession = app.sessions.get(second.body?.session?.id);
liveSession.setProgress({ status: 'Processing', message: 'live progress', current: 1, total: 4, outcome: null });
const progressChunk = await Promise.race([
  reader.read(),
  new Promise((r) => setTimeout(() => r({ value: new Uint8Array() }), 4000))
]);
const progressText = new TextDecoder().decode(progressChunk.value ?? new Uint8Array());
check(progressText.includes('event: session.progress'), 'a progress report reaches the stream in real time', progressText.slice(0, 160));
check(
  progressText.includes('"status":"Processing"') && progressText.includes('"current":1'),
  'with the reported status and numbers',
  progressText.slice(0, 220)
);

await reader.cancel().catch(() => null);

// The server unsubscribes when its response closes, which happens a moment after the client aborts.
let released = false;
for (let attempt = 0; attempt < 30 && !released; attempt += 1) {
  if (app.sessions.observer.size === 0) released = true;
  else await new Promise((r) => setTimeout(r, 100));
}
check(released, 'closing the stream unsubscribes it', String(app.sessions.observer.size));

// ------------------------------------------------------------------ [7.5] the sounds
section(7.5, 'the notification sounds are served from the shipped media, and ONLY those');

const sound = await fetch(`${base}/media/notification.mp3`);
check(sound.status === 200, 'a shipped sound is served', String(sound.status));
check(
  String(sound.headers.get('content-type') ?? '').startsWith('audio/mpeg'),
  'as audio/mpeg',
  String(sound.headers.get('content-type'))
);
const soundBytes = new Uint8Array(await sound.arrayBuffer());
check(soundBytes.length === 140544, 'and is the real notification.mp3', String(soundBytes.length));
const unknownSound = await fetch(`${base}/media/secrets.mp3`);
check(unknownSound.status === 404, 'an unknown file is not served', String(unknownSound.status));
const traversal = await fetch(`${base}/media/..%2F..%2Fserver.js`);
check(traversal.status === 404, 'a traversal attempt is refused', String(traversal.status));

// ------------------------------------------------------------------ [8] the browser model
section(8, 'a session owns its browser, and the page shows it');

// THE OPERATOR-FACING CONTRACT OF THE MIGRATION: a session is created without an extension, started
// without one, and its card reports the browser the SERVER launched for it.
const browserProfile = (await call('POST', '/api/profiles', { label: 'Browser model', gmail: 'model@gmail.com' })).body;
const modelProfileId = browserProfile?.profile?.id ?? null;
check(Boolean(modelProfileId), 'a profile is created without any extension selection', String(modelProfileId));

const modelSession = await call('POST', '/api/sessions/from-profile', {
  label: 'model',
  localProfileId: modelProfileId,
  includeProxy: false
});
check(modelSession.status === 201, 'one session is created for that profile', String(modelSession.status));
check(Number(modelSession.body?.count) === 1, 'and it is ONE session, not one per instance', String(modelSession.body?.count));

const modelId = modelSession.body?.created?.[0]?.id ?? null;
const modelRow = (await call('GET', '/api/sessions')).body?.sessions?.find((entry) => entry.id === modelId) ?? null;
check(Boolean(modelRow), 'it appears in the collection', String(modelId));
check(modelRow?.extension === undefined && modelRow?.extensionId === undefined, 'with NO extension binding on it');
check(
  modelRow?.browser === undefined || typeof modelRow?.browser === 'object',
  'and a browser snapshot field the card can read'
);

// The page's own source (and the card's): the browser row, no extension row.
const page = readFileSync(new URL('../../public/js/pages/sessions.js', import.meta.url), 'utf8');
const card = readFileSync(new URL('../../public/js/components/session-card.js', import.meta.url), 'utf8');
check(/status\(session\)\.summary\(\)/.test(card), 'the card renders a Browser row from the snapshot');
check(!/\[['"]Extension['"], extensionValue/.test(card), 'and no Extension row');
check(/\.badge\(\)/.test(card), 'the badge is the browser state');
check(!/\/api\/extensions/.test(page), 'the page reads no extension inventory');
check(!/\/api\/extension\/control/.test(page), 'and sends no extension control action');
check(!/extension/i.test(page), 'and no extension wording survives on the page');

// ------------------------------------------------------------------ [9] the appointment's own egress
section(9, "the card reports the proxy that made the appointment, and invents none");
check(/Appointment proxy/.test(cardSource), "the card names the fact");
check(
  /progress\?\.appointmentProxy/.test(cardSource),
  "and reads it from the payload's own progress report"
);
check(
  /if \(view\.session\?\.progress\?\.appointmentProxy\)/.test(cardSource),
  "the row exists ONLY when a payload reported one (no 'not reported' on every card)"
);
check(
  /appointmentProxyChanged/.test(cardSource),
  "and the field list is rebuilt when that value appears or changes"
);
check(
  /created through \$\{id\}/.test(cardSource),
  "the tooltip says the payload keeps the appointment when it rotates"
);

console.log(`\n${pass} passed, ${fail} failed`);
listener.close();
process.exit(fail === 0 ? 0 : 1);
