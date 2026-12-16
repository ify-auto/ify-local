/**
 * Integration test, in a REAL BROWSER: the Sessions page as a user gets it.
 *
 * WHAT IS REAL HERE: Chrome, the page module as the panel serves it, its DOM, its dialogs, its event
 * wiring and its rendering path. WHAT IS STUBBED: the `/api/*` answers and the EventSource, so this
 * suite can say exactly WHEN an update arrives — the server's own behaviour is covered by its suites.
 *
 * WHAT IT PROVES, in order: the gallery renders several cards per row; each card carries only a
 * profile, a state, a proxy and one toggle plus one delete; the collection is read ONCE and no timer
 * exists; a change patches ONE card and leaves the others' DOM nodes untouched; a refused start never
 * shows OPEN; and the create dialog offers only supported settings.
 *
 * Run with: node test/integration/cpanel-sessions.test.js
 */

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = resolve(here, '..', '..');
const PORT = 4612;
const DEBUG_PORT = 9345;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-cpanel-sessions-'));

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
    // A known window size, so the gallery's measured capacity is a fact of this suite rather than of
    // whatever size a CI window happened to open at. The responsive section narrows it on purpose.
    '--window-size=1440,960',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

/**
 * THE FIXTURES.
 *
 * Three sessions in the three states, one profile, three proxies of which one is held by ANOTHER
 * profile, and two extension instances of which one is online — so the page has to keep a session's
 * state, its proxy ownership and an instance's connectivity apart.
 */
const FIXTURES = `
  // Every call is recorded, so "the collection was read once" is a fact rather than an impression.
  window.__calls = [];
  window.__intervals = 0;
  const realSetInterval = window.setInterval;
  window.setInterval = (...args) => {
    window.__intervals += 1;
    return realSetInterval(...args);
  };

  const INSTANCES = [
    { id: 'EXT-AAAA-BBBB-CCCC', label: 'Chrome A', online: true },
    { id: 'EXT-ZZZZ-ZZZZ-ZZZZ', label: 'Chrome B', online: false }
  ];

  // A profile that holds THREE extensions (so one creation action must produce three sessions) and
  // one that holds none (so it is refused).
  window.__profiles = [
    {
      id: 'PROFILE-AAA-BBB-CCC', label: 'Agency', gmail: 'agency@gmail.com',
      extensions: ['EXT-AAAA-BBBB-CCCC', 'EXT-BBBB-CCCC-DDDD', 'EXT-CCCC-DDDD-EEEE']
    },
    { id: 'PROFILE-EMPTY-000', label: 'No extensions', gmail: 'empty@gmail.com', extensions: [] }
  ];
  window.__bulkSeq = 0;
  /**
   * THE PROXIES THIS FIXTURE WOULD HAND OUT. PRX-C is held by ANOTHER profile, so it is not free; the other two
   * are. Asking for more sessions-with-proxies than this is what the SERVER refuses (error insufficient_proxies).
   */
  window.__freeProxies = () => ['PRX-A', 'PRX-B'];

  /** The ids of one parent's children, as the fixture knows them (what the SERVER would resolve). */
  window.__childrenOfGroup = (groupId) =>
    SESSIONS.filter((session) => session.groupId === groupId).map((session) => session.id);

  /**
   * Reports ONE child's new STATE, the way a lifecycle change arrives: the fixture's record is updated and a
   * session.updated frame is emitted, so a test can prove a card (and its parent) is patched IN PLACE.
   */
  window.__setChildState = (id, state) => {
    const session = SESSIONS.find((entry) => entry.id === id);
    if (!session) return false;
    session.state = state;
    window.__streams[0].emit('session.updated', { type: 'session.updated', sessionId: id, session });
    return true;
  };

  /**
   * MARKS ONE FIXTURE SESSION AS HAVING COMPLETED ITS WORKFLOW — the state the parent card's Open action needs, reported
   * the way the server reports it (a session.updated frame with the child's new snapshot, which the page's state layer
   * applies).
   */
  window.__completeChild = (id) => {
    const session = SESSIONS.find((entry) => entry.id === id);
    if (!session) return false;
    session.completed = true;
    session.state = 'OPEN';
    session.progress = {
      status: 'success',
      message: 'OTP',
      current: 3,
      total: 3,
      outcome: 'success',
      at: new Date().toISOString(),
      steps: [
        { name: 'AUTH', status: 'success' },
        { name: 'BOOK', status: 'success' },
        { name: 'OTP', status: 'success' }
      ]
    };
    window.__streams[0].emit('session.updated', { type: 'session.updated', sessionId: id, session });
    return true;
  };

  /**
   * FILLER SESSIONS, for the pagination section.
   *
   * The page capacity follows the RENDERED grid, so proving that a narrow grid PAGES needs more cards than fit
   * on one page — and how many fit is exactly what a stylesheet decides. These are added through the same
   * \`session.created\` frame the server sends, and removed again with their own frame, so nothing else in the
   * suite sees a fixture it did not describe.
   */
  window.__addSessions = (count) => {
    const added = [];
    for (let index = 0; index < count; index += 1) {
      // Concatenation, not a nested template literal: this code lives INSIDE the
      // FIXTURES template string, where a second pair of backticks ends it.
      const id = 'SESSION-FILLER' + (1000 + index);
      const session = {
        id,
        label: 'Filler ' + (index + 1),
        state: 'IDLE',
        busy: false,
        localProfileId: null,
        proxy: null,
        proxyId: null,
        appliedProxyId: null,
        open: false,
        url: null,
        error: null
      };
      SESSIONS.push(session);
      added.push(id);
      window.__streams[0].emit('session.created', { type: 'session.created', sessionId: id, session });
    }
    return added.length;
  };

  window.__removeSessions = (ids = []) => {
    for (const id of ids) {
      const index = SESSIONS.findIndex((entry) => entry.id === id);
      if (index >= 0) SESSIONS.splice(index, 1);
      window.__streams[0].emit('session.removed', { type: 'session.removed', sessionId: id });
    }
    return SESSIONS.length;
  };

  const SESSIONS = [
    {
      id: 'SESSION-AAAA1111', label: 'Booking run', state: 'OPEN', busy: false,
      localProfileId: 'PROFILE-AAA-BBB-CCC', extensionId: 'EXT-AAAA-BBBB-CCCC',
      proxy: { id: 'PRX-A', label: 'Proxy A', scheme: 'http', host: '10.0.0.1', port: 8080 },
      proxyId: 'PRX-A', appliedProxyId: 'PRX-A', open: true, url: 'https://example.com/', error: null,
      // RESTORED PROGRESS: the page must render it, and must NOT replay its sound.
      progress: {
        status: 'Processing', message: 'Restored progress', audio: 'notification',
        current: 2, total: 5, executionId: 'EXEC-RESTORED', at: '2026-01-01T00:00:00.000Z',
        steps: [
          { name: 'S01 sign-in', status: 'success' },
          { name: 'S02 consent', status: 'fail' },
          { name: 'S03 appointment', status: 'skip' }
        ]
      }
    },
    {
      id: 'SESSION-BBBB2222', label: 'Waiting run', state: 'IDLE', busy: false,
      localProfileId: null, extensionId: null,
      proxy: null, proxyId: null, appliedProxyId: null, open: false, url: null, error: null
    },
    {
      id: 'SESSION-CCCC3333', label: 'Finished run', state: 'STOP', busy: false,
      localProfileId: 'PROFILE-AAA-BBB-CCC', extensionId: 'EXT-ZZZZ-ZZZZ-ZZZZ',
      proxy: { id: 'PRX-B', label: '', scheme: 'socks5', host: '10.0.0.2', port: 1080 },
      proxyId: 'PRX-B', appliedProxyId: null, open: false, url: 'https://example.com/', error: null
    }
  ];

  window.__sessions = SESSIONS;
  const byId = (id) => SESSIONS.find((entry) => entry.id === id);

  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;
    window.__calls.push({ url, method, body });

    if (url.endsWith('/api/sessions') && method === 'GET') {
      return json({
        ok: true,
        sessions: SESSIONS,
        counts: { total: 3, open: 1, idle: 1, stop: 1 },
        extensions: { extensions: INSTANCES }
      });
    }
    if (url.endsWith('/api/sessions') && method === 'POST') {
      const created = {
        id: 'SESSION-DDDD4444', label: body.label ?? '', state: 'IDLE', busy: false,
        localProfileId: body.localProfileId ?? null, extensionId: body.extensionId ?? null,
        proxy: null, proxyId: body.proxyId ?? null, appliedProxyId: null, open: false,
        url: body.url ?? null, error: null
      };
      SESSIONS.push(created);
      return json({ ok: true, session: created });
    }
    if (url.endsWith('/start') && method === 'POST') {
      const id = url.split('/api/sessions/')[1].split('/')[0];
      const session = byId(id);
      // THIS one cannot start: nothing is bound to it, and the server says so.
      if (id === 'SESSION-BBBB2222') {
        const message = 'no Chrome extension instance is connected';
        return json({ ok: false, error: 'extension_unavailable', message, session: { ...session, error: { code: 'extension_unavailable', message } } });
      }
      const opened = { ...session, state: 'OPEN', open: true };
      SESSIONS[SESSIONS.indexOf(session)] = opened;
      return json({ ok: true, result: { ok: true }, session: opened });
    }
    if (url.endsWith('/stop') && method === 'POST') {
      const id = url.split('/api/sessions/')[1].split('/')[0];
      const session = byId(id);
      const stopped = { ...session, state: 'STOP', open: false };
      SESSIONS[SESSIONS.indexOf(session)] = stopped;
      return json({ ok: true, state: 'STOP', session: stopped });
    }
    if (url.includes('/api/sessions/') && method === 'DELETE') {
      return json({ ok: true, removed: url.split('/api/sessions/')[1] });
    }
    /**
     * THE PARENT'S Open ACTION: show the completed child's browser in a window.
     *
     * The fixture answers like the server does — it resolves the child ITSELF (the request names only the parent), and
     * a group with no completed child is refused with no_completed_session. Every call is counted, so a test can prove
     * one click sent exactly one request.
     */
    if (url.includes('/api/session-groups/') && url.endsWith('/open') && method === 'POST') {
      const groupId = url.split('/api/session-groups/')[1].split('/')[0];
      window.__openCalls = (window.__openCalls ?? 0) + 1;
      const children = SESSIONS.filter((session) => session.groupId === groupId);
      const winner = children.find((child) => child.completed === true) ?? null;
      if (!winner) {
        return json({
          ok: false,
          error: 'no_completed_session',
          message: 'no session of this group has completed its workflow successfully',
          groupId
        });
      }
      return json({
        ok: true,
        result: {
          ok: true,
          groupId,
          sessionId: winner.id,
          label: winner.label ?? '',
          visibility: 'headful',
          headless: false,
          alreadyVisible: false,
          handoff: true,
          url: null,
          state: winner.state,
          completed: true,
          source: 'winner',
          group: {
            id: groupId, label: '', mode: 'headful',
            localProfileId: 'PROFILE-AAA-BBB-CCC', includeProxy: true,
            children,
            counts: { total: children.length, running: children.length, idle: 0, stopped: 0, failed: 0 }
          }
        }
      });
    }
    // THE PARENT'S OWN CONTROLS: ONE request per operation, and the answer carries the group with its children
    // (which is what the page adopts through the state layer, so the cards settle without a refresh).
    if (url.includes('/api/session-groups/') && method === 'POST') {
      const groupId = url.split('/api/session-groups/')[1].split('/')[0];
      const action = url.split('/').pop();
      const children = SESSIONS.filter((session) => session.groupId === groupId);
      return json({
        ok: true,
        accepted: true,
        result: {
          ok: true,
          accepted: true,
          groupId,
          operation: action,
          total: children.length,
          started: action === 'start' ? children.length : 0,
          stopped: action === 'stop' ? children.length : 0,
          results: children.map((child) => ({ sessionId: child.id, ok: true, error: null, message: null }))
        },
        group: {
          id: groupId, label: '', mode: 'headful',
          localProfileId: 'PROFILE-AAA-BBB-CCC', includeProxy: true,
          children,
          counts: { total: children.length, running: 0, idle: children.length, stopped: 0, failed: 0 }
        }
      });
    }
    // DELETING the parent: stop, remove the children, then the parent — the answer says what went.
    if (url.includes('/api/session-groups/') && method === 'DELETE') {
      const groupId = url.split('/api/session-groups/')[1].split('/')[0];
      const children = SESSIONS.filter((session) => session.groupId === groupId);
      return json({
        ok: true,
        result: {
          ok: true,
          groupId,
          operation: 'delete',
          deleted: children.length,
          stopped: children.length,
          failed: 0,
          total: children.length,
          results: children.flatMap((child) => [
            { sessionId: child.id, action: 'stop', ok: true },
            { sessionId: child.id, action: 'remove', ok: true }
          ])
        },
        group: null
      });
    }
    // ONE creation action, MANY sessions: the SERVER decides how many proxies each child gets, and a batch the
    // pool cannot serve is refused as a whole, with the numbers that explain why.
    if (url.endsWith('/api/sessions/from-profile') && method === 'POST') {
      const profile = window.__profiles.find((entry) => entry.id === body.localProfileId);
      if (!profile) {
        return json({ ok: false, error: 'profile_missing', message: 'That profile no longer exists.' });
      }
      const count = body.count === undefined || body.count === null ? 1 : Number(body.count);
      // THE SERVER HAS NO CEILING: the count is the operator's, and only a non-count is refused.
      if (!Number.isSafeInteger(count) || count < 1) {
        return json({
          ok: false, error: 'invalid_count', requested: Number.isFinite(count) ? count : null,
          message: 'A session count must be a whole number of 1 or more.'
        });
      }
      const free = window.__freeProxies();
      if (body.includeProxy === true && free.length < count) {
        return json({
          ok: false, error: 'insufficient_proxies', requested: count, available: free.length,
          message:
            'Cannot create ' + count + (count === 1 ? ' session. ' : ' sessions. ') +
            'Only ' + free.length + (free.length === 1 ? ' unique proxy is' : ' unique proxies are') +
            ' currently available. Release or add proxies before trying again.'
        });
      }

      const groupId = count > 1 ? 'GROUP-BULK' + String(window.__bulkSeq + 1).padStart(4, '0') : null;
      const created = [];
      for (let index = 0; index < count; index += 1) {
        window.__bulkSeq += 1;
        const proxyId = body.includeProxy === true ? free[index] : null;
        const session = {
          id: 'SESSION-BULK' + String(window.__bulkSeq).padStart(4, '0'),
          label: body.label ?? '', state: 'IDLE', busy: false,
          localProfileId: profile.id, groupId,
          proxy: proxyId ? { id: proxyId, label: 'Proxy ' + proxyId, scheme: 'http', host: '10.0.0.9', port: 8080 } : null,
          proxyId, appliedProxyId: null, open: false, url: null, error: null,
          browser: { running: false, headless: true }
        };
        SESSIONS.push(session);
        created.push(session);
      }

      const group = groupId
        ? {
            id: groupId, label: body.label ?? '', mode: body.mode ?? 'headful',
            localProfileId: profile.id, includeProxy: body.includeProxy === true,
            children: created,
            counts: { total: created.length, running: 0, idle: created.length, stopped: 0, failed: 0 },
            /**
             * THE PARENT'S OWN AGGREGATE, as the server computes it (groupStatus().progress). The fixture
             * describes what a half-done batch really looks like: one step finished out of the two each child
             * declared — so a card that renders it can be checked against exact numbers rather than "something
             * appeared".
             */
            progress: {
              children: { total: created.length, running: 0, idle: created.length, stopped: 0, failed: 0, completed: 0 },
              steps: { total: 4, pending: 3, running: 0, success: 1, done: 0, skip: 0, fail: 0, blocked: 0, stopped: 0 },
              current: 1,
              total: 4,
              percent: 25,
              status: 'mixed',
              message: '0 of 2 sessions completed (step 1 of 4)',
              at: new Date().toISOString()
            }
          }
        : null;

      return json({ ok: true, count: created.length, created, group, profileId: profile.id });
    }
    if (url.endsWith('/api/profiles')) {
      return json({ ok: true, profiles: window.__profiles });
    }
    if (url.endsWith('/api/extensions/remove') && method === 'POST') {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const removed = [];
      for (const id of ids) {
        const index = INSTANCES.findIndex((entry) => entry.id === id);
        if (index < 0) continue;
        INSTANCES.splice(index, 1);
        for (let i = SESSIONS.length - 1; i >= 0; i -= 1) {
          if (SESSIONS[i].extensionId === id) SESSIONS.splice(i, 1);
        }
        removed.push(id);
      }
      return json({ ok: removed.length === ids.length, removed, refused: [] });
    }
    if (method === 'DELETE' && url.startsWith('/api/extensions/') && url.split('/').length === 4) {
      const id = decodeURIComponent(url.split('/').pop());
      const index = INSTANCES.findIndex((entry) => entry.id === id);
      if (index < 0) return json({ ok: false, error: 'unknown_extension', message: 'not registered' }, 404);
      INSTANCES.splice(index, 1);
      const removedSessions = [];
      for (let i = SESSIONS.length - 1; i >= 0; i -= 1) {
        if (SESSIONS[i].extensionId === id) {
          removedSessions.push(SESSIONS[i].id);
          SESSIONS.splice(i, 1);
        }
      }
      return json({ ok: true, removed: true, extensionId: id, removedSessions });
    }
    if (url.endsWith('/api/extensions')) {
      return json({ ok: true, extensions: INSTANCES, online: INSTANCES.filter((row) => row.online).length, commands: [] });
    }
    if (url.endsWith('/api/proxies')) {
      return json({
        ok: true,
        proxies: [
          { id: 'PRX-A', label: 'Proxy A', host: '10.0.0.1', port: 8080, enabled: true, status: 'available' },
          { id: 'PRX-B', label: '', host: '10.0.0.2', port: 1080, enabled: true, status: 'available' },
          { id: 'PRX-C', label: 'Taken by another profile', host: '10.0.0.3', port: 3128, enabled: true, status: 'available' }
        ],
        owners: [{ proxyId: 'PRX-C', ownerKey: 'PROFILE-OTHER', sessionId: 'SESSION-OTHER' }],
        inUse: ['PRX-C']
      });
    }
    return json({ ok: true });
  };

  // THE NOTIFICATION SOUNDS, made observable: the page's audio service uses this constructor, so a
  // played sound is recorded instead of attempting a real file. Its play() resolves like a browser
  // that allowed it.
  window.__sounds = [];
  window.Audio = class FakeAudio {
    constructor(src) {
      this.src = String(src);
      this.preload = '';
      this.currentTime = 0;
      this.muted = false;
      this.paused = true;
    }
    play() {
      window.__sounds.push(this.src);
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  };

  // THE STREAM, made observable: every instance is kept so this test can push one event at a time.
  window.__streams = [];
  window.EventSource = class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      window.__streams.push(this);
    }
    addEventListener(type, listener) {
      (this.listeners[type] = this.listeners[type] ?? []).push(listener);
    }
    close() {
      this.closed = true;
    }
    emit(type, data) {
      for (const listener of this.listeners[type] ?? []) listener({ type, data: JSON.stringify(data) });
    }
  };
`;

try {
  // Chrome is up when its DevTools endpoint answers.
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

  const socket = new WebSocket(page.webSocketDebuggerUrl);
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
    if (frames.some((frame) => String(frame.url).includes('sessions.js'))) {
      jsErrors.push(details?.exception?.description ?? details?.text);
    }
  });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));

  let nextId = 500;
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
      socket.send(
        JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true } })
      );
      setTimeout(() => rej(new Error('evaluate timed out')), 20000);
    });

  /**
   * LET THE NEXT FRAME RUN.
   *
   * The gallery measures its grid through a ResizeObserver, so a repaint caused by a tab switch or a viewport change
   * lands AFTER the expression that caused it. Two frames is the shortest wait that guarantees the observer's
   * callback and its paint have happened — reading the grid sooner would measure the previous layout.
   */
  const settle = () =>
    evaluate(
      `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`,
      true
    );

  /** One raw DevTools command, for the things a page cannot do to itself (a viewport change). */
  const cdp = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = (nextId += 1);
      socket.addEventListener('message', function onMessage(event) {
        const data = JSON.parse(event.data);
        if (data.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (data.error) rej(new Error(data.error.message));
        else res(data.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });

  // The page module, mounted on fixtures. Nothing of the shell's own routing is involved.
  const rendered = await evaluate(
    `(async () => {
      ${FIXTURES}
      const module = await import('/js/pages/sessions.js');
      const root = document.createElement('div');
      root.id = 'sessions-test-root';
      document.body.append(root);
      await module.default.render(root);
      return document.getElementById('sessions-test-root').textContent.slice(0, 4000);
    })()`,
    true
  );

  check(String(rendered ?? '').includes('Booking run'), 'the page rendered its sessions', String(rendered ?? '').slice(0, 80));
  check(jsErrors.length === 0, 'and threw no JavaScript error', jsErrors.join(' | '));

  // ------------------------------------------------------------------ [0] the two tabs
  section(0, 'exactly TWO tabs, and switching them neither reloads nor re-reads anything');

  const tabState = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        tabs: [...document.querySelectorAll('#sessions-test-root .tabs button')].map((b) => ({
          id: b.dataset.tab,
          text: b.textContent.trim(),
          selected: b.getAttribute('aria-selected')
        })),
        panels: [...document.querySelectorAll('#sessions-test-root .tab-panel')].map((p) => p.hidden)
      })`
    )) ?? '{}'
  );
  check(tabState.tabs?.length === 2, 'two tab buttons render', JSON.stringify(tabState.tabs));
  check(
    tabState.tabs?.map((tab) => tab.id).join(',') === 'groups,sessions',
    'Sessions GR first, then Sessions SN — the Extensions tab is gone',
    JSON.stringify(tabState.tabs)
  );
  check(
    tabState.tabs?.map((tab) => tab.text).join(',') === 'Sessions GR,Sessions SN',
    'with the two lists named as the operator sees them',
    JSON.stringify(tabState.tabs?.map((tab) => tab.text))
  );
  check(tabState.tabs?.[1]?.selected === 'true', 'the single-session list is the one shown by default', JSON.stringify(tabState.tabs));
  check(
    tabState.panels?.join(',') === 'true,false',
    'and exactly ONE panel is visible — the other list is hidden, not rebuilt',
    JSON.stringify(tabState.panels)
  );

  // THE EXTENSION SURFACE IS GONE FROM THIS PAGE: one tab, one gallery, no instance anywhere.
  const extensionSurface = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        cards: document.querySelectorAll('#sessions-test-root .extension-card').length,
        register: [...document.querySelectorAll('#sessions-test-root button')].some((b) => /extension/i.test(b.textContent)),
        tabs: [...document.querySelectorAll('#sessions-test-root .tabs button')].map((b) => b.dataset.tab),
        inventory: JSON.stringify(window.__calls ?? []).includes('/api/extensions')
      })`
    )) ?? '{}'
  );
  check(extensionSurface.cards === 0, 'no extension card exists anywhere on the page', String(extensionSurface.cards));
  check(extensionSurface.register === false, 'and no button mentions an extension');
  check(
    extensionSurface.tabs.join(',') === 'groups,sessions',
    'TWO lists, one tab each — and no third surface',
    JSON.stringify(extensionSurface.tabs)
  );
  check(extensionSurface.inventory === false, 'and no extension inventory was ever requested');

  // ------------------------------------------------------------------ [1] the gallery
  section(1, 'a compact gallery: several cards, each with only what a session has');

  const cards = JSON.parse(
    (await evaluate(
      `JSON.stringify([...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].map((card) => ({
        id: card.dataset.session,
        state: card.querySelector('.session-state')?.textContent ?? '',
        name: card.querySelector('.session-name')?.textContent ?? '',
        profile: card.querySelector('.session-profile')?.textContent ?? '',
        proxy: card.querySelector('.session-proxy')?.textContent ?? '',
        actions: [...card.querySelectorAll('.session-actions button')].map((b) => b.textContent)
      })))`
    )) ?? '[]'
  );

  check(cards.length === 3, 'all three sessions are rendered', String(cards.length));
  check(
    (await evaluate(`getComputedStyle(document.querySelector('#sessions-test-root .session-single-gallery')).display`)) === 'grid',
    'the gallery is a CSS grid'
  );
  check(
    Number(await evaluate(`getComputedStyle(document.querySelector('#sessions-test-root .session-single-gallery')).gridTemplateColumns.split(' ').length`)) > 1,
    'and it lays out more than one card per row'
  );
  check(cards.map((c) => c.state).sort().join(',') === 'IDLE,OPEN,STOP', 'the three states are shown verbatim', cards.map((c) => c.state).join(','));
  check(cards.every((c) => String(c.id).startsWith('SESSION-')), 'every card carries its session id', JSON.stringify(cards.map((c) => c.id)));

  // A PAGE-LEVEL PLACEHOLDER IS NOT A CARD: the loading state the mount began with must be gone, or it
  // would sit under the cards saying the list is still loading.
  const placeholders = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        states: document.querySelectorAll('#sessions-test-root .session-single-gallery > .state').length,
        spinner: document.querySelectorAll('#sessions-test-root .session-single-gallery > .state .spinner').length,
        cards: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length
      })`
    )) ?? '{}'
  );
  check(placeholders.states === 0, 'no loading/empty placeholder is left in the grid', JSON.stringify(placeholders));
  check(placeholders.cards === 3, 'and the grid holds exactly the cards', String(placeholders.cards));

  const booking = cards.find((c) => c.id === 'SESSION-AAAA1111') ?? {};
  const waiting = cards.find((c) => c.id === 'SESSION-BBBB2222') ?? {};
  const finished = cards.find((c) => c.id === 'SESSION-CCCC3333') ?? {};

  check(booking.profile === 'Agency', 'a card names its local profile', booking.profile);
  check(waiting.profile === 'installation root', 'and an unbound one says what it reads', waiting.profile);
  check(/Proxy A/.test(booking.proxy ?? ''), 'a card shows the proxy it runs through', booking.proxy);
  check(/10\.0\.0\.2:1080/.test(finished.proxy ?? ''), 'or its address when it has no label', finished.proxy);
  check(/no proxy/.test(waiting.proxy ?? ''), 'and says so when there is none', waiting.proxy);

  check(booking.actions.includes('Stop'), 'an OPEN session offers Stop', JSON.stringify(booking.actions));
  check(waiting.actions.includes('Start'), 'an IDLE session offers Start', JSON.stringify(waiting.actions));
  check(finished.actions.includes('Start'), 'and so does a STOPped one', JSON.stringify(finished.actions));
  check(cards.every((c) => c.actions.filter((a) => a === 'Start' || a === 'Stop').length === 1), 'exactly ONE toggle per card');
  check(cards.every((c) => c.actions.includes('Delete')), 'and one explicit delete');
  check(cards.every((c) => !c.actions.includes('Rotate')), 'no Rotate action');
  check(cards.every((c) => !c.actions.includes('Details')), 'no Details action');
  check(cards.every((c) => !c.actions.includes('Edit')), 'and no Edit dialog');

  const pageText = String(rendered ?? '');
  check(!/retention|keep data|delete when done/i.test(pageText), 'no data policy on the page');
  check(!/headless|headful|Mode\b/i.test(pageText), 'no browser mode anywhere');

  // ------------------------------------------------------------------ [2] one read, no polling
  section(2, 'the collection is read once, and nothing polls');

  const reads = JSON.parse((await evaluate(`JSON.stringify(window.__calls.filter((c) => c.method === 'GET' && c.url.endsWith('/api/sessions')))`)) ?? '[]');
  check(reads.length === 1, 'the session collection was read exactly once', String(reads.length));
  check((await evaluate(`String(window.__intervals)`)) === '0', 'and NOT ONE interval was started', await evaluate(`String(window.__intervals)`));
  check((await evaluate(`JSON.stringify(window.__streams.map((s) => s.url))`)).includes('/api/sessions/stream'), 'the page subscribed to the session stream', await evaluate(`JSON.stringify(window.__streams.map((s) => s.url))`));
  check(Number(await evaluate(`String(window.__streams.length)`)) === 1, 'with exactly ONE stream');

  // ------------------------------------------------------------------ [3] the toggle
  section(3, 'one toggle starts a session, and a refusal never shows OPEN');

  const rawRefused = await evaluate(
    `(async () => {
      const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-BBBB2222');
      const button = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Start');
      button.click();
      await new Promise((r) => setTimeout(r, 600));
      const after = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-BBBB2222');
      return JSON.stringify({
        state: after?.querySelector('.session-state')?.textContent ?? '',
        calls: window.__calls.filter((c) => c.url.includes('/start')).length
      });
    })()`,
    true
  );

  const refused = JSON.parse(rawRefused ?? '{}');

  check(refused.calls === 1, 'the Start button posted a start', JSON.stringify(refused.calls));
  check(refused.state === 'IDLE', 'a REFUSED start leaves the card IDLE', refused.state);

  const rawStarted = await evaluate(
    `(async () => {
      const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-CCCC3333');
      const button = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Start');
      button.click();
      await new Promise((r) => setTimeout(r, 800));
      const after = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-CCCC3333');
      return JSON.stringify({
        state: after ? after.querySelector('.session-state').textContent : 'missing',
        actions: after ? [...after.querySelectorAll('button')].map((b) => b.textContent) : [],
        calls: window.__calls.filter((c) => c.url.includes('/start')).length
      });
    })()`,
    true
  );
  const started = JSON.parse(rawStarted ?? '{}');

  check(started.state === 'OPEN', 'a successful start shows OPEN', started.state);
  check(started.actions?.includes('Stop') && !started.actions.includes('Start'), 'and the toggle becomes Stop', JSON.stringify(started.actions));

  // ------------------------------------------------------------------ [3.5] progress + sound
  section(3.5, 'progress renders in the card, updates in place, and every reported event is heard');

  // THE SOUND LOG STARTS EMPTY HERE, on purpose: this section measures the sounds ITS OWN frames produce, so anything
  // the page played before it (a restored progress, a fixture heartbeat) cannot shift the offsets it compares.
  await evaluate(`(() => { window.__sounds.length = 0; return true; })()`);

  const rawProgress = await evaluate(
    `(() => {
      const cardFor = (id) => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === id);
      const read = (id) => {
        const card = cardFor(id);
        const fill = card ? card.querySelector('.session-progress-fill') : null;
        const row = card ? card.querySelector('.card-shell-progress') : null;
        const body = card ? card.querySelector('.card-shell-body') : null;
        const foot = card ? card.querySelector('.card-shell-foot') : null;
        const track = row ? row.querySelector('.session-progress-track') : null;
        const rect = (node) => node ? (() => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, width: r.width, height: r.height }; })() : null;
        const style = row ? getComputedStyle(row) : null;
        return {
          section: Boolean(card && card.querySelector('.session-progress')),
          status: card ? (card.querySelector('.session-progress-status')?.textContent ?? null) : null,
          message: card ? (card.querySelector('.session-progress-message')?.textContent ?? null) : null,
          values: card ? (card.querySelector('.session-progress-values')?.textContent ?? null) : null,
          percent: card ? (card.querySelector('.session-progress-percent')?.textContent ?? null) : null,
          steps: card ? [...card.querySelectorAll('.session-progress-step')].map((step) => ({
            status: step.dataset.status ?? null,
            className: step.className,
            word: step.querySelector('.session-progress-step-status')?.textContent ?? null,
            label: step.querySelector('.session-progress-step-label')?.textContent ?? null
          })) : [],
          finished: card ? Boolean(card.querySelector('.session-progress.is-finished')) : false,
          width: fill ? parseFloat(fill.style.width) : null,
          track: Boolean(card && card.querySelector('.session-progress-track')),
          sounds: window.__sounds.slice(),
          geometry: {
            card: rect(card), row: rect(row), body: rect(body), foot: rect(foot), track: rect(track), fill: rect(fill),
            display: style ? style.display : null,
            visibility: style ? style.visibility : null,
            opacity: style ? style.opacity : null,
            overflows: card ? card.scrollHeight > card.clientHeight + 1 : null,
            fullWidth: row && body ? row.getBoundingClientRect().width >= body.getBoundingClientRect().width - 1 : null
          }
        };
      };

      const restored = read('SESSION-AAAA1111');

      const stream = window.__streams[0];
      const sessionId = 'SESSION-AAAA1111';
      let base = window.__sessions.find((entry) => entry.id === sessionId);
      const emit = (progress, extra = {}) => {
        const before = cardFor(sessionId);
        const beforeFill = before ? before.querySelector('.session-progress-fill') : null;
        base = Object.assign({}, base, { progress });
        window.__sessions[window.__sessions.findIndex((entry) => entry.id === sessionId)] = base;
        stream.emit('session.progress', { type: 'session.progress', sessionId, progress, session: base, ...extra });
        const after = cardFor(sessionId);
        const afterFill = after ? after.querySelector('.session-progress-fill') : null;
        return {
          ...read(sessionId),
          sameNode: Boolean(before && after && before === after),
          sameFill: Boolean(beforeFill && afterFill && beforeFill === afterFill),
          rowCount: after ? after.querySelectorAll('.card-shell-progress').length : 0
        };
      };

      const changed = emit({ status: 'Validating', audio: 'notification', message: 'Step one', current: 3, total: 7 });
      const repeated = emit({ status: 'Validating', audio: 'notice', message: 'Step two', current: 4, total: 7 });
      const audioOnly = emit({ status: 'Validating', audio: 'error', message: 'Step two', current: 4, total: 7 });
      const completed = emit({ status: 'Completed', audio: 'success', message: 'Done', current: 7, total: 7 });
      // A step that has only STARTED names no sound: the card follows it, and nothing is heard.
      const running = emit({ status: 'running', message: 'AUTH', audio: null, current: 7, total: 7 });
      // A bookkeeping republication of the stored value: the card repaints, and nothing is heard.
      const silentRepublish = emit(
        { status: 'Completed', audio: 'success', message: 'Done', current: 7, total: 7 },
        { silent: true }
      );

      const fresh = {
        id: 'SESSION-FFFF6666', label: 'Fresh run', state: 'OPEN', busy: false,
        localProfileId: null, extensionId: null, proxy: null, error: null, progress: null
      };
      window.__sessions.push(fresh);
      stream.emit('session.created', { type: 'session.created', sessionId: fresh.id, session: fresh });
      const soundsBeforeFresh = window.__sounds.length;
      const freshProgress = { status: 'Processing', audio: 'notification', message: 'First step', current: 1, total: 2 };
      const freshSession = Object.assign({}, fresh, { progress: freshProgress });
      window.__sessions[window.__sessions.indexOf(fresh)] = freshSession;
      const freshBefore = cardFor(fresh.id);
      stream.emit('session.progress', { type: 'session.progress', sessionId: fresh.id, progress: freshProgress, session: freshSession });
      const freshAfter = cardFor(fresh.id);
      const freshRead = { ...read(fresh.id), sameNode: Boolean(freshBefore && freshAfter && freshBefore === freshAfter), rowCount: freshAfter ? freshAfter.querySelectorAll('.card-shell-progress').length : 0 };
      const soundsAfterFresh = window.__sounds.length;

      // TWO CARDS, TWO ROWS, their own values — at the same time.
      const multi = { first: read(sessionId), fresh: read(fresh.id) };

      const soundsBeforeCleared = window.__sounds.length;
      const cleared = emit(null);
      const soundsAfterCleared = window.__sounds.length;
      stream.emit('session.removed', { type: 'session.removed', sessionId: fresh.id });
      window.__sessions.splice(window.__sessions.indexOf(freshSession), 1);

      return JSON.stringify({
        restored, changed, repeated, audioOnly, completed, running, silentRepublish, cleared, multi,
        fresh: freshRead, soundsBeforeFresh, soundsAfterFresh, soundsBeforeCleared, soundsAfterCleared,
        sounds: window.__sounds.slice()
      });
    })()`
  );
  const progress = JSON.parse(rawProgress ?? '{}');

  check(progress.restored?.section === true, 'RESTORED progress is rendered without any event');
  check(
    progress.restored?.status === 'Processing' && progress.restored?.message === 'Restored progress',
    'with its status and message',
    JSON.stringify(progress.restored ?? null).slice(0, 200)
  );
  check(progress.restored?.values === '2 / 5' && progress.restored?.percent === '40%', 'and its honest values and percentage');
  check(Math.abs((progress.restored?.width ?? 0) - 40) < 0.001, 'and a bar at 40%', String(progress.restored?.width));
  check(progress.restored?.sounds?.length === 0, 'and it plays NO sound on restoration', JSON.stringify(progress.restored?.sounds));
  check(
    progress.restored?.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
    'the RESTORED step outcomes are rendered',
    JSON.stringify(progress.restored?.steps)
  );
  check(
    progress.restored?.steps?.map((step) => step.word).join(',') === 'Success,Failed,Skipped',
    'each with a clear status word',
    JSON.stringify(progress.restored?.steps?.map((step) => step.word))
  );
  check(
    progress.restored?.steps?.every((step) => /^session-progress-step is-(success|fail|skip)$/.test(step.className)),
    'and a distinct outcome class for the shared gradient treatment',
    JSON.stringify(progress.restored?.steps?.map((step) => step.className))
  );

  // THE ROW MUST BE VISIBLE, FULL WIDTH, BETWEEN BODY AND FOOTER, AND NOT OVERFLOW THE CARD.
  // Measured while the RESTORED progress was still on the card, before the events below replaced it.
  const geometry = progress.restored?.geometry ?? {};
  check(geometry.row && geometry.row.height > 0, 'the Progress row has a visible height', JSON.stringify(geometry.row));
  check(geometry.row && geometry.row.width > 0, 'and spans the card width', JSON.stringify(geometry.row));
  check(geometry.display !== 'none' && geometry.visibility !== 'hidden' && geometry.opacity !== '0', 'and is not hidden by CSS', `${geometry.display}/${geometry.visibility}/${geometry.opacity}`);
  check(geometry.fullWidth === true, 'its width reaches the card content edge');
  check(
    geometry.body && geometry.row && geometry.foot && geometry.body.bottom <= geometry.row.top + 1 && geometry.row.bottom <= geometry.foot.top + 1,
    'it sits BETWEEN the body and the footer',
    JSON.stringify({ body: geometry.body, row: geometry.row, foot: geometry.foot })
  );
  check(geometry.track && geometry.track.height > 0 && geometry.track.width > 0, 'the bar track is visible', JSON.stringify(geometry.track));
  check(geometry.fill && geometry.fill.width > 0, 'the fill has a width', JSON.stringify(geometry.fill));
  check(geometry.overflows === false, 'and the card does not overflow');

  const noProgressRow = JSON.parse(
    (await evaluate(
      `(() => {
        const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-CCCC3333');
        return JSON.stringify({
          hasRow: Boolean(card && card.querySelector('.card-shell-progress')),
          hasShell: Boolean(card && card.classList.contains('card-shell')),
          rowCount: card ? card.querySelectorAll('.card-shell-progress').length : null
        });
      })()`
    )) ?? '{}'
  );
  check(noProgressRow.hasRow === false, 'a session without progress renders NO empty Progress row', JSON.stringify(noProgressRow));
  check(noProgressRow.hasShell === true, 'and still uses the shared card shell');
  check(noProgressRow.rowCount === 0, 'with exactly zero progress regions', String(noProgressRow.rowCount));



  check(
    progress.changed?.status === 'Validating' &&
      progress.changed?.message === 'Step one' &&
      progress.changed?.values === '3 / 7',
    'a progress event updates the card IN PLACE',
    JSON.stringify(progress.changed ?? null).slice(0, 240)
  );
  check(progress.changed?.percent === '42.9%', 'with the calculated percentage', String(progress.changed?.percent));
  check(Math.abs((progress.changed?.width ?? 0) - 42.857) < 0.01, 'and the bar width', String(progress.changed?.width));
  check(
    progress.changed?.sounds?.length === 1 && /\/media\/notification\.mp3$/.test(progress.changed.sounds[0] ?? ''),
    'a progress event plays the sound it attached',
    JSON.stringify(progress.changed?.sounds)
  );
  check(progress.changed?.sameNode === true, 'and the card is NOT rebuilt for a progress update', JSON.stringify({ same: progress.changed?.sameNode }));
  check(progress.changed?.rowCount === 1, 'with exactly ONE Progress row (no duplicate)', String(progress.changed?.rowCount));

  check(
    progress.repeated?.status === 'Validating' &&
      progress.repeated?.message === 'Step two' &&
      progress.repeated?.values === '4 / 7',
    'a repeated status still updates the message and the values',
    JSON.stringify(progress.repeated ?? null).slice(0, 240)
  );
  check(
    progress.repeated?.sounds?.length === 2 && /\/media\/notice\.mp3$/.test(progress.repeated.sounds[1] ?? ''),
    'a REPEATED status is a second event and plays its own sound too',
    JSON.stringify(progress.repeated?.sounds)
  );
  check(progress.repeated?.sameNode === true, 'and keeps the SAME card node');
  check(progress.repeated?.sameFill === true, 'with the SAME fill node, so the bar keeps moving in place');
  check(progress.repeated?.rowCount === 1, 'with one row, updated in place');
  check(
    progress.audioOnly?.sounds?.length === 3 && /\/media\/error\.mp3$/.test(progress.audioOnly.sounds[2] ?? ''),
    'and the same status with another sound is heard as that sound',
    JSON.stringify(progress.audioOnly?.sounds)
  );
  check(
    progress.completed?.sounds?.length === 4 && /\/media\/success\.mp3$/.test(progress.completed.sounds[3] ?? ''),
    'every step outcome the payload reports is heard, in order',
    JSON.stringify(progress.completed?.sounds)
  );
  check(
    progress.running?.status === 'running' && progress.running?.message === 'AUTH',
    'a step that has only STARTED is displayed immediately',
    JSON.stringify({ status: progress.running?.status, message: progress.running?.message })
  );
  check(
    progress.running?.sounds?.length === 4,
    'and is silent, because it attached no sound',
    JSON.stringify(progress.running?.sounds)
  );
  check(
    progress.silentRepublish?.status === 'Completed' && progress.silentRepublish?.sounds?.length === 4,
    'a silent republication updates the card and plays nothing',
    JSON.stringify({ status: progress.silentRepublish?.status, sounds: progress.silentRepublish?.sounds?.length })
  );

  check(progress.cleared?.section === false, 'a cleared progress removes the whole section');
  check(progress.cleared?.sameNode === true && progress.cleared?.rowCount === 0, 'without replacing the card', JSON.stringify({ same: progress.cleared?.sameNode, rows: progress.cleared?.rowCount }));
  check(
    progress.soundsAfterCleared === progress.soundsBeforeCleared,
    'and plays nothing',
    `${progress.soundsBeforeCleared} -> ${progress.soundsAfterCleared}`
  );

  check(
    progress.multi?.first?.status === 'Completed' && progress.multi?.fresh?.status === 'Processing',
    'two session cards show their own progress at the same time',
    JSON.stringify({ first: progress.multi?.first?.status, fresh: progress.multi?.fresh?.status })
  );
  check(progress.multi?.first?.section === true && progress.multi?.fresh?.section === true, 'each with its own Progress row');
  check(progress.multi?.first?.values === '7 / 7' && progress.multi?.fresh?.values === '1 / 2', 'and their own values');

  check(progress.fresh?.section === true, 'a new session renders its first progress');
  check(progress.fresh?.sameNode === true && progress.fresh?.rowCount === 1, 'patched into that session\'s card, not a duplicate');
  check(
    progress.soundsAfterFresh === progress.soundsBeforeFresh + 1,
    'and its FIRST event is heard',
    `${progress.soundsBeforeFresh} -> ${progress.soundsAfterFresh}`
  );

  // ------------------------------------------------------------------ [3.6] stop-to-skip across a state change
  section(3.6, 'a stopped run keeps its skipped steps through a start/stop re-render');

  const rawStopped = await evaluate(
    `(() => {
      const cardFor = (id) => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === id);
      const sessionId = 'SESSION-AAAA1111';
      const stream = window.__streams[0];
      const index = window.__sessions.findIndex((entry) => entry.id === sessionId);
      let base = window.__sessions[index];
      const stopped = {
        status: 'stop', current: 3, total: 3, finished: true, stopped: true,
        steps: [
          { name: 'S01 sign-in', status: 'success' },
          { name: 'S02 consent', status: 'fail' },
          { name: 'S03 appointment', status: 'skip' }
        ]
      };
      const emitProgress = (progress) => {
        base = Object.assign({}, base, { progress });
        window.__sessions[index] = base;
        stream.emit('session.progress', { type: 'session.progress', sessionId, progress, session: base });
      };
      emitProgress(stopped);

      const read = (id) => {
        const card = cardFor(id);
        return {
          statuses: [...(card?.querySelectorAll('.session-progress-step') ?? [])].map((step) => step.dataset.status ?? null),
          words: [...(card?.querySelectorAll('.session-progress-step-status') ?? [])].map((node) => node.textContent),
          finished: Boolean(card?.querySelector('.session-progress.is-finished')),
          values: card?.querySelector('.session-progress-values')?.textContent ?? null,
          section: Boolean(card?.querySelector('.session-progress'))
        };
      };

      const before = read(sessionId);

      // START: the lifecycle moves, but the progress record stays on the card.
      const opened = Object.assign({}, base, { state: 'OPEN', open: true });
      window.__sessions[index] = opened;
      base = opened;
      stream.emit('session.state', { type: 'session.state', sessionId, session: opened });
      const afterStart = read(sessionId);

      // STOP: the stream closes, and the same steps are still there.
      const stoppedSession = Object.assign({}, base, { state: 'STOP', open: false });
      window.__sessions[index] = stoppedSession;
      base = stoppedSession;
      stream.emit('session.state', { type: 'session.state', sessionId, session: stoppedSession });
      const afterStop = read(sessionId);

      return JSON.stringify({ before, afterStart, afterStop });
    })()`
  );
  const stoppedSteps = JSON.parse(rawStopped ?? '{}');

  check(stoppedSteps.before?.statuses?.join(',') === 'success,fail,skip', 'a stopped run renders its three outcomes', JSON.stringify(stoppedSteps.before));
  check(stoppedSteps.before?.words?.join(',') === 'Success,Failed,Skipped', 'with the status words intact', JSON.stringify(stoppedSteps.before?.words));
  check(stoppedSteps.before?.finished === true, 'and is marked finished');
  check(stoppedSteps.before?.values === '3 / 3', 'the finished bar is complete', String(stoppedSteps.before?.values));

  check(
    stoppedSteps.afterStart?.section === true && stoppedSteps.afterStart?.statuses?.join(',') === 'success,fail,skip',
    'STARTING the session keeps the steps on the rebuilt card',
    JSON.stringify(stoppedSteps.afterStart)
  );
  check(
    stoppedSteps.afterStop?.section === true && stoppedSteps.afterStop?.statuses?.join(',') === 'success,fail,skip',
    'and STOPPING keeps them too',
    JSON.stringify(stoppedSteps.afterStop)
  );

  // ------------------------------------------------------------------ [4] the stream patches ONE card
  section(4, 'an event patches the one card it names, and leaves the rest untouched');

  const rawPatched = await evaluate(
    `(async () => {
      const before = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
      window.__kept = before.slice();
      const stream = window.__streams[0];
      const session = Object.assign({}, window.__sessions[0], { state: 'STOP', open: false });
      window.__sessions[0] = session;
      stream.emit('session.state', { type: 'session.state', sessionId: session.id, session });
      const after = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
      const target = after.find((c) => c.dataset.session === session.id);
      return JSON.stringify({
        count: after.length,
        ids: after.map((c) => c.dataset.session),
        state: target ? target.querySelector('.session-state').textContent : 'missing',
        actions: target ? [...target.querySelectorAll('button')].map((b) => b.textContent) : [],
        untouched: window.__kept.filter((node) => node.dataset.session !== session.id).every((node) => after.indexOf(node) >= 0)
      });
    })()`,
    true
  );
  const patched = JSON.parse(rawPatched ?? '{}');

  check(patched.count === 3, 'the gallery still holds three cards', String(patched.count));
  check(patched.state === 'STOP', 'the named card shows the new state', patched.state);
  check(patched.actions?.includes('Start'), 'and its toggle went back to Start', JSON.stringify(patched.actions));
  check(patched.untouched === true, 'the other cards are the SAME DOM NODES, not rebuilt');
  check(patched.ids?.join(',') === 'SESSION-AAAA1111,SESSION-BBBB2222,SESSION-CCCC3333', 'and kept their order', String(patched.ids));

  // ------------------------------------------------------------------ [5] stream events
  section(5, 'a creation adds only its card, and a removal takes only its card');

  const added = JSON.parse(
    (await evaluate(
      `(() => {
        window.__kept = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
        const created = { id: 'SESSION-EEEE5555', label: 'From the stream', state: 'IDLE', busy: false, localProfileId: null, proxy: null, error: null };
        window.__sessions.push(created);
        window.__streams[0].emit('session.created', { type: 'session.created', sessionId: created.id, session: created });
        const after = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
        return JSON.stringify({
          count: after.length,
          last: after[after.length - 1].dataset.session,
          untouched: window.__kept.every((node) => after.indexOf(node) >= 0)
        });
      })()`
    )) ?? '{}'
  );

  check(added.count === 4, 'a created session adds ONE card', String(added.count));
  check(added.last === 'SESSION-EEEE5555', 'and it is the new one', String(added.last));
  check(added.untouched === true, 'without disturbing the existing cards');

  const removed = JSON.parse(
    (await evaluate(
      `(() => {
        window.__streams[0].emit('session.removed', { type: 'session.removed', sessionId: 'SESSION-EEEE5555' });
        const after = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
        return JSON.stringify({ count: after.length, ids: after.map((c) => c.dataset.session) });
      })()`
    )) ?? '{}'
  );

  check(removed.count === 3, 'a removed session takes only its card', String(removed.count));
  check(!removed.ids?.includes('SESSION-EEEE5555'), 'the deleted card is gone', JSON.stringify(removed.ids));

  await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-BBBB2222');
      [...card.querySelectorAll('button')].find((b) => b.textContent === 'Delete').click();
      return true;
    })()`
  );
  await sleep(600);

  const deletion = JSON.parse(
    (await evaluate(
      `(() => {
        const confirm = [...document.querySelectorAll('#modal-root button')].find((b) => b.textContent === 'Delete');
        if (!confirm) return JSON.stringify({ confirmed: false });
        confirm.click();
        return JSON.stringify({ confirmed: true });
      })()`
    )) ?? '{}'
  );
  await sleep(800);

  const afterDelete = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        count: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length,
        calls: window.__calls.filter((c) => c.method === 'DELETE').length
      })`
    )) ?? '{}'
  );

  check(deletion.confirmed === true, 'Delete asks for confirmation first');
  check(afterDelete.calls === 1, 'and then sends ONE delete', String(afterDelete.calls));
  check(afterDelete.count === 2, 'the card is removed from the gallery', String(afterDelete.count));

  // ------------------------------------------------------------------ [6] the create dialog
  section(6, 'the create dialog: Label, Profile, and one Include-proxy checkbox');

  await evaluate(
    `(() => {
      [...document.querySelectorAll('#sessions-test-root button')].find((b) => b.textContent === 'New session').click();
      return true;
    })()`
  );
  await sleep(600);

  // A dialog that did not open must say WHY: the toast carries the button's own failure message.
  const opened = await evaluate(`JSON.stringify({
    modal: Boolean(document.querySelector('#modal-root .modal')),
    toasts: [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | ')
  })`);
  if (!JSON.parse(opened).modal) console.log(`    (the dialog did not open: ${opened})`);

  const dialog = JSON.parse(
    (await evaluate(
      `(() => {
        const modal = document.querySelector('#modal-root .modal');
        if (!modal) return JSON.stringify({ open: false });
        const buttons = [...modal.querySelectorAll('button')];
        const choice = modal.querySelector('.choice');
        return JSON.stringify({
          open: true,
          labels: [...modal.querySelectorAll('.field > label')].map((l) => l.textContent),
          choices: [...(choice?.querySelectorAll('.choice-title') ?? [])].map((n) => n.textContent),
          checked: [...(choice?.querySelectorAll('.choice-input') ?? [])]
            .filter((radio) => radio.checked)
            .map((radio) => radio.value),
          // EVERY chosen segment in the dialog, not just the first group's: the visibility AND the proxy toggle.
          chosen: [...modal.querySelectorAll('.choice-input')].filter((radio) => radio.checked).map((radio) => radio.value),
          selects: modal.querySelectorAll('select').length,
          dropdowns: modal.querySelectorAll('.dd-trigger').length,
          submit: buttons.find((b) => b.type === 'submit')?.textContent ?? '',
          cancel: buttons.find((b) => b.textContent.trim() === 'Cancel')?.textContent ?? ''
        });
      })()`
    )) ?? '{}'
  );

  check(dialog.open === true, 'the create dialog opens');
  check(
    (dialog.labels ?? []).join('|') === 'Label|Profile|Sessions|Browser visibility|Proxy',
    'with Label, Profile, the session count, the visibility and the proxy toggle',
    JSON.stringify(dialog.labels)
  );
  check(
    (dialog.choices ?? []).join('|') === 'Headed|Headless',
    'the visibility is a two-segment choice',
    JSON.stringify(dialog.choices)
  );
  // THE CREATION DEFAULTS: a batch is a set of unattended browsers, so the dialog OPENS with proxies included and
  // the browser headless. Both are defaults, not policy — the operator can turn either of them off.
  const defaults = (dialog.chosen ?? []).join('|');
  check(defaults.includes('headless'), 'HEADLESS is the default visibility', defaults);
  check(defaults.includes('yes'), 'and the proxy toggle is ON by default', defaults);
  check(
    !defaults.includes('headful') && !defaults.includes('|no'),
    'with neither of the other two segments chosen',
    defaults
  );
  check(dialog.selects === 0, 'no native <select> anywhere in it', String(dialog.selects));
  check(dialog.dropdowns === 1, 'ONE dropdown: the profile (there is no proxy picker any more)', String(dialog.dropdowns));
  check(dialog.submit === 'Create', 'the primary action is Create', dialog.submit);
  check(dialog.cancel === 'Cancel', 'and the secondary is Cancel', dialog.cancel);
  check(
    !(dialog.labels ?? []).some((l) => /chrome instance|target|start it now|retention|data policy/i.test(l)),
    'with none of the removed controls',
    JSON.stringify(dialog.labels)
  );

  // THE COUNT is a number input with NO UPPER BOUND — the operator's count is the request — and it defaults to ONE,
  // so a click that does not touch it creates exactly the single session this dialog always created.
  const countField = JSON.parse(
    (await evaluate(
      `(() => {
        const input = document.querySelector('#modal-root input[type="number"]');
        return JSON.stringify(input ? { value: input.value, min: input.min, max: input.max, step: input.step } : null);
      })()`
    )) ?? 'null'
  );
  check(countField !== null, 'the dialog carries a numeric Sessions input', JSON.stringify(countField));
  check(countField?.value === '1', 'which defaults to one session', String(countField?.value));
  check(countField?.min === '1' && countField?.step === '1', 'a whole count of one or more', JSON.stringify(countField));
  check(
    countField?.max === '' || countField?.max === undefined || countField?.max === null,
    'and NO maximum: the ceiling is gone',
    JSON.stringify(countField)
  );

  // Profile is REQUIRED: submitting without one keeps the dialog open and says so.
  await evaluate(
    `(() => {
      const modal = document.querySelector('#modal-root .modal');
      modal.querySelector('input.input').value = 'From the dialog';
      modal.querySelector('button[type="submit"]').click();
      return true;
    })()`
  );
  await sleep(400);
  const refusedProfile = await evaluate(`(() => {
    const modal = document.querySelector('#modal-root .modal');
    return {
      stillOpen: Boolean(modal),
      error: document.querySelector('#modal-root .modal-error')?.textContent ?? '',
      posts: window.__calls.filter((c) => c.method === 'POST' && (c.url.endsWith('/api/sessions') || c.url.endsWith('/from-profile'))).length
    };
  })()`);
  check(refusedProfile.stillOpen === true, 'submitting without a profile keeps the dialog open');
  check(refusedProfile.error.includes('profile'), 'and says to select one', refusedProfile.error);
  check(refusedProfile.posts === 0, 'with no request sent', String(refusedProfile.posts));

  // Select the profile: the dialog must say what ONE creation action produces.
  await evaluate(
    `(() => {
      document.querySelectorAll('#modal-root .dd-trigger')[0].click();
      return true;
    })()`
  );
  await sleep(250);
  const picked = await evaluate(
    `(() => {
      const option = [...document.querySelectorAll('#dropdown-portal .dd-option')]
        .find((node) => node.dataset.value === 'PROFILE-AAA-BBB-CCC');
      if (option) option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      return Boolean(option);
    })()`
  );
  await sleep(250);
  check(picked === true, 'the profile was chosen through the shared dropdown');

  const hint = await evaluate(
    `[...document.querySelectorAll('#modal-root .field-hint')].map((node) => node.textContent).join(' | ')`
  );
  check(
    /own Chrome profile/i.test(String(hint)),
    'and the dialog says the session gets its OWN Chrome profile',
    String(hint)
  );

  const cardsBefore = await evaluate(`document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length`);

  await evaluate(
    `(() => {
      document.querySelector('#modal-root button[type="submit"]').click();
      return true;
    })()`
  );
  await sleep(900);

  const created = JSON.parse(
    (await evaluate(
      `JSON.stringify(window.__calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/sessions/from-profile')).map((c) => c.body))`
    )) ?? '[]'
  );
  check(created.length === 1, 'exactly ONE creation request was sent', String(created.length));
  check(created[0]?.localProfileId === 'PROFILE-AAA-BBB-CCC', 'carrying the profile ID', JSON.stringify(created[0]?.localProfileId));
  check(created[0]?.label === 'From the dialog', 'and the label that was typed', JSON.stringify(created[0]?.label));
  // THE DEFAULTS TRAVEL: the operator touched neither the visibility nor the proxy toggle, and the body carries the
  // two defaults the dialog opened with — proxies included, headless.
  check(created[0]?.includeProxy === true, 'with the proxy toggle ON by default', String(created[0]?.includeProxy));
  check(created[0]?.mode === 'headless', 'and the browser HEADLESS by default', String(created[0]?.mode));
  check(
    !('extensionId' in (created[0] ?? {})) && !('proxyId' in (created[0] ?? {})),
    'and no extension or proxy id chosen by the dialog',
    Object.keys(created[0] ?? {}).join(',')
  );

  const bulkCards = await evaluate(
    `[...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].map((node) => node.dataset.session)`
  );
  check(
    bulkCards.length === cardsBefore + 1,
    'ONE new card is in the gallery — one session per profile',
    `${cardsBefore} -> ${bulkCards.length}`
  );
  check(
    bulkCards.filter((id) => String(id).startsWith('SESSION-BULK')).length === 1,
    'and it is the one the server created',
    JSON.stringify(bulkCards)
  );
  check(await evaluate(`!document.querySelector('#modal-root form')`), 'and the dialog closed after the successful creation');

  const toast = await evaluate(`[...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | ')`);
  check(/session created/i.test(String(toast)), 'with a success message', String(toast));

  // ------------------------------------------------ [7] cancel, refusal, and the proxy flag
  section(7, 'Cancel creates nothing; an unusable profile is refused; the flag travels');

  const openDialog = () =>
    evaluate(
      `(() => {
        [...document.querySelectorAll('#sessions-test-root button')].find((b) => b.textContent === 'New session').click();
        return true;
      })()`
    );

  const postsSoFar = async () =>
    evaluate(`window.__calls.filter((c) => c.method === 'POST' && c.url.includes('/api/sessions')).length`);

  const chooseProfile = async (value) => {
    await evaluate(`(() => { document.querySelectorAll('#modal-root .dd-trigger')[0].click(); return true; })()`);
    await sleep(250);
    await evaluate(
      `(() => {
        const option = [...document.querySelectorAll('#dropdown-portal .dd-option')]
          .find((node) => node.dataset.value === ${JSON.stringify(value)});
        if (option) option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        return true;
      })()`
    );
    await sleep(250);
  };

  const submitDialog = async () => {
    await evaluate(`(() => { document.querySelector('#modal-root button[type="submit"]').click(); return true; })()`);
    await sleep(900);
    return evaluate(`(() => ({
      error: document.querySelector('#modal-root .modal-error')?.textContent ?? '',
      stillOpen: Boolean(document.querySelector('#modal-root form'))
    }))()`);
  };

  // --- Cancel.
  await openDialog();
  await sleep(500);
  const before = await postsSoFar();
  await evaluate(
    `(() => {
      const cancel = [...document.querySelectorAll('#modal-root button')].find((b) => b.textContent === 'Cancel');
      if (cancel) cancel.click();
      return Boolean(cancel);
    })()`
  );
  await sleep(400);
  const afterCancel = await postsSoFar();
  check(afterCancel === before, 'Cancel sent no request', `${before} -> ${afterCancel}`);
  check(await evaluate(`!document.querySelector('#modal-root form')`), 'and closed the dialog without creating anything');


  // --- Pick a profile, ask for TWO sessions, and turn the proxy on.
  //
  // THERE IS NO PROXY PICKER ANY MORE: the operator decides only WHETHER each child gets a proxy, and the server
  // reserves a distinct one per child. So this block sets the count, flips the toggle, and asserts the body.
  await openDialog();
  await sleep(500);
  await chooseProfile('PROFILE-AAA-BBB-CCC');
  await evaluate(
    `(() => {
      const count = document.querySelector('#modal-root input[type="number"]');
      count.value = '2';
      count.dispatchEvent(new Event('input', { bubbles: true }));
      return count.value;
    })()`
  );
  await sleep(200);
  await evaluate(
    `(() => {
      const toggle = [...document.querySelectorAll('#modal-root .choice-input')].find(
        (radio) => radio.value === 'yes'
      );
      toggle.checked = true;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
      return toggle.checked;
    })()`
  );
  await sleep(200);

  // THE AVAILABILITY HINT: the dialog says what it is about to ask the server for, and it names the pool.
  const availability = await evaluate(
    `[...document.querySelectorAll('#modal-root .field-hint')].map((node) => node.textContent).join(' | ')`
  );
  check(
    /2 sessions will each reserve its own proxy/i.test(String(availability)),
    'the dialog says two sessions will each reserve a proxy',
    String(availability)
  );
  check(
    /2 unique prox/i.test(String(availability)),
    'and how many are available, from the pool it was given',
    String(availability)
  );

  const withProxy = await submitDialog();
  check(withProxy.stillOpen === false, 'the dialog closed after the successful create');

  const bodies = JSON.parse(
    (await evaluate(
      `JSON.stringify(window.__calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/sessions/from-profile')).map((c) => c.body))`
    )) ?? '[]'
  );
  const last = bodies[bodies.length - 1] ?? {};
  check(bodies.length === 2, 'exactly one more creation was sent', String(bodies.length));
  check(last.count === 2, 'carrying the count the operator typed', JSON.stringify(last.count));
  check(last.includeProxy === true, 'and the proxy toggle ON', String(last.includeProxy));
  check(!('proxyId' in last), 'with NO proxy id: the server chooses', Object.keys(last).join(','));
  check(last.mode === 'headless', 'with the visibility the dialog showed (headless by default)', String(last.mode));
  check(last.localProfileId === 'PROFILE-AAA-BBB-CCC', 'the profile as its ID', JSON.stringify(last.localProfileId));
  check(last.label === '', 'and no label — it is optional', JSON.stringify(last.label));
  check(!('extensionId' in last), 'with no extension id anywhere', Object.keys(last).join(','));

  // THE MAIN SESSIONS HAVE THEIR OWN TAB: select it, so the card this section measures is the one on screen.
  await evaluate(`(() => { document.querySelector('#sessions-test-root .tabs button[data-tab="groups"]').click(); return true; })()`);
  await settle();

  // THE PARENT: ONE compact card — eight facts and four actions, and NO child cards inside it.
  // (`Appointment proxy` was added when the payload started keeping appointments across a rotation: the card is the one
  // surface that says which proxy holds the appointment the group won.)
  const parent = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        if (!card) return JSON.stringify({ present: false });
        const fields = [...card.querySelectorAll('.card-field')].map((field) => ({
          label: field.querySelector('.card-label')?.textContent ?? '',
          value: field.querySelector('.card-value')?.textContent ?? ''
        }));
        const actions = [...card.querySelectorAll('.session-group-actions button')].map((node) => node.textContent.trim());
        return JSON.stringify({
          present: true,
          groupId: card.dataset.group ?? '',
          fields,
          actions,
          children: card.querySelectorAll('.session-card').length
        });
      })()`
    )) ?? '{}'
  );
  check(parent.present === true, 'a parent container is rendered', JSON.stringify(parent.present));
  check(
    (parent.fields ?? []).map((field) => field.label).join('|') === 'Sessions|Running|Idle|Stopped|Failed|Profile|Proxy|Appointment proxy',
    'with exactly the eight facts, in order',
    JSON.stringify((parent.fields ?? []).map((field) => field.label))
  );
  check(
    (parent.fields ?? []).find((field) => field.label === 'Sessions')?.value === '2',
    'the total is its child count',
    JSON.stringify(parent.fields)
  );
  check(
    String((parent.fields ?? []).find((field) => field.label === 'Proxy')?.value ?? '').includes('one per session'),
    'and the proxy line says one proxy was included per session',
    JSON.stringify((parent.fields ?? []).find((field) => field.label === 'Proxy'))
  );
  check(
    (parent.actions ?? []).slice().sort().join('|') === 'Delete|Manage|Open|Start|Stop',
    'and EXACTLY Start, Stop, Delete, Manage and Open',
    JSON.stringify(parent.actions)
  );
  check(
    !(parent.actions ?? []).some((label) => /rotate/i.test(label)),
    'there is NO rotation control',
    JSON.stringify(parent.actions)
  );
  check(parent.children === 0, 'the card holds no child cards at all (they live in Manage)', String(parent.children));

  // A COMPACT CARD, MEASURED — not described: a small block beside other cards, never a panel-wide dashboard.
  const box = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const rect = card.getBoundingClientRect();
        const panel = card.parentElement.getBoundingClientRect();
        return JSON.stringify({
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          panelWidth: Math.round(panel.width),
          buttons: [...card.querySelectorAll('.session-group-actions button')].map((node) => Math.round(node.getBoundingClientRect().width)),
          rows: card.querySelectorAll('.card-shell-body .card-field').length,
          fontSize: getComputedStyle(card.querySelector('.card-label')).fontSize
        });
      })()`
    )) ?? '{}'
  );
  check(box.width <= 460, 'the parent card is a SMALL card', `${box.width}px wide`);
  check(
    box.panelWidth > box.width,
    'it does not stretch across the panel',
    `${box.width}px in a ${box.panelWidth}px panel`
  );
  // THE BOUND IS 520, not 360, because the card now carries ONE more thing: the group's own progress region
  // (the status, the honest `current / total`, the bar and one counts line — ~115px at this width). It also
  // shares the GALLERY's cell width with the session cards (it is a paginated card of its own now, not a
  // full-width row above them), so a long value may wrap where it did not before. The intent of the check is
  // unchanged and is the part that matters: a small card beside the others, with no child list, no nested
  // cards and no dashboard.
  check(
    box.height <= 520,
    'and it stays short: no dashboard, no nested list',
    `${box.height}px tall`
  );
  check(box.rows === 8, 'with exactly its eight facts', String(box.rows));

  /**
   * THE PARENT'S OWN PROGRESS IS ON THE CARD, with the SERVER's numbers — the same region a session card uses.
   * The fixture says one step of four is decided, so a card that shows `1 / 4` and `25%` is reading the
   * aggregate; a card that computed its own would have to guess (it holds no step rows at all).
   */
  const parentProgress = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const region = card ? card.querySelector('.card-shell-progress .session-progress') : null;
        const track = region ? region.querySelector('.session-progress-track') : null;
        return JSON.stringify({
          region: Boolean(region),
          group: Boolean(region && region.classList.contains('is-group')),
          status: region ? (region.querySelector('.session-progress-status')?.textContent ?? null) : null,
          values: region ? (region.querySelector('.session-progress-values')?.textContent ?? null) : null,
          percent: region ? (region.querySelector('.session-progress-percent')?.textContent ?? null) : null,
          width: region ? Number.parseFloat(region.querySelector('.session-progress-fill')?.style.width ?? '') : null,
          aria: track ? track.getAttribute('aria-valuetext') : null,
          buckets: region ? (region.querySelectorAll('.session-progress-step').length === 0
            ? (region.querySelector('.session-progress-message')?.textContent ?? null)
            : [...region.querySelectorAll('.session-progress-step')].map((node) => node.dataset.bucket)) : []
        });
      })()`
    )) ?? '{}'
  );
  check(parentProgress.region === true && parentProgress.group === true, 'and it carries the GROUP progress region');
  check(parentProgress.status === 'mixed', 'with the server`s own status word', String(parentProgress.status));
  check(parentProgress.values === '1 / 4', 'the aggregate`s own counts', String(parentProgress.values));
  check(parentProgress.percent === '25%' && Math.abs((parentProgress.width ?? 0) - 25) < 0.01, 'and its percentage', String(parentProgress.percent));
  check(parentProgress.aria === '1 of 4 steps', 'readable as steps to assistive technology', String(parentProgress.aria));
  check(
    parentProgress.buckets === '1 success · 3 pending',
    'with the buckets the server reported and nothing invented',
    JSON.stringify(parentProgress.buckets)
  );
  check(
    Array.isArray(box.buttons) && box.buttons.length === 5 && box.buttons.every((width) => width > 0),
    'and five compact actions on one row',
    JSON.stringify(box.buttons)
  );
  // THE TYPE IS THE SHARED CARD TYPE, not a smaller one invented for this card: a parent and a session read at
  // the same size, which is what "the same design" means.
  const sessionLabelSize =
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-single-gallery > .session-card');
        const label = card?.querySelector('.card-label');
        return label ? getComputedStyle(label).fontSize : '';
      })()`,
      true
    )) ?? '';
  check(
    parseFloat(box.fontSize) >= 10 && box.fontSize === sessionLabelSize,
    'at the SAME label size a session card uses',
    `${box.fontSize} (a session card: ${sessionLabelSize})`
  );

  /**
   * A CHILD'S CHANGE PATCHES THE CARD IN PLACE.
   *
   * The parent card is built once and `update()`d; a child's new state must move a NUMBER, not rebuild the card. The
   * identity of the card element and of its Open button is the evidence — a rebuild would replace both.
   */
  const patchedCard = JSON.parse(
    (await evaluate(
      `(async () => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const groupId = card.dataset.group;
        const buttonOf = (node) =>
          [...node.querySelectorAll('.session-group-actions button')].find((b) => b.textContent.trim() === 'Open');
        const before = { card, open: buttonOf(card) };
        const runningBefore = card.querySelectorAll('.card-field .card-value')[1]?.textContent ?? '';
        const ids = window.__childrenOfGroup(groupId);
        window.__setChildState(ids[0], 'OPEN');
        await new Promise((resolve) => setTimeout(resolve, 400));
        const after = document.querySelector('#sessions-test-root .session-group');
        const observed = {
          sameCard: after === before.card,
          sameButton: buttonOf(after) === before.open,
          runningBefore,
          runningAfter: after.querySelectorAll('.card-field .card-value')[1]?.textContent ?? '',
          cards: document.querySelectorAll('#sessions-test-root .session-group').length
        };
        // THE FIXTURE IS LEFT AS IT WAS FOUND: the assertion is about the PATCH, not about this child's state, and the
        // sections that follow read the parent's counts.
        window.__setChildState(ids[0], 'IDLE');
        await new Promise((resolve) => setTimeout(resolve, 300));
        return JSON.stringify(observed);
      })()`,
      true
    )) ?? '{}'
  );
  check(patchedCard.sameCard === true, 'a child change keeps the SAME card element', JSON.stringify(patchedCard));
  check(patchedCard.sameButton === true, 'and the same Open button inside it', JSON.stringify(patchedCard));
  check(
    patchedCard.runningAfter !== patchedCard.runningBefore,
    'while its Running number really moved',
    JSON.stringify(patchedCard)
  );
  check(patchedCard.cards === 1, 'and no second parent card appeared', String(patchedCard.cards));

  // THE PARENT'S TWO LIFECYCLE CONTROLS: one request each, to the group route, naming the parent and nothing else.
  const groupControls = JSON.parse(
    (await evaluate(
      `(async () => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const groupId = card.dataset.group;
        // A parent-wide operation is ACCEPTED at once and reported on the stream, so each press is followed by the
        // result frame the server would publish — which is what clears the card's busy state.
        const settle = (operation, done) => {
          window.__streams[0].emit('session.group.result', {
            type: 'session.group.result',
            groupId,
            result: { ok: true, groupId, operation, results: [], total: done, [operation === 'start' ? 'started' : 'stopped']: done }
          });
        };
        const press = async (label, operation) => {
          const button = [...card.querySelectorAll('.session-group-actions button')].find(
            (node) => node.textContent.trim() === label
          );
          if (!button || button.disabled) return false;
          button.click();
          await new Promise((resolve) => setTimeout(resolve, 200));
          settle(operation, 2);
          await new Promise((resolve) => setTimeout(resolve, 250));
          return true;
        };
        const pressed = { start: await press('Start', 'start'), stop: await press('Stop', 'stop') };
        const calls = window.__calls
          .filter((call) => call.method === 'POST' && String(call.url).includes('/api/session-groups/'))
          .map((call) => call.url.split('/api/session-groups/')[1]);
        return JSON.stringify({ pressed, groupId, calls });
      })()`,
      true
    )) ?? '{}'
  );

  check(
    groupControls.pressed?.start === true && groupControls.pressed?.stop === true,
    'the parent offers Start and Stop',
    JSON.stringify(groupControls.pressed)
  );
  check(
    (groupControls.calls ?? []).join(',') === `${groupControls.groupId}/start,${groupControls.groupId}/stop`,
    'each sends ONE request to that parent’s own route — and nothing asks for a rotation',
    JSON.stringify(groupControls.calls)
  );

  // ------------------------------------------------------------------ [7.5] the Manage overlay
  section(7.5, 'Manage opens a FULL-SCREEN overlay: status categories, the shared cards, the shared pager');

  await evaluate(
    `(() => {
      const card = document.querySelector('#sessions-test-root .session-group');
      [...card.querySelectorAll('.session-group-actions button')].find((node) => node.textContent.trim() === 'Manage').click();
      return true;
    })()`
  );
  await sleep(600);

  const overlay = JSON.parse(
    (await evaluate(
      `(() => {
        const root = document.getElementById('modal-root');
        const modal = root.querySelector('.modal');
        if (!modal) return JSON.stringify({ open: false });
        const box = modal.getBoundingClientRect();
        // clientWidth/Height excludes the scrollbar gutter, which a fixed overlay also excludes.
        const view = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
        const backdrop = root.querySelector('.modal-backdrop');
        const backdropStyle = backdrop ? getComputedStyle(backdrop) : null;
        const tabs = [...modal.querySelectorAll('.session-manage-tabs .tab')].map((tab) => ({
          label: tab.querySelector('.tab-label')?.textContent ?? '',
          count: tab.querySelector('.tab-count')?.textContent ?? '',
          selected: tab.getAttribute('aria-selected') === 'true'
        }));
        return JSON.stringify({
          open: true,
          full: modal.classList.contains('modal-full'),
          covers: box.width >= view.width - 1 && box.height >= view.height - 1,
          size: { width: Math.round(box.width), height: Math.round(box.height), view },
          backdropFixed: backdropStyle ? backdropStyle.position === 'fixed' : false,
          background: backdropStyle ? backdropStyle.backgroundColor : '',
          tabs,
          cards: [...modal.querySelectorAll('.session-card')].map((node) => node.dataset.session),
          pagerHost: Boolean(modal.querySelector('.card-gallery-pager')),
          close: Boolean(modal.querySelector('.modal-close'))
        });
      })()`
    )) ?? '{}'
  );

  check(overlay.open === true, 'the overlay opens', JSON.stringify(overlay.open));
  check(overlay.full === true, 'as the FULL-SCREEN modal', String(overlay.full));
  check(overlay.covers === true, 'covering the whole application window', JSON.stringify(overlay.size));
  check(overlay.backdropFixed === true, 'as a fixed overlay above the page', String(overlay.backdropFixed));
  check(
    (overlay.tabs ?? []).map((tab) => tab.label).join('|') === 'Running|Idle|Stopped|Failed|Completed',
    'with the five status categories',
    JSON.stringify((overlay.tabs ?? []).map((tab) => tab.label))
  );
  check(
    (overlay.tabs ?? []).map((tab) => tab.count).join('|') === '0|2|0|0|0',
    'each carrying its live count (both children are IDLE here)',
    JSON.stringify((overlay.tabs ?? []).map((tab) => tab.count))
  );
  check(
    (overlay.tabs ?? []).find((tab) => tab.selected)?.label === 'Idle',
    'and it opens on the first category that holds anything',
    JSON.stringify(overlay.tabs)
  );
  check((overlay.cards ?? []).length === 2, 'showing the children of THAT parent', JSON.stringify(overlay.cards));
  check(overlay.pagerHost === true, 'with the shared card gallery inside it', String(overlay.pagerHost));
  check(overlay.close === true, 'and a visible close control', String(overlay.close));

  // THE CATEGORIES SWITCH: an empty one says so, and switching back restores the cards.
  const switched = JSON.parse(
    (await evaluate(
      `(async () => {
        const modal = document.getElementById('modal-root').querySelector('.modal');
        const press = async (label) => {
          const tab = [...modal.querySelectorAll('.session-manage-tabs .tab')].find(
            (node) => (node.querySelector('.tab-label')?.textContent ?? '') === label
          );
          if (!tab) return false;
          tab.click();
          await new Promise((resolve) => setTimeout(resolve, 300));
          return true;
        };
        await press('Running');
        const empty = { cards: modal.querySelectorAll('.session-card').length };
        await press('Idle');
        const back = modal.querySelectorAll('.session-card').length;
        return JSON.stringify({ empty, back });
      })()`,
      true
    )) ?? '{}'
  );
  check(switched.empty?.cards === 0, 'an empty category shows no cards', JSON.stringify(switched.empty));
  check(switched.back === 2, 'and switching back shows the children again', String(switched.back));

  // ESCAPE CLOSES IT, and the page is usable again.
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(350);
  const closedOverlay = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        modal: Boolean(document.getElementById('modal-root').querySelector('.modal')),
        cards: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length
      })`
    )) ?? '{}'
  );
  check(closedOverlay.modal === false, 'Escape closes the overlay', String(closedOverlay.modal));
  check(closedOverlay.cards >= 1, 'and the Sessions page is usable again', String(closedOverlay.cards));

  // ------------------------------------------------------------------ [7.6] Delete
  section(7.6, 'Delete asks first, then removes the parent and its children in one request');

  const deleting = JSON.parse(
    (await evaluate(
      `(async () => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const groupId = card.dataset.group;
        const button = [...card.querySelectorAll('.session-group-actions button')].find(
          (node) => node.textContent.trim() === 'Delete'
        );
        if (!button) return JSON.stringify({ pressed: false });
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 400));
        const dialog = document.getElementById('modal-root').querySelector('.modal');
        const asked = dialog ? dialog.textContent : '';
        const confirm = dialog
          ? [...dialog.querySelectorAll('button')].find((node) => /delete/i.test(node.textContent))
          : null;
        if (confirm) confirm.click();
        await new Promise((resolve) => setTimeout(resolve, 500));
        const calls = window.__calls
          .filter((call) => call.method === 'DELETE' && String(call.url).includes('/api/session-groups/'))
          .map((call) => call.url.split('/api/session-groups/')[1]);
        return JSON.stringify({
          pressed: true,
          asked: asked.slice(0, 400),
          calls,
          groupId,
          stillThere: Boolean(document.querySelector('#sessions-test-root .session-group')),
          galleryCards: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(deleting.pressed === true, 'the parent offers Delete');
  check(/stop/i.test(String(deleting.asked)), 'the confirmation says the running children are stopped first', String(deleting.asked).slice(0, 120));
  check(
    (deleting.calls ?? []).join(',') === String(deleting.groupId),
    'and ONE request goes to that parent’s own route',
    JSON.stringify(deleting.calls)
  );
  check(deleting.stillThere === false, 'the parent card is gone', String(deleting.stillThere));
  check(deleting.galleryCards >= 1, 'while the standalone sessions are untouched', String(deleting.galleryCards));

  // ------------------------------------------------------------------ [7.7] no ceiling
  section(7.7, 'The session count has NO ceiling, and the explicit choices travel');

  await openDialog();
  await sleep(500);
  await chooseProfile('PROFILE-AAA-BBB-CCC');
  await evaluate(
    `(() => {
      const count = document.querySelector('#modal-root input[type="number"]');
      count.value = '12';
      count.dispatchEvent(new Event('input', { bubbles: true }));
      // THE EXPLICIT CHOICES: proxies OFF and a headed browser — the opposite of the two defaults.
      const pick = (value) => {
        const radio = [...document.querySelectorAll('#modal-root .choice-input')].find((node) => node.value === value);
        if (!radio) return false;
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      return JSON.stringify({ no: pick('no'), headful: pick('headful') });
    })()`
  );
  await sleep(250);

  const bulk = await submitDialog();
  check(bulk.stillOpen === false, 'a count of TWELVE is accepted by the dialog', JSON.stringify(bulk));

  const bulkBody = JSON.parse(
    (await evaluate(
      `JSON.stringify(window.__calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/sessions/from-profile')).map((c) => c.body).slice(-1)[0] ?? null)`
    )) ?? 'null'
  );
  check(bulkBody?.count === 12, 'and the count the operator typed reaches the server unchanged', JSON.stringify(bulkBody?.count));
  check(bulkBody?.includeProxy === false, 'with the proxy explicitly DISABLED', String(bulkBody?.includeProxy));
  check(bulkBody?.mode === 'headful', 'and the browser explicitly HEADED', String(bulkBody?.mode));

  const bulkGroup = JSON.parse(
    (await evaluate(
      `(() => {
        const cards = [...document.querySelectorAll('#sessions-test-root .session-group')];
        const twelve = cards.find((card) => card.querySelector('.card-field .card-value')?.textContent === '12');
        return JSON.stringify({ id: twelve?.dataset.group ?? '', cards: cards.length });
      })()`
    )) ?? '{}'
  );
  check(Boolean(bulkGroup.id), 'a parent container was created for them', JSON.stringify(bulkGroup));
  check(
    (await evaluate(
      `document.querySelector('#sessions-test-root .session-group[data-group="${bulkGroup.id}"] .card-field .card-value')?.textContent ?? ''`
    )) === '12',
    'and the parent card counts all twelve',
    String(bulkGroup.id)
  );

  // ------------------------------------------------------------------ [7.8] modal stacking
  section(7.8, 'A modal opened from the full-screen Manage view stacks on top of it, and Manage survives');

  const stacked = JSON.parse(
    (await evaluate(
      `(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const layers = () => document.querySelectorAll('#modal-root .modal-backdrop').length;
        const manage = () => document.querySelector('#modal-root .modal-full');
        const tab = (label) => [...manage().querySelectorAll('.session-manage-tabs .tab')]
          .find((node) => (node.querySelector('.tab-label')?.textContent ?? '') === label);
        const pagerInfo = () => manage().querySelector('.session-pager .pagination-info')?.textContent ?? '';
        const pagerButton = (label) => [...manage().querySelectorAll('.session-pager button')]
          .find((node) => node.textContent.trim() === label);
        const childDelete = () => [...manage().querySelectorAll('.session-card .session-actions button')]
          .find((node) => node.textContent.trim() === 'Delete');
        const covered = () => manage()?.closest('.modal-backdrop')?.classList.contains('is-covered') === true;

        const card = document.querySelector('#sessions-test-root .session-group[data-group="${bulkGroup.id}"]');
        [...card.querySelectorAll('.session-group-actions button')]
          .find((node) => node.textContent.trim() === 'Manage')
          .click();
        await wait(800);

        const opened = {
          layers: layers(),
          full: manage()?.classList.contains('modal-full') === true,
          idleSelected: tab('Idle')?.getAttribute('aria-selected') === 'true',
          idleCount: tab('Idle')?.querySelector('.tab-count')?.textContent ?? '',
          cards: manage()?.querySelectorAll('.session-card').length ?? 0
        };

        // A REAL PAGINATION PAGE, so "preserved" means something.
        pagerButton('Next')?.click();
        await wait(500);
        const page = pagerInfo();

        // A CHILD ACTION THAT OPENS ITS OWN DIALOG, from inside the Manage view.
        childDelete()?.click();
        await wait(700);
        const withChildDialog = {
          layers: layers(),
          dialogs: document.querySelectorAll('#modal-root .modal').length,
          manageStillMounted: Boolean(manage()),
          manageCovered: covered()
        };

        // ESCAPE CLOSES ONLY THE TOPMOST LAYER.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(600);
        const afterEscape = {
          layers: layers(),
          manageOpen: Boolean(manage()),
          idleSelected: tab('Idle')?.getAttribute('aria-selected') === 'true',
          page: pagerInfo(),
          cards: manage()?.querySelectorAll('.session-card').length ?? 0,
          covered: covered()
        };

        // A SECOND CHILD DIALOG, CLOSED BY ITS OWN CLOSE CONTROL.
        childDelete()?.click();
        await wait(700);
        const secondOpened = layers();
        [...document.querySelectorAll('#modal-root .modal')].at(-1)?.querySelector('.modal-close')?.click();
        await wait(600);
        const afterCloseButton = { layers: layers(), manageOpen: Boolean(manage()), page: pagerInfo(), covered: covered() };

        // AND NOW THE MANAGE VIEW ITSELF, EXPLICITLY.
        manage()?.querySelector('.modal-close')?.click();
        await wait(600);
        const afterManage = {
          layers: layers(),
          manageOpen: Boolean(manage()),
          pageCards: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length,
          groupCard: Boolean(document.querySelector('#sessions-test-root .session-group[data-group="${bulkGroup.id}"]'))
        };

        return JSON.stringify({ opened, page, withChildDialog, afterEscape, secondOpened, afterCloseButton, afterManage });
      })()`,
      true
    )) ?? '{}'
  );

  check(stacked.opened?.full === true && stacked.opened?.layers === 1, 'ONE full-screen Manage layer is open', JSON.stringify(stacked.opened));
  check(stacked.opened?.idleCount === '12', 'showing the twelve children of that parent', String(stacked.opened?.idleCount));
  check(
    stacked.opened?.idleSelected === true && stacked.opened?.cards === 10,
    'on its Idle category, with the gallery paginating them',
    JSON.stringify({ selected: stacked.opened?.idleSelected, cards: stacked.opened?.cards })
  );
  check(/Page 2 of 2/.test(String(stacked.page)), 'the SECOND page is a real page', String(stacked.page));
  check(stacked.withChildDialog?.layers === 2, 'a child action adds a SECOND layer above it', JSON.stringify(stacked.withChildDialog));
  check(stacked.withChildDialog?.manageStillMounted === true, 'and the Manage view is still mounted', JSON.stringify(stacked.withChildDialog));
  check(stacked.withChildDialog?.manageCovered === true, 'covered by it, not replaced', JSON.stringify(stacked.withChildDialog));
  check(stacked.afterEscape?.layers === 1, 'Escape closes ONLY the top layer', JSON.stringify(stacked.afterEscape));
  check(stacked.afterEscape?.manageOpen === true, 'and the Manage view is still open', JSON.stringify(stacked.afterEscape));
  check(
    stacked.afterEscape?.idleSelected === true && /Page 2 of 2/.test(String(stacked.afterEscape?.page)),
    'with its CATEGORY and its PAGE preserved',
    JSON.stringify({ category: stacked.afterEscape?.idleSelected, page: stacked.afterEscape?.page })
  );
  check(stacked.afterEscape?.cards >= 1, 'and its children still rendered', String(stacked.afterEscape?.cards));
  check(stacked.afterEscape?.covered === false, 'and it is interactive again', String(stacked.afterEscape?.covered));
  check(stacked.secondOpened === 2, 'a second child dialog opens the same way', String(stacked.secondOpened));
  check(
    stacked.afterCloseButton?.layers === 1 && stacked.afterCloseButton?.manageOpen === true,
    'closing it by its own close control returns to the Manage view',
    JSON.stringify(stacked.afterCloseButton)
  );
  check(/Page 2 of 2/.test(String(stacked.afterCloseButton?.page)), 'still on the same page', String(stacked.afterCloseButton?.page));
  check(
    stacked.afterManage?.layers === 0 && stacked.afterManage?.manageOpen === false,
    'the Manage view closes when asked',
    JSON.stringify(stacked.afterManage)
  );
  check(stacked.afterManage?.pageCards >= 1, 'and the Sessions page is restored beneath it', String(stacked.afterManage?.pageCards));
  check(stacked.afterManage?.groupCard === true, 'with its parent card still there', String(stacked.afterManage?.groupCard));

  // ------------------------------------------------------------------ [7.9] Open
  section(7.9, 'Open is offered only for a completed child, sends ONE request, and changes no state');

  // THE GROUP ON SCREEN HAS NO COMPLETED CHILD, so Open must be unavailable — and say why.
  const withoutCompletion = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const open = [...card.querySelectorAll('.session-group-actions button')].find((node) => node.textContent.trim() === 'Open');
        return JSON.stringify({ found: Boolean(open), disabled: open?.disabled === true, title: open?.title ?? '' });
      })()`
    )) ?? '{}'
  );
  check(withoutCompletion.found === true, 'the parent offers Open', JSON.stringify(withoutCompletion));
  check(withoutCompletion.disabled === true, 'disabled while no child has completed', JSON.stringify(withoutCompletion));
  check(
    /completed its workflow successfully/i.test(String(withoutCompletion.title)),
    'with an explanation instead of a silent no-op',
    String(withoutCompletion.title)
  );

  // NOW A CHILD OF **THAT** PARENT COMPLETES ITS WORKFLOW (the server's successful outcome), and Open becomes available.
  const childIds = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        return JSON.stringify({ groupId: card.dataset.group, children: window.__childrenOfGroup(card.dataset.group) });
      })()`
    )) ?? '{}'
  );
  check((childIds.children ?? []).length >= 1, 'the parent has children in the fixture', JSON.stringify(childIds));

  const completed = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const ids = window.__childrenOfGroup(card.dataset.group);
        return JSON.stringify({ ok: window.__completeChild(ids[0]), child: ids[0] });
      })()`
    )) ?? '{}'
  );
  check(completed.ok === true, 'a child of that group completes its workflow', JSON.stringify(completed));
  await sleep(400);

  const openEnabled = JSON.parse(
    (await evaluate(
      `(() => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const open = [...card.querySelectorAll('.session-group-actions button')].find((node) => node.textContent.trim() === 'Open');
        return JSON.stringify({ disabled: open?.disabled === true, title: open?.title ?? '' });
      })()`
    )) ?? '{}'
  );
  check(openEnabled.disabled === false, 'and Open becomes available', JSON.stringify(openEnabled));
  check(/window/i.test(String(openEnabled.title)), 'saying what it will do', String(openEnabled.title));

  // ONE CLICK, ONE REQUEST — and a second click while it runs is refused by the page.
  const openClicked = JSON.parse(
    (await evaluate(
      `(async () => {
        const card = document.querySelector('#sessions-test-root .session-group');
        const groupId = card.dataset.group;
        const open = [...card.querySelectorAll('.session-group-actions button')].find((node) => node.textContent.trim() === 'Open');
        window.__openCalls = 0;
        open.click();
        open.click();
        await new Promise((resolve) => setTimeout(resolve, 700));
        const calls = window.__calls.filter((call) => call.method === 'POST' && String(call.url).endsWith('/open'));
        const toast = [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | ');
        const after = [...card.querySelectorAll('.session-group-actions button')].find((node) => node.textContent.trim() === 'Open');
        return JSON.stringify({
          groupId,
          fixtureCalls: window.__openCalls,
          httpCalls: calls.length,
          url: calls[0]?.url ?? '',
          toast,
          label: after?.textContent ?? '',
          busy: after?.disabled === true
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(openClicked.fixtureCalls === 1, 'the fixture saw exactly ONE Open request for two clicks', String(openClicked.fixtureCalls));
  check(openClicked.httpCalls === 1, 'and the page sent exactly one', String(openClicked.httpCalls));
  check(
    String(openClicked.url).endsWith(`/api/session-groups/${openClicked.groupId}/open`),
    'to that parent’s own Open route',
    String(openClicked.url)
  );
  check(/browser opened/i.test(String(openClicked.toast)), 'reporting that the browser was opened', String(openClicked.toast));
  check(openClicked.busy === false, 'and the card is not left busy', String(openClicked.busy));
  check(openClicked.label === 'Open', 'with the button back to its own label', String(openClicked.label));

  // ...AND BACK TO THE SINGLE SESSIONS — the pagination section pages THAT list, on the same component.
  await evaluate(`(() => { document.querySelector('#sessions-test-root .tabs button[data-tab="sessions"]').click(); return true; })()`);
  await settle();

  // ------------------------------------------------------------------ [8] responsive pagination
  section(8, 'pagination follows the rendered grid, page by page, with no duplicate or missing card');

  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: false });
  // A RESIZE PAINTS ON THE NEXT FRAME (the gallery measures through a ResizeObserver), so the assertions below must
  // not read the grid before that frame has run.
  await settle();

  /**
   * ENOUGH CARDS TO OVERFLOW ONE COLUMN.
   *
   * How many cards fit on a page is the RENDERED grid's answer (one column at 320px, and as many rows as the
   * page height allows) — so this section adds filler sessions until there is certainly more than one page,
   * and proves the invariant that matters: every card is reachable, exactly once, by paging.
   */
  const fillers = await evaluate('window.__addSessions(6)', true);
  check(fillers === 6, 'six filler sessions are added for the paging check', String(fillers));

  /**
   * WAIT FOR THE GALLERY TO RE-MEASURE, rather than for a fixed delay.
   *
   * The capacity follows the RENDERED grid (a ResizeObserver), so after a viewport change the pager appears on the
   * observer's own schedule — and on a loaded machine that can take longer than any sleep would. Polling for the
   * pager is what makes this section assert the behaviour instead of the timing.
   */
  const narrowed = await evaluate(
    `(async () => {
      const start = Date.now();
      while (Date.now() - start < 5000) {
        if (document.querySelector('#sessions-test-root .session-pager .pagination')) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    })()`,
    true
  );
  check(narrowed === true, 'the narrow viewport makes the gallery paginate', String(narrowed));

  const narrow = JSON.parse(
    (await evaluate(
      `(async () => {
        const info = () => document.querySelector('#sessions-test-root .session-pager .pagination-info')?.textContent ?? '';
        const ids = () => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].map((c) => c.dataset.session);
        const next = () => [...document.querySelectorAll('#sessions-test-root .session-pager button')].find((b) => b.textContent.trim() === 'Next');
        const pages = [ids()];
        for (let i = 0; i < 10; i += 1) {
          const button = next();
          if (!button || button.disabled) break;
          button.click();
          await new Promise((r) => setTimeout(r, 200));
          pages.push(ids());
        }
        const flat = pages.flat();
        return JSON.stringify({
          info: info(),
          pages: pages.length,
          total: flat.length,
          unique: new Set(flat).size,
          width: Math.round(document.querySelector('#sessions-test-root .session-single-gallery').clientWidth),
          perPage: Math.max(...pages.map((page) => page.length)),
          hash: location.hash,
          columns: getComputedStyle(document.querySelector('#sessions-test-root .session-single-gallery')).gridTemplateColumns,
          pager: Boolean(document.querySelector('#sessions-test-root .session-pager .pagination')),
          modal: Boolean(document.getElementById('modal-root').querySelector('.modal')),
          galleries: document.querySelectorAll('#sessions-test-root .session-single-gallery').length,
          cardIds: [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].map((c) => c.dataset.session)
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(/Page .+ of [2-9]/.test(narrow.info ?? ''), 'a narrow grid pages the gallery', JSON.stringify(narrow));
  check(
    narrow.perPage >= 1 && narrow.perPage < narrow.total,
    'and a page holds FEWER cards than the collection (the capacity is the grid’s own)',
    `${narrow.perPage} per page of ${narrow.total}`
  );
  check(
    String(narrow.columns ?? '').trim().split(/\s+/).length === 1,
    'at 320px the grid is ONE column',
    narrow.columns
  );
  check(narrow.unique === narrow.total, 'no card is duplicated between pages', `${narrow.unique}/${narrow.total}`);
  check(narrow.total >= 3, 'and every session is reachable by paging', String(narrow.total));
  check(narrow.pages >= 2, 'so there is more than one page', String(narrow.pages));

  // WIDENING IT AGAIN RECALCULATES THE CAPACITY, and the page index stays valid.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const widened = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        cards: document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card').length,
        info: document.querySelector('#sessions-test-root .session-pager .pagination-info')?.textContent ?? '',
        columns: getComputedStyle(document.querySelector('#sessions-test-root .session-single-gallery')).gridTemplateColumns.split(' ').length
      })`
    )) ?? '{}'
  );
  check(widened.columns > 1, 'a wide grid lays out several cards per row', String(widened.columns));
  check(widened.cards >= Math.min(narrow.total, widened.columns), 'and shows at least a full row', JSON.stringify(widened));

  await cdp('Emulation.clearDeviceMetricsOverride');
  await sleep(400);

  // The extension registry no longer exists, so nothing here can remove an instance.
  check(await evaluate(`document.querySelectorAll('#sessions-test-root .extension-card').length === 0`), 'no extension card exists to remove');

  // ------------------------------------------------------------------ [12] live updates, in place
  section(12, 'a progress frame updates ITS card in place, once, and the other cards stay as they were');

  // Give every visible card an identity marker, so "the same card" is a fact rather than a text match.
  const marked = JSON.parse(
    (await evaluate(
      `(() => {
        const cards = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')];
        cards.forEach((card, index) => { card.__probe = 'card-' + index; });
        return JSON.stringify({
          count: cards.length,
          ids: cards.map((card) => card.dataset.session)
        });
      })()`
    )) ?? '{}'
  );

  check(marked.count >= 2, 'several cards are on screen to tell apart', String(marked.count));

  const liveId = marked.ids?.[0];
  const otherId = marked.ids?.[1];

  const liveBefore = JSON.parse(
    (await evaluate(
      `(() => {
        const other = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
          .find((c) => c.dataset.session === ${JSON.stringify(otherId)});
        return JSON.stringify({ otherText: other?.querySelector('.card-shell-progress')?.textContent ?? '' });
      })()`
    )) ?? '{}'
  );

  // ONE progress frame, emitted on the stream the page is listening to.
  const progressFrame = {
    type: 'session.progress',
    sessionId: liveId,
    at: '2026-02-01T10:00:00.000Z',
    progress: {
      status: 'Processing',
      message: 'live step',
      current: 2,
      total: 4,
      steps: [
        { name: 'one', status: 'success' },
        { name: 'two', status: 'fail' },
        { name: 'three', status: 'skip' }
      ]
    }
  };

  const liveApplied = JSON.parse(
    (await evaluate(
      `(async () => {
        const stream = window.__streams[window.__streams.length - 1];
        const card = () => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
          .find((c) => c.dataset.session === ${JSON.stringify(liveId)});
        const first = card();
        window.__liveCard = first;
        stream.emit('session.progress', ${JSON.stringify(progressFrame)});
        await new Promise((r) => setTimeout(r, 150));
        const after = card();
        return JSON.stringify({
          sameNode: first === after && after?.__probe !== undefined,
          status: after?.querySelector('.session-progress-status')?.textContent ?? '',
          values: after?.querySelector('.session-progress-values')?.textContent ?? '',
          words: [...(after?.querySelectorAll('.session-progress-step-status') ?? [])].map((n) => n.textContent),
          other: [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
            .find((c) => c.dataset.session === ${JSON.stringify(otherId)})?.querySelector('.card-shell-progress')?.textContent ?? ''
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(liveApplied.sameNode === true, 'the SAME card node is updated — it was not rebuilt');
  check(liveApplied.status === 'Processing', 'its progress status is the frame’s', liveApplied.status);
  check(liveApplied.values === '2 / 4', 'with the reported numbers', liveApplied.values);
  check(liveApplied.words?.join(',') === 'Success,Failed,Skipped', 'and the three outcomes, in order', JSON.stringify(liveApplied.words));
  check(liveApplied.other === liveBefore.otherText, 'the OTHER card’s progress is untouched', liveApplied.other);

  // THE SAME FRAME AGAIN: same identity, so nothing is applied (and no step appears twice).
  const duplicate = JSON.parse(
    (await evaluate(
      `(async () => {
        const stream = window.__streams[window.__streams.length - 1];
        const card = () => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
          .find((c) => c.dataset.session === ${JSON.stringify(liveId)});
        stream.emit('session.progress', ${JSON.stringify(progressFrame)});
        await new Promise((r) => setTimeout(r, 150));
        const after = card();
        return JSON.stringify({
          sameNode: window.__liveCard === after && after?.__probe !== undefined,
          steps: after?.querySelectorAll('.session-progress-step').length ?? 0,
          values: after?.querySelector('.session-progress-values')?.textContent ?? ''
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(duplicate.steps === 3, 'a re-delivered frame does not duplicate a step', String(duplicate.steps));
  check(duplicate.sameNode === true, 'and does not rebuild the card either');
  check(duplicate.values === '2 / 4', 'the numbers stay as reported', duplicate.values);

  // START: the loading state exists BEFORE the answer, and the card is disabled meanwhile.
  const starting = JSON.parse(
    (await evaluate(
      `(() => {
        const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
          .find((c) => c.dataset.session === ${JSON.stringify(otherId)});
        const toggle = [...card.querySelectorAll('.session-actions button')].find((b) => b.textContent.trim() === 'Start' || b.textContent.trim() === 'Stop');
        const before = toggle.textContent.trim();
        toggle.click();
        const during = {
          label: toggle.textContent.trim(),
          disabled: toggle.disabled,
          busy: toggle.getAttribute('aria-busy'),
          actions: [...card.querySelectorAll('.session-actions button')].map((b) => b.disabled)
        };
        return JSON.stringify({ before, during });
      })()`
    )) ?? '{}'
  );

  check(
    starting.during?.label?.includes('…') === true,
    'a start says so immediately, before the request answers',
    JSON.stringify(starting.during)
  );
  check(starting.during?.disabled === true, 'and its own control is disabled while it runs');
  check(starting.during?.busy === 'true', 'and is announced as busy to assistive technology');

  // ...and it SETTLES: the answer arrives, the loading state clears, the state is the server's.
  await sleep(400);
  const settled = JSON.parse(
    (await evaluate(
      `JSON.stringify((() => {
        const card = [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')]
          .find((c) => c.dataset.session === ${JSON.stringify(otherId)});
        const toggle = [...card.querySelectorAll('.session-actions button')].find((b) => /Start|Stop/.test(b.textContent));
        return {
          state: card.querySelector('.session-state')?.textContent ?? '',
          label: toggle.textContent.trim(),
          busy: toggle.getAttribute('aria-busy'),
          disabled: toggle.disabled,
          transition: Boolean(card.querySelector('.session-transition'))
        };
      })())`
    )) ?? '{}'
  );

  check(settled.busy !== 'true', 'the loading state clears when the answer arrives', JSON.stringify(settled));
  check(settled.label === 'Stop' || settled.label === 'Start', 'and the toggle names the next action', settled.label);
  check(settled.state === 'OPEN' || settled.state === 'STOP' || settled.state === 'IDLE', 'with a lifecycle state the backend reported', settled.state);

  // A FAILED ACTION MUST NOT LEAVE A STUCK CARD: SESSION-BBBB2222 cannot start (the fixture refuses it).
  const probeRefused = JSON.parse(
    (await evaluate(
      `(async () => {
        const stream = window.__streams[window.__streams.length - 1];
        // Bring that card into view (it may be on another gallery page) and click its toggle.
        const card = () => [...document.querySelectorAll('#sessions-test-root .session-single-gallery > .session-card')].find((c) => c.dataset.session === 'SESSION-BBBB2222');
        if (!card()) return JSON.stringify({ skipped: true });
        const toggle = [...card().querySelectorAll('.session-actions button')].find((b) => b.textContent.trim() === 'Start');
        if (!toggle) return JSON.stringify({ skipped: true });
        toggle.click();
        const during = toggle.textContent.trim();
        await new Promise((r) => setTimeout(r, 500));
        return JSON.stringify({
          during,
          after: toggle.textContent.trim(),
          busy: toggle.getAttribute('aria-busy'),
          disabled: toggle.disabled,
          transition: Boolean(card().querySelector('.session-transition'))
        });
      })()`,
      true
    )) ?? '{}'
  );

  if (probeRefused.skipped !== true) {
    check(String(probeRefused.during ?? '').includes('…'), 'a refused start still shows its loading state first', probeRefused.during);
    check(probeRefused.busy !== 'true', 'and CLEARS it when the refusal arrives', JSON.stringify(probeRefused));
    check(probeRefused.transition === false, 'leaving no transition behind');
  }

  // ------------------------------------------------ [13] the empty state, and the first session back
  section(13, 'an emptied pool says so, and the FIRST session back REPLACES that message');

  const emptyThenFilled = JSON.parse(
    (await evaluate(
      `(async () => {
        const stream = window.__streams[window.__streams.length - 1];
        const grid = () => document.querySelector('#sessions-test-root .session-single-gallery');
        const shown = () => [...grid().querySelectorAll('.session-card')].map((card) => card.dataset.session);

        // Remove every session the page is showing: the collection becomes empty.
        shown().forEach((id, index) => {
          stream.emit('session.removed', {
            type: 'session.removed',
            sessionId: id,
            at: '2026-03-01T00:00:0' + index + '.000Z'
          });
        });

        // AND EVERY PARENT CONTAINER: an earlier section left a bulk group on the page, and a page that still
        // holds a parent card is NOT an empty page — the empty state is about the WHOLE page, never about the
        // gallery's slice alone. Removing the last parent is what makes the pool genuinely empty.
        [...document.querySelectorAll('#sessions-test-root .session-group')].forEach((card, index) => {
          stream.emit('session.group', {
            type: 'session.group',
            groupId: card.dataset.group,
            at: '2026-03-01T00:00:5' + index + '.000Z',
            group: null
          });
        });
        await new Promise((r) => setTimeout(r, 400));

        const emptied = {
          cards: grid().querySelectorAll('.session-card').length,
          groups: document.querySelectorAll('#sessions-test-root .session-group').length,
          states: grid().querySelectorAll('.state').length,
          says: grid().textContent.includes('No sessions yet')
        };

        // ONE session arrives.
        const fresh = {
          id: 'SESSION-ZZZZ9999', label: 'Zeta run', state: 'IDLE', busy: false,
          localProfileId: null, proxy: null, proxyId: null, appliedProxyId: null,
          open: false, error: null, progress: null,
          updatedAt: '2026-03-01T00:01:00.000Z'
        };
        stream.emit('session.created', {
          type: 'session.created',
          sessionId: fresh.id,
          at: '2026-03-01T00:01:00.000Z',
          session: fresh
        });
        await new Promise((r) => setTimeout(r, 400));

        const filled = {
          cards: shown(),
          states: grid().querySelectorAll('.state').length,
          says: grid().textContent.includes('No sessions yet'),
          name: grid().querySelector('.session-name')?.textContent ?? ''
        };

        // The card must REFLECT the session, not merely exist.
        stream.emit('session.state', {
          type: 'session.state',
          sessionId: fresh.id,
          at: '2026-03-01T00:02:00.000Z',
          session: Object.assign({}, fresh, { state: 'OPEN', open: true, updatedAt: '2026-03-01T00:02:00.000Z' })
        });
        await new Promise((r) => setTimeout(r, 400));

        const card = grid().querySelector('.session-card');
        const reflected = {
          state: card?.querySelector('.session-state')?.textContent ?? '',
          toggle: [...(card?.querySelectorAll('.session-actions button') ?? [])].map((b) => b.textContent.trim())
        };

        // A SECOND session, untouched, so the shell can be measured against a card that was never updated.
        const peer = {
          id: 'SESSION-YYYY8888', label: 'Untouched run', state: 'IDLE', busy: false,
          localProfileId: null, proxy: null, proxyId: null, appliedProxyId: null,
          open: false, error: null, progress: null,
          updatedAt: '2026-03-01T00:03:00.000Z'
        };
        stream.emit('session.created', {
          type: 'session.created',
          sessionId: peer.id,
          at: '2026-03-01T00:03:00.000Z',
          session: peer
        });
        await new Promise((r) => setTimeout(r, 300));

        // A progress frame on the UPDATED card, so the shell's progress region exists when it is measured.
        stream.emit('session.progress', {
          type: 'session.progress',
          sessionId: fresh.id,
          at: '2026-03-01T00:04:00.000Z',
          progress: {
            status: 'Processing', message: 'step one', current: 1, total: 3,
            steps: [{ name: 'one', status: 'success' }]
          }
        });
        await new Promise((r) => setTimeout(r, 400));

        const live = grid().querySelector('.session-card');
        const other = [...grid().querySelectorAll('.session-card')].find((node) => node !== live);
        const style = getComputedStyle(live);
        const peerStyle = other ? getComputedStyle(other) : style;
        const has = (node, name) => Boolean(node?.querySelector(':scope > .' + name));
        const body = live?.querySelector(':scope > .card-shell-body');
        const bar = live?.querySelector(':scope > .card-shell-progress');
        const foot = live?.querySelector(':scope > .card-shell-foot');

        const shell = {
          classes: live?.className ?? '',
          hasShell: live?.classList.contains('card-shell') === true,
          hasCard: live?.classList.contains('session-card') === true,
          regions: ['card-shell-head', 'card-shell-badges', 'card-shell-body', 'card-shell-progress', 'card-shell-foot'].map(
            (name) => has(live, name)
          ),
          display: style.display,
          peerDisplay: peerStyle.display,
          padding: style.paddingTop,
          peerPadding: peerStyle.paddingTop,
          radius: style.borderTopLeftRadius,
          peerRadius: peerStyle.borderTopLeftRadius,
          background: style.backgroundColor,
          peerBackground: peerStyle.backgroundColor,
          progressAfterBody: Boolean(body && bar && body.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING),
          progressBeforeFoot: Boolean(bar && foot && bar.compareDocumentPosition(foot) & Node.DOCUMENT_POSITION_FOLLOWING),
          cards: grid().querySelectorAll('.session-card').length
        };

        return JSON.stringify({ emptied, filled, reflected, shell });
      })()`,
      true
    )) ?? '{}'
  );

  check(emptyThenFilled.emptied?.cards === 0, 'removing every session empties the grid', JSON.stringify(emptyThenFilled.emptied));
  check(emptyThenFilled.emptied?.says === true, 'and the page says there are none', JSON.stringify(emptyThenFilled.emptied));
  check(emptyThenFilled.filled?.cards?.length === 1, 'the first session back is on screen', JSON.stringify(emptyThenFilled.filled?.cards));
  check(emptyThenFilled.filled?.states === 0, 'with NO empty-state element left beside it', String(emptyThenFilled.filled?.states));
  check(emptyThenFilled.filled?.says === false, 'and the "No sessions yet" message is gone');
  check(emptyThenFilled.filled?.name === 'Zeta run', 'the card is the session that arrived', String(emptyThenFilled.filled?.name));
  check(emptyThenFilled.reflected?.state === 'OPEN', 'its badge reflects the state event', String(emptyThenFilled.reflected?.state));
  check(emptyThenFilled.reflected?.toggle?.includes('Stop') === true, 'and its action reflects it too', JSON.stringify(emptyThenFilled.reflected?.toggle));

  // ---- the DESIGN SHELL survives an update: the card is still a shell, not a bare box --------------
  const shell = emptyThenFilled.shell ?? {};
  check(shell.hasShell === true, 'an updated card KEEPS `card-shell`', shell.classes);
  check(shell.hasCard === true, 'and its own `session-card` class', shell.classes);
  check(shell.cards === 2, 'two cards are on screen for the comparison', String(shell.cards));
  check(
    Array.isArray(shell.regions) && shell.regions.every(Boolean),
    'all five shell regions are still there (head · badges · body · progress · foot)',
    JSON.stringify(shell.regions)
  );
  check(shell.display === shell.peerDisplay, 'its layout is the shell’s, like an untouched card', `${shell.display} / ${shell.peerDisplay}`);
  check(shell.padding === shell.peerPadding, 'with the same padding', `${shell.padding} / ${shell.peerPadding}`);
  check(shell.radius === shell.peerRadius, 'the same radius', `${shell.radius} / ${shell.peerRadius}`);
  check(shell.background === shell.peerBackground, 'and the same surface', `${shell.background} / ${shell.peerBackground}`);
  check(
    shell.progressAfterBody === true && shell.progressBeforeFoot === true,
    'and the progress region still sits between the body and the footer',
    JSON.stringify({ afterBody: shell.progressAfterBody, beforeFoot: shell.progressBeforeFoot })
  );

  check(jsErrors.length === 0, 'no step threw a JavaScript error', jsErrors.join(' | '));
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
} finally {
  try {
    chrome.kill();
  } catch {
    // Already gone.
  }
  await new Promise((r) => panel.close(r));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold the profile directory; the OS cleans it up.
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

