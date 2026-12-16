/**
 * INTEGRATION, IN A REAL BROWSER: the Sessions page's EMPTY STATE, and what may and may not show it.
 *
 * THE BUG THIS SUITE WAS WRITTEN FOR: the page paints two kinds of card in two regions — the gallery holds the
 * STANDALONE sessions, a region above it holds the PARENT containers (session groups) — but the empty state
 * was decided from the gallery's slice alone. A page whose only cards were parents therefore printed "No
 * sessions yet" underneath them, and a page that received its first parent through the stream kept saying it
 * until something else forced a full repaint.
 *
 * WHAT IS REAL: Chrome, the page module, its DOM, the real `sessionState` store and the real
 * `session-stream` transport (an EventSource is stubbed so the suite can push exactly the frames the server
 * would). WHAT IS STUBBED: the `/api/*` answers.
 *
 * Run with: node test/integration/sessions-empty-state.test.js
 */

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = resolve(here, '..', '..');
const PORT = 4641;
const DEBUG_PORT = 9371;

function findChrome() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

const chromePath = findChrome();
if (!chromePath) {
  console.log('  FAIL  Chrome was not found: set CHROME_EXECUTABLE_PATH to its executable');
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-sessions-empty-'));

/** The panel's own files, served exactly as the local server serves them. */
const panel = createHttpServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? '/').split('?')[0]);
  const file = path === '/' ? join(localRoot, 'public', 'index.html') : join(localRoot, 'public', path);
  if (!file.startsWith(join(localRoot, 'public')) || !existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
  res.end(readFileSync(file));
});
await new Promise((r) => panel.listen(PORT, '127.0.0.1', r));

const chrome = spawn(
  chromePath,
  [
    `--user-data-dir=${join(scratch, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);


/**
 * THE FIXTURES.
 *
 * `window.__page` is what a re-read (`GET /api/sessions`) answers and can be changed between scenarios; the
 * frames the suite emits are what the stream delivers. One profile and an empty proxy pool are enough: this
 * suite is about WHICH cards exist, never about what a card says.
 */
const FIXTURES = `
  window.__calls = [];
  window.__page = { sessions: [], groups: [] };
  const PROFILES = [{ id: 'PROFILE-AAA-111', label: 'Agency', gmail: 'agency@gmail.com' }];

  const json = (body, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    window.__calls.push({ url: url, method: method });
    if (url.indexOf('/api/sessions/stream') !== -1) return json({ ok: true });
    if (url.endsWith('/api/sessions') && method === 'GET') {
      return json({
        ok: true,
        sessions: window.__page.sessions,
        groups: window.__page.groups,
        counts: { total: window.__page.sessions.length }
      });
    }
    if (url.endsWith('/api/profiles')) return json({ ok: true, profiles: PROFILES });
    if (url.endsWith('/api/proxies')) return json({ ok: true, proxies: [], selected: null, owners: [], inUse: [] });
    return json({ ok: true });
  };

  // THE STREAM, made observable: the suite pushes one frame when it wants one.
  window.__streams = [];
  window.EventSource = class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      window.__streams.push(this);
    }
    addEventListener(type, listener) {
      (this.listeners[type] = this.listeners[type] || []).push(listener);
    }
    removeEventListener(type, listener) {
      this.listeners[type] = (this.listeners[type] || []).filter((entry) => entry !== listener);
    }
    close() {}
    emit(type, data) {
      for (const listener of this.listeners[type] || []) listener({ type: type, data: JSON.stringify(data) });
    }
  };

  /** One session snapshot, in the shape the route answers. */
  window.sessionOf = function (id, extra) {
    return Object.assign(
      {
        id: id,
        label: 'Run ' + id.slice(-4),
        state: 'IDLE',
        busy: false,
        transition: null,
        localProfileId: 'PROFILE-AAA-111',
        mode: 'headful',
        proxyId: null,
        appliedProxyId: null,
        proxy: null,
        browser: { open: false, running: false, headless: false, profile: 'session', driver: 'playwright', channel: 'chrome' },
        open: false,
        url: null,
        error: null,
        progress: null
      },
      extra || {}
    );
  };
`;

let socket = null;

try {
  let version = null;
  for (let attempt = 0; attempt < 60 && version === null; attempt += 1) {
    try {
      version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((r) => r.json());
    } catch {
      await sleep(300);
    }
  }
  if (!version) throw new Error('Chrome did not expose its DevTools endpoint');

  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(`http://127.0.0.1:${PORT}/index.html`)}`, {
    method: 'PUT'
  }).catch(() => null);
  await sleep(1500);

  const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json());
  const page = targets.find((t) => t.type === 'page' && String(t.url).startsWith(`http://127.0.0.1:${PORT}`));
  if (!page) throw new Error('the panel page did not open');

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    socket.addEventListener('open', res, { once: true });
    socket.addEventListener('error', rej, { once: true });
  });

  const jsErrors = [];
  socket.addEventListener('message', (event) => {
    const data = JSON.parse(event.data);
    if (data.method !== 'Runtime.exceptionThrown') return;
    const details = data.params.exceptionDetails;
    const frames = details?.stackTrace?.callFrames ?? [];
    if (frames.some((frame) => /sessions\.js|session-state\.js|session-stream\.js|gallery\.js/.test(String(frame.url)))) {
      jsErrors.push(details?.exception?.description ?? details?.text);
    }
  });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));

  let nextId = 700;
  const evaluate = (expression, awaitPromise = false) =>
    new Promise((res, rej) => {
      const id = (nextId += 1);
      socket.addEventListener('message', function onMessage(event) {
        const data = JSON.parse(event.data);
        if (data.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (data.error) rej(new Error(data.error.message));
        else if (data.result?.exceptionDetails) {
          rej(new Error(data.result.exceptionDetails.exception?.description ?? data.result.exceptionDetails.text));
        } else res(data.result?.result?.value);
      });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true } }));
      setTimeout(() => rej(new Error('evaluate timed out')), 20000);
    });

  // THE PAGE MUST HAVE LANDED before anything is imported (a cold start can still be on `about:blank`).
  let landed = false;
  for (let attempt = 0; attempt < 40 && !landed; attempt += 1) {
    try {
      landed = (await evaluate('location.origin')) === `http://127.0.0.1:${PORT}`;
    } catch {
      landed = false;
    }
    if (!landed) await sleep(250);
  }
  if (!landed) throw new Error('the panel page did not finish loading');

  // Install the fixtures once: the fetch stub, the observable EventSource and the snapshot helper.
  await evaluate(`(() => { ${FIXTURES} return true; })()`);
  // ONE stream for the whole suite, started through the REAL transport module.
  await evaluate(
    `(async () => { const stream = await import('/js/core/session-stream.js'); stream.start(); return Boolean(window.__streams.length); })()`,
    true
  );
  const streamReady = await evaluate(`window.__streams.length`);
  check(streamReady === 1, 'the suite drives the REAL stream transport', String(streamReady));

  /**
   * Resets the store, points the next read at `document`, and mounts the page on a fresh root.
   *
   * The store is a module singleton, so each scenario starts from an EMPTY collection and gets its content
   * from either the read or a frame — exactly the two ways a real page learns about sessions.
   */
  const mount = async (name, { sessions = [], groups = [] } = {}) => {
    await evaluate(
      `(async () => {
        window.__page = { sessions: ${JSON.stringify(sessions)}, groups: ${JSON.stringify(groups)} };
        document.getElementById('modal-root')?.replaceChildren();
        document.querySelectorAll('[id^="sessions-test-"]').forEach((node) => node.remove());
        const state = (await import('/js/core/session-state.js?' + Date.now())).sessionState;
        // MAX_SAFE_INTEGER is "the stream has nothing newer": every record is dropped, groups included.
        state.applyDocument({ sessions: [], groups: [] }, { since: Number.MAX_SAFE_INTEGER });
        const root = document.createElement('div');
        root.id = ${JSON.stringify(`sessions-test-${name}`)};
        document.body.append(root);
        const module = await import('/js/pages/sessions.js?' + Date.now());
        await module.default.render(root);
        return true;
      })()`,
      true
    );
    await sleep(500);
  };

  /** What the page currently says about itself. */
  const probe = (name) =>
    evaluate(`(() => {
      const root = document.getElementById(${JSON.stringify(`sessions-test-${name}`)});
      if (!root) return null;
      const emptyStates = [...root.querySelectorAll('.session-single-gallery .state')].filter((node) => node.className.indexOf('state-empty') !== -1);
      return {
        empty: emptyStates.length,
        emptyVisible: emptyStates.some((node) => node.hidden !== true && node.getClientRects().length > 0),
        says: root.querySelector('.session-single-gallery')?.textContent.indexOf('No sessions yet') !== -1,
        cards: root.querySelectorAll('.session-card').length,
        groups: root.querySelectorAll('.session-group').length,
        slots: root.querySelectorAll('.session-empty-slot').length,
        pager: Boolean(root.querySelector('.session-pager button')),
        search: root.querySelectorAll('input[type="search"], .session-filter').length
      };
    })()`);

  /** Pushes ONE frame through the real stream — the same path the server's SSE frames take. */
  const emit = (type, payload) =>
    evaluate(`(() => {
      const stream = window.__streams[window.__streams.length - 1];
      stream.emit(${JSON.stringify(type)}, ${JSON.stringify(payload)});
      return true;
    })()`);

  // ------------------------------------------------------------------ [1] an empty collection
  section(1, 'an empty page says so — the only case in which it may');

  await mount('empty');
  const emptyPage = await probe('empty');
  check(emptyPage.empty === 1 && emptyPage.emptyVisible === true, 'the empty state is shown', JSON.stringify(emptyPage));
  check(emptyPage.says === true, 'with its own words', JSON.stringify(emptyPage));
  check(emptyPage.cards === 0 && emptyPage.groups === 0, 'and nothing else is on the page', JSON.stringify(emptyPage));

  // ------------------------------------------------------------- [2] one standalone session
  section(2, 'ONE standalone session hides it');

  await mount('one', { sessions: [{ id: 'SESSION-AAAA0001', label: 'Alpha', state: 'IDLE', groupId: null }] });
  const oneCard = await probe('one');
  check(oneCard.cards === 1, 'the card is on the page', String(oneCard.cards));
  check(oneCard.empty === 0 && oneCard.says === false, 'and the empty state is GONE', JSON.stringify(oneCard));

  // ------------------------------------------------------------------- [3] one session GROUP
  section(3, 'ONE session group hides it — the bug this suite pins');

  const GROUP = { id: 'GROUP-AAAA-0001', label: 'Batch one', mode: 'headful', localProfileId: 'PROFILE-AAA-111', includeProxy: false };
  const child = { id: 'SESSION-BBBB0002', label: 'Child', state: 'IDLE', groupId: GROUP.id };

  await mount('group', {
    sessions: [child],
    groups: [{ ...GROUP, children: [{ id: child.id, label: child.label, state: child.state }] }]
  });
  const groupOnly = await probe('group');
  check(groupOnly.groups === 1, 'the parent card is on the page', String(groupOnly.groups));
  check(groupOnly.cards === 0, 'and no standalone card is', String(groupOnly.cards));
  /**
   * EACH TAB ANSWERS FOR ITSELF. A main session lives in the GR tab; the SN tab has no single session, so it says
   * so — and that is not the page claiming to be empty, it is one list being empty while the other holds a card.
   */
  check(
    groupOnly.empty === 1 && groupOnly.says === true,
    'the single-session tab says it has none, while the main-session tab holds the card',
    JSON.stringify(groupOnly)
  );

  // -------------------------------------------------------------------- [4] both kinds at once
  section(4, 'a card AND a group hide it');

  await mount('mixed', {
    sessions: [{ id: 'SESSION-CCCC0003', label: 'Solo', state: 'IDLE', groupId: null }, child],
    groups: [{ ...GROUP, children: [{ id: child.id, label: child.label, state: child.state }] }]
  });
  const mixed = await probe('mixed');
  check(mixed.cards === 1 && mixed.groups === 1, 'both are on the page', JSON.stringify(mixed));
  check(mixed.empty === 0 && mixed.says === false, 'and the empty state is gone', JSON.stringify(mixed));

  // --------------------------------------------------------- [5] the first session, by SSE
  section(5, 'the FIRST session to arrive over the stream hides it immediately');

  await mount('sse-first');
  check((await probe('sse-first')).empty === 1, 'the page starts empty');
  await emit('session.created', {
    type: 'session.created',
    sessionId: 'SESSION-DDDD0004',
    at: '2026-03-01T00:00:01.000Z',
    session: { id: 'SESSION-DDDD0004', label: 'New one', state: 'IDLE', groupId: null }
  });
  await sleep(400);
  const afterCreate = await probe('sse-first');
  check(afterCreate.cards === 1, 'the card arrived', String(afterCreate.cards));
  check(afterCreate.empty === 0 && afterCreate.says === false, 'and the empty state went with it', JSON.stringify(afterCreate));

  // ------------------------------------------------------ [6] the first GROUP, by SSE
  section(6, 'the FIRST group to arrive over the stream hides it too');

  await mount('sse-group');
  check((await probe('sse-group')).empty === 1, 'the page starts empty');
  await emit('session.group', {
    type: 'session.group',
    groupId: 'GROUP-EEEE-0002',
    at: '2026-03-01T00:00:02.000Z',
    group: { ...GROUP, id: 'GROUP-EEEE-0002', label: 'Batch two', children: [] }
  });
  await sleep(400);
  const afterGroup = await probe('sse-group');
  check(afterGroup.groups === 1, 'the parent card arrived', String(afterGroup.groups));
  // ...and the SN tab keeps saying it has no SINGLE session — the two lists answer separately.
  check(
    afterGroup.empty === 1 && afterGroup.says === true,
    'and the single-session tab still says it has none',
    JSON.stringify(afterGroup)
  );

  // ------------------------------------------------------------- [7] removing, one at a time
  section(7, 'a removal recalculates the answer — the LAST one brings the message back');

  await mount('remove', {
    sessions: [
      { id: 'SESSION-FFFF0005', label: 'One', state: 'IDLE', groupId: null },
      { id: 'SESSION-FFFF0006', label: 'Two', state: 'IDLE', groupId: null }
    ]
  });
  check((await probe('remove')).cards === 2, 'two cards are on the page');

  await emit('session.removed', { type: 'session.removed', sessionId: 'SESSION-FFFF0005', at: '2026-03-01T00:00:03.000Z' });
  await sleep(350);
  const afterFirstRemoval = await probe('remove');
  check(afterFirstRemoval.cards === 1, 'one card is left', String(afterFirstRemoval.cards));
  check(afterFirstRemoval.empty === 0 && afterFirstRemoval.says === false, 'and the empty state has NOT appeared', JSON.stringify(afterFirstRemoval));

  await emit('session.removed', { type: 'session.removed', sessionId: 'SESSION-FFFF0006', at: '2026-03-01T00:00:04.000Z' });
  await sleep(350);
  const afterLastRemoval = await probe('remove');
  check(afterLastRemoval.cards === 0, 'the last card is gone', String(afterLastRemoval.cards));
  check(afterLastRemoval.empty === 1 && afterLastRemoval.says === true, 'and the empty state is back', JSON.stringify(afterLastRemoval));

  // ------------------------------------------------------------ [8] removing the last group
  section(8, 'removing the last GROUP brings it back when no standalone session remains');

  const onlyGroup = { ...GROUP, children: [] };
  await mount('group-remove', { sessions: [], groups: [onlyGroup] });
  check((await probe('group-remove')).groups === 1, 'the parent is on the page');
  await emit('session.group', {
    type: 'session.group',
    groupId: onlyGroup.id,
    at: '2026-03-01T00:00:05.000Z',
    group: null
  });
  await sleep(400);
  const afterGroupRemoval = await probe('group-remove');
  check(afterGroupRemoval.groups === 0, 'the parent is gone', String(afterGroupRemoval.groups));
  check(
    afterGroupRemoval.empty === 1 && afterGroupRemoval.says === true,
    'and the page says it is empty again',
    JSON.stringify(afterGroupRemoval)
  );

  // ------------------------------------------- [9] a state change changes nothing about visibility
  section(9, 'a status update neither hides nor shows the message');

  await mount('status', { sessions: [{ id: 'SESSION-GGGG0007', label: 'Busy one', state: 'IDLE', groupId: null }] });
  check((await probe('status')).empty === 0, 'the page starts with a card');
  await emit('session.state', {
    type: 'session.state',
    sessionId: 'SESSION-GGGG0007',
    at: '2026-03-01T00:00:06.000Z',
    session: { id: 'SESSION-GGGG0007', label: 'Busy one', state: 'OPEN', open: true, groupId: null }
  });
  await sleep(350);
  const afterState = await probe('status');
  check(afterState.cards === 1, 'the card is still there', String(afterState.cards));
  check(afterState.empty === 0 && afterState.says === false, 'and the empty state did not appear', JSON.stringify(afterState));

  // --------------------------------------------------------- [10] there is no filter to respect
  section(10, 'this page has ONE empty state: it has no search or filter control');

  const noFilter = await probe('status');
  check(noFilter.search === 0, 'no filter control exists on the page', String(noFilter.search));
  check(
    noFilter.empty === 0,
    'so "no results" cannot be mistaken for "no sessions"',
    JSON.stringify(noFilter)
  );

  // ---------------------------------------------------------------------- [11] pagination
  section(11, 'pagination keeps working, and never shows the empty state');

  const many = Array.from({ length: 9 }, (_, index) => ({
    id: `SESSION-HHHH000${index}`,
    label: `Run ${index}`,
    state: 'IDLE',
    groupId: null
  }));
  await mount('paged', { sessions: many });
  const pageOne = await probe('paged');
  check(pageOne.cards > 0 && pageOne.cards < many.length, 'a page holds some of them, not all', String(pageOne.cards));
  check(pageOne.pager === true, 'and a pager is offered', String(pageOne.pager));
  check(pageOne.empty === 0 && pageOne.says === false, 'with no empty state anywhere', JSON.stringify(pageOne));

  const firstIds = await evaluate(`[...document.querySelectorAll('#sessions-test-paged .session-card')].map((card) => card.dataset.session)`);
  await evaluate(`(() => {
    const next = [...document.querySelectorAll('#sessions-test-paged .session-pager button')].find((node) => !node.disabled && node.textContent.trim().length > 0 && /next|›|»/i.test(node.textContent));
    (next || document.querySelectorAll('#sessions-test-paged .session-pager button')[1])?.click();
    return true;
  })()`);
  await sleep(400);
  const pageTwo = await evaluate(`[...document.querySelectorAll('#sessions-test-paged .session-card')].map((card) => card.dataset.session)`);
  check(
    pageTwo.length > 0 && JSON.stringify(pageTwo) !== JSON.stringify(firstIds),
    'the second page shows DIFFERENT cards',
    JSON.stringify({ firstIds, pageTwo })
  );
  check((await probe('paged')).empty === 0, 'and still no empty state');

  section(12, 'no exception was thrown by the page, the store or the stream');
  check(jsErrors.length === 0, 'the Sessions page ran clean', jsErrors.join(' | '));

  console.log(`\n${pass} passed, ${fail} failed`);
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite could not finish — ${error?.message ?? error}`);
} finally {
  try {
    socket?.close?.();
  } catch {
    // The socket is already gone.
  }
  chrome.kill();
  panel.close();
  process.exitCode = fail === 0 ? 0 : 1;
}

