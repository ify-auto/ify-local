/**
 * INTEGRATION, IN A REAL BROWSER: the notifications center, sidebar and page.
 *
 * WHAT IS REAL: Chrome, `index.html`, the notification center, the nav, the page, the shared
 * card shell and the shared audio service. WHAT IS STUBBED: `fetch` (a mutable inbox),
 * `EventSource` (a controllable stream) and `Audio` (records muted priming, blocked attempts
 * and audible plays). Those are the browser APIs a page test cannot own.
 *
 * WHAT IT PROVES:
 *   - the sidebar shows the unread count and a matching tooltip, and hides the badge at zero;
 *   - a notification plays its sound while NO notifications page is open;
 *   - a duplicate id adds no sound and no card;
 *   - blocked autoplay is queued, primed on the first gesture and played ONCE;
 *   - the initial inbox render and a reconnect are silent;
 *   - a live arrival patches one card, not the page;
 *   - a notification that carries data offers View data and shows it verbatim in the modal;
 *   - a notification without data renders normally and offers no data view;
 *   - one Remove removes one card; a failed remove keeps it;
 *   - Clear all confirms, empties the inbox, and a re-render stays empty;
 *   - the grid is multi-column and does not overflow.
 *
 * Run with: node test/integration/notifications-page.test.js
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
const sleep = (ms) => new Promise((resolveIt) => setTimeout(resolveIt, ms));

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = resolve(here, '..', '..');
const PORT = 4632;
const DEBUG_PORT = 9362;
const LOCAL_URL = `http://127.0.0.1:${PORT}`;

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-notifications-page-'));

const panel = createHttpServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? '/').split('?')[0]);
  const file = path === '/' ? join(localRoot, 'public', 'index.html') : join(localRoot, 'public', path);
  if (!file.startsWith(join(localRoot, 'public')) || !existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  const type = file.endsWith('.js')
    ? 'text/javascript'
    : file.endsWith('.css')
      ? 'text/css'
      : file.endsWith('.jpg')
        ? 'image/jpeg'
        : 'text/html';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
  res.end(readFileSync(file));
});
await new Promise((resolveIt) => panel.listen(PORT, '127.0.0.1', resolveIt));

const chrome = spawn(
  chromePath,
  [
    `--user-data-dir=${join(scratch, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // THE WINDOW IS NOT ALWAYS IN FRONT: without these, Chrome treats an occluded window as hidden — no
    // animation frames, throttled timers — and a paint this suite is waiting for never happens.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

const FIXTURES = `
  window.__inbox = [{
    id: 'NTF-ONE',
    event: 'telegram',
    title: 'First notification',
    message: 'The first message.',
    at: '2026-11-21T00:00:00.000Z',
    receivedAt: '2026-11-21T00:00:01.000Z',
    expiresAt: '2026-11-22T00:00:01.000Z',
    readAt: null,
    data: { note: 'first', nested: { step: 1, tags: ['alpha', 'beta'] } }
  }];
  window.__unread = 1;
  window.__plays = [];
  window.__attempts = 0;
  window.__primed = 0;
  window.__blocked = false;
  window.__failDelete = false;

  window.Audio = class {
    constructor(url) { this.url = url; this.preload = ''; this.muted = false; this.currentTime = 0; }
    play() {
      // The audio service primes by playing MUTED; that is not a notification sound.
      if (this.muted) { window.__primed += 1; return Promise.resolve(); }
      if (window.__blocked) {
        window.__attempts += 1;
        return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      }
      window.__plays.push(this.url);
      return Promise.resolve();
    }
    pause() {}
  };

  window.EventSource = class {
    constructor(url) { this.url = url; this.listeners = new Map(); this.closed = false; window.__es = this; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    close() { this.closed = true; }
    emit(type, payload) {
      if (type === 'notification.received' && payload?.notification) {
        if (!window.__inbox.some((entry) => entry.id === payload.notification.id)) {
          window.__inbox.push(payload.notification);
        }
        window.__unread = Number(payload.unread ?? window.__unread);
      }
      for (const fn of this.listeners.get(type) ?? []) fn({ type, data: JSON.stringify(payload) });
    }
  };

  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();

    if (url.includes('/api/notifications/unread')) return json({ ok: true, unread: window.__unread });

    if (url.includes('/api/notifications/read')) {
      window.__unread = 0;
      for (const entry of window.__inbox) entry.readAt = '2026-11-21T03:00:00.000Z';
      return json({ ok: true, read: window.__inbox.length, unread: 0 });
    }

    if (method === 'DELETE' && /\\/api\\/notifications\\/[^/]+$/.test(url)) {
      if (window.__failDelete) {
        return json({ ok: false, error: 'internal_error', message: 'the request could not be served' }, 500);
      }
      const id = decodeURIComponent(url.split('/').pop());
      const before = window.__inbox.length;
      window.__inbox = window.__inbox.filter((entry) => entry.id !== id);
      if (window.__inbox.length === before) return json({ ok: false, error: 'notification_not_found' }, 404);
      window.__unread = window.__inbox.filter((entry) => !entry.readAt).length;
      return json({ ok: true, removed: true, unread: window.__unread });
    }

    if (method === 'DELETE' && /\\/api\\/notifications\\/?$/.test(url)) {
      const removed = window.__inbox.length;
      window.__inbox = [];
      window.__unread = 0;
      return json({ ok: true, removed, unread: 0 });
    }

    if (url.includes('/api/notifications')) {
      const notifications = [...window.__inbox].sort(
        (a, b) => String(b.at).localeCompare(String(a.at)) || String(b.receivedAt).localeCompare(String(a.receivedAt))
      );
      return json({ ok: true, ttlMs: 86400000, unread: window.__unread, notifications });
    }

    return json({ ok: true });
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

  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(`${LOCAL_URL}/index.html`)}`, {
    method: 'PUT'
  }).catch(() => null);
  await sleep(1500);

  const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json());
  const page = targets.find((entry) => entry.type === 'page' && String(entry.url).startsWith(LOCAL_URL));
  if (!page) throw new Error('the panel page did not open');

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    socket.addEventListener('open', res, { once: true });
    socket.addEventListener('error', rej, { once: true });
  });

  let nextId = 900;
  const command = (method, params = {}) =>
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
      setTimeout(() => rej(new Error(`${method} timed out`)), 20000);
    });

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

  await command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(FIXTURES);

  // The shell starts the center on authentication; this page test starts it directly so the
  // sound and the badge exist before the Notifications page is ever rendered.
  await evaluate(
    `(async () => {
      const center = await import('/js/core/notifications.js');
      window.__center = center;
      center.start();
      const nav = await import('/js/components/nav.js');
      nav.mountNav();
      return true;
    })()`,
    true
  );
  await sleep(150);
  await evaluate('window.__es.emit("open", {}); true');
  await sleep(80);

  const navBadge = () =>
    evaluate(`(() => {
      const button = document.querySelector('#sidebar [data-path="/notifications"]');
      return {
        badge: button?.querySelector('.nav-badge')?.textContent ?? null,
        title: button?.title ?? '',
        aria: button?.getAttribute('aria-label') ?? ''
      };
    })()`);

  const audioState = () =>
    evaluate(`({ plays: window.__plays.length, last: window.__plays[window.__plays.length - 1] ?? '', attempts: window.__attempts })`);

  section(1, 'the sidebar shows the unread count and its tooltip');

  const initialNav = await navBadge();
  check(initialNav.badge === '1', 'the sidebar shows the unread count', JSON.stringify(initialNav));
  check(initialNav.title === '1 unread notification', 'the tooltip states one unread notification', initialNav.title);
  check(initialNav.aria === 'Notifications, 1 unread', 'and the control names the count for assistive tech', initialNav.aria);

  section(2, 'a notification is heard while another page is open, once');

  await evaluate(`(() => {
    window.__es.emit('notification.received', {
      type: 'notification.received',
      unread: 2,
      notification: {
        id: 'NTF-TWO', event: 'telegram', title: 'Second notification', message: 'The second message.',
        at: '2026-11-21T01:00:00.000Z', receivedAt: '2026-11-21T01:00:01.000Z',
        expiresAt: '2026-11-22T01:00:01.000Z', readAt: null
      }
    });
    return true;
  })()`);
  await sleep(100);

  const afterReceipt = await navBadge();
  const heard = await audioState();
  check(afterReceipt.badge === '2', 'the badge follows the new unread total', JSON.stringify(afterReceipt));
  check(afterReceipt.title === '2 unread notifications', 'and so does the tooltip', afterReceipt.title);
  check(heard.plays === 1 && heard.last.endsWith('/media/notification.mp3'), 'the notification sound plays with NO notifications page open', JSON.stringify(heard));

  await evaluate(`(() => {
    window.__es.emit('notification.received', {
      type: 'notification.received',
      unread: 2,
      notification: {
        id: 'NTF-TWO', event: 'telegram', title: 'Second notification', message: 'The second message.',
        at: '2026-11-21T01:00:00.000Z', receivedAt: '2026-11-21T01:00:01.000Z',
        expiresAt: '2026-11-22T01:00:01.000Z', readAt: null
      }
    });
    return true;
  })()`);
  await sleep(80);

  const duplicate = await audioState();
  check(duplicate.plays === 1 && duplicate.attempts === 0, 'a duplicate id plays no second sound', JSON.stringify(duplicate));

  // A reconnect is a silent count re-read, never a replay.
  await evaluate('window.__es.emit("open", {}); true');
  await sleep(100);
  const reconnected = await audioState();
  check(reconnected.plays === 1, 'a reconnect plays no sound', JSON.stringify(reconnected));


  section(3, 'blocked autoplay is queued until the first gesture, then played once');

  await evaluate('window.__blocked = true; true');
  await evaluate(`(() => {
    window.__es.emit('notification.received', {
      type: 'notification.received',
      unread: 3,
      notification: {
        id: 'NTF-THREE', event: 'telegram', title: 'Third notification', message: 'The third message.',
        at: '2026-11-21T02:00:00.000Z', receivedAt: '2026-11-21T02:00:01.000Z',
        expiresAt: '2026-11-22T02:00:01.000Z', readAt: null
      }
    });
    return true;
  })()`);
  await sleep(100);

  const blocked = await audioState();
  check(blocked.plays === 1 && blocked.attempts === 1, 'a blocked sound is queued, not played or retried', JSON.stringify(blocked));

  await evaluate(`(() => {
    window.__blocked = false;
    window.dispatchEvent(new Event('pointerdown'));
    return true;
  })()`);
  await sleep(150);

  const unlocked = await evaluate(`({
    plays: window.__plays.length,
    attempts: window.__attempts,
    primed: window.__primed
  })`);
  check(unlocked.plays === 2 && unlocked.attempts === 1, 'the first gesture plays the one queued sound', JSON.stringify(unlocked));
  check(unlocked.primed === 0, 'it does not prime the same element first, which could pause the sound', JSON.stringify(unlocked));

  await evaluate(`(() => {
    window.__es.emit('notification.received', {
      type: 'notification.received',
      unread: 3,
      notification: {
        id: 'NTF-THREE', event: 'telegram', title: 'Third notification', message: 'The third message.',
        at: '2026-11-21T02:00:00.000Z', receivedAt: '2026-11-21T02:00:01.000Z',
        expiresAt: '2026-11-22T02:00:01.000Z', readAt: null
      }
    });
    return true;
  })()`);
  await sleep(80);
  const afterUnlockDuplicate = await audioState();
  check(afterUnlockDuplicate.plays === 2 && afterUnlockDuplicate.attempts === 1, 'the queued id is not replayed', JSON.stringify(afterUnlockDuplicate));

  const unreadBeforePage = await navBadge();
  check(unreadBeforePage.badge === '3', 'three notifications are unread before the page opens', JSON.stringify(unreadBeforePage));


  section(4, 'the page renders the inbox silently, marks it read, and uses a multi-column grid');

  await evaluate(
    `(async () => {
      document.getElementById('notif-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'notif-test-root';
      document.body.append(root);
      const module = await import('/js/pages/notifications.js');
      await module.default.render(root);
      window.__root = root;
      window.__firstCard = root.querySelector('.notification-card');
      window.__pageHeader = root.querySelector('.page-header');
      window.__panel = root.querySelector('.panel');
      window.__grid = root.querySelector('.notification-grid');
      return true;
    })()`,
    true
  );
  await sleep(200);

  const rendered = await evaluate(`(() => {
    const root = window.__root;
    const cards = [...root.querySelectorAll('.notification-card')];
    const grid = root.querySelector('.notification-grid');
    const style = getComputedStyle(grid);
    return {
      cards: cards.length,
      firstId: cards[0]?.dataset.id ?? '',
      shell: Boolean(cards[0]?.classList.contains('card-shell')),
      head: Boolean(cards[0]?.querySelector('.card-shell-head')),
      body: Boolean(cards[0]?.querySelector('.card-shell-body')),
      title: cards[0]?.querySelector('.card-title')?.textContent ?? '',
      text: cards[0]?.textContent ?? '',
      plays: window.__plays.length,
      display: style.display,
      columns: style.gridTemplateColumns.split(' ').filter(Boolean).length,
      overflow: grid.scrollWidth - grid.clientWidth,
      badge: document.querySelector('#sidebar [data-path="/notifications"] .nav-badge')?.textContent ?? null,
      tooltip: document.querySelector('#sidebar [data-path="/notifications"]')?.title ?? ''
    };
  })()`);

  check(rendered.cards === 3, 'the persisted inbox renders three cards', String(rendered.cards));
  check(rendered.firstId === 'NTF-THREE', 'newest first', rendered.firstId);
  check(rendered.shell && rendered.head && rendered.body, 'every notification uses the shared card shell');
  check(rendered.title === 'Third notification', 'the title is in the shell heading', rendered.title);
  check(
    rendered.text.includes('The third message.') && rendered.text.includes('2026-11-21 02:00:00 UTC'),
    'the message and timestamp are in the shell body',
    rendered.text
  );
  check(rendered.plays === 2, 'the initial inbox render plays NO sound', String(rendered.plays));
  check(rendered.display === 'grid' && rendered.columns >= 2, 'the inbox is a multi-column grid', JSON.stringify(rendered));
  check(rendered.overflow <= 1, 'the grid has no horizontal overflow', String(rendered.overflow));

  section(5, 'a notification with data offers a modal that shows it verbatim; one without data does not');

  const actionLabels = (id) =>
    evaluate(`(() => {
      const card = window.__root.querySelector('.notification-card[data-id="${id}"]');
      return [...(card?.querySelectorAll('.record-actions button') ?? [])].map((button) => button.textContent);
    })()`);

  const withDataActions = await actionLabels('NTF-ONE');
  check(withDataActions.includes('View data'), 'a notification that carries data offers View data', JSON.stringify(withDataActions));
  check(withDataActions.includes('Remove'), 'and it still offers Remove', JSON.stringify(withDataActions));

  const withoutDataActions = await actionLabels('NTF-THREE');
  check(
    !withoutDataActions.includes('View data'),
    'a notification without data offers no data view',
    JSON.stringify(withoutDataActions)
  );
  check(
    withoutDataActions.includes('Remove'),
    'a notification without data is displayed normally with its Remove action',
    JSON.stringify(withoutDataActions)
  );

  await evaluate(`(() => {
    const card = window.__root.querySelector('.notification-card[data-id="NTF-ONE"]');
    [...card.querySelectorAll('.record-actions button')].find((button) => button.textContent === 'View data')?.click();
    return true;
  })()`);
  await sleep(100);

  const expectedData = JSON.stringify({ note: 'first', nested: { step: 1, tags: ['alpha', 'beta'] } }, null, 2);

  const dataModal = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      title: root.querySelector('.modal-title')?.textContent ?? '',
      text: root.textContent ?? '',
      code: root.querySelector('.code-block')?.textContent ?? '',
      close: [...root.querySelectorAll('button')].some((button) => button.textContent === 'Close')
    };
  })()`);

  check(dataModal.title === 'Notification data', 'View data opens the notification data modal', dataModal.title);
  check(dataModal.text.includes('First notification'), 'the modal names the notification it belongs to', dataModal.text);
  check(dataModal.code === expectedData, 'the modal shows the received object unchanged', dataModal.code);
  check(dataModal.close, 'the modal offers a clear Close action');

  await evaluate(`(() => {
    [...document.querySelectorAll('#modal-root button')].find((button) => button.textContent === 'Close')?.click();
    return true;
  })()`);
  // THE MODAL LEAVES OVER A SHORT ANIMATED EXIT (`core/motion.js`), so the layer is out of the stack at once but
  // its surface is still on screen for a moment. POLL for the DOM to settle instead of guessing a duration.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const open = await evaluate(`(document.getElementById('modal-root').textContent ?? '').length > 0`);
    if (!open) break;
    await sleep(50);
  }

  const closed = await evaluate(`document.getElementById('modal-root').textContent ?? ''`);
  check(closed === '', 'the data modal closes', closed);

  const stillNoModal = await evaluate(`({
    view: document.querySelectorAll('#modal-root .code-block').length,
    cards: window.__root.querySelectorAll('.notification-card').length
  })`);
  check(stillNoModal.view === 0 && stillNoModal.cards === 3, 'closing the modal changes no card and opens nothing else', JSON.stringify(stillNoModal));

  await command('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await sleep(120);
  const narrow = await evaluate(`(() => {
    const grid = window.__root.querySelector('.notification-grid');
    const style = getComputedStyle(grid);
    return {
      columns: style.gridTemplateColumns.split(' ').filter(Boolean).length,
      overflow: grid.scrollWidth - grid.clientWidth
    };
  })()`);
  check(narrow.columns === 1 && narrow.overflow <= 1, 'a narrow layout uses one column without overflow', JSON.stringify(narrow));

  await command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await sleep(120);

  check(rendered.badge === null && rendered.tooltip === 'No unread notifications', 'displaying the page marks it read and hides the badge', JSON.stringify(rendered));

  section(6, 'a live notification patches one card and the existing page stays');

  await evaluate(`(() => {
    window.__es.emit('notification.received', {
      type: 'notification.received',
      unread: 1,
      notification: {
        id: 'NTF-FOUR', event: 'telegram', title: 'Fourth notification', message: 'The fourth message.',
        at: '2026-11-21T03:00:00.000Z', receivedAt: '2026-11-21T03:00:01.000Z',
        expiresAt: '2026-11-22T03:00:01.000Z', readAt: null
      }
    });
    return true;
  })()`);
  await sleep(150);

  const live = await evaluate(`(() => {
    const root = window.__root;
    const cards = [...root.querySelectorAll('.notification-card')];
    return {
      cards: cards.length,
      firstId: cards[0]?.dataset.id ?? '',
      oldCardKept: cards[1] === window.__firstCard,
      headerKept: root.querySelector('.page-header') === window.__pageHeader,
      panelKept: root.querySelector('.panel') === window.__panel,
      gridKept: root.querySelector('.notification-grid') === window.__grid,
      plays: window.__plays.length,
      badge: document.querySelector('#sidebar [data-path="/notifications"] .nav-badge')?.textContent ?? null,
      tooltip: document.querySelector('#sidebar [data-path="/notifications"]')?.title ?? ''
    };
  })()`);

  check(live.cards === 4 && live.firstId === 'NTF-FOUR', 'one new first card is inserted', JSON.stringify(live));
  check(live.oldCardKept && live.headerKept && live.panelKept && live.gridKept, 'no existing card, header, panel or grid is rebuilt', JSON.stringify(live));
  check(live.plays === 3, 'the live arrival played its one sound', JSON.stringify(live));
  check(live.badge === null && live.tooltip === 'No unread notifications', 'the visible page marked the new card read', JSON.stringify(live));


  section(7, 'one Remove removes one notification; a failure keeps it');

  await evaluate(`(() => {
    const first = document.querySelector('#notif-test-root .notification-card');
    first?.querySelector('.record-actions button')?.click();
    return true;
  })()`);
  await sleep(150);

  const removed = await evaluate(`(() => {
    const root = window.__root;
    const cards = [...root.querySelectorAll('.notification-card')];
    return {
      cards: cards.length,
      firstId: cards[0]?.dataset.id ?? '',
      gone: !window.__inbox.some((entry) => entry.id === 'NTF-FOUR'),
      plays: window.__plays.length
    };
  })()`);
  check(removed.cards === 3 && removed.firstId === 'NTF-THREE' && removed.gone, 'Remove deletes exactly one card and its stored entry', JSON.stringify(removed));
  check(removed.plays === 3, 'removing a notification plays no sound', String(removed.plays));

  await evaluate('window.__failDelete = true; true');
  await evaluate(`(() => {
    document.querySelector('#notif-test-root .notification-card .record-actions button')?.click();
    return true;
  })()`);
  await sleep(150);

  const failedRemove = await evaluate(`(() => {
    const root = window.__root;
    return {
      cards: root.querySelectorAll('.notification-card').length,
      kept: window.__inbox.some((entry) => entry.id === 'NTF-THREE'),
      toast: document.getElementById('toasts')?.textContent ?? ''
    };
  })()`);
  check(failedRemove.cards === 3 && failedRemove.kept, 'a failed Remove leaves the card and the stored entry', JSON.stringify(failedRemove));
  check(failedRemove.toast.includes('Remove notification failed'), 'the failure is reported to the user', failedRemove.toast);
  await evaluate('window.__failDelete = false; true');

  section(8, 'Clear all confirms, empties the inbox, and stays empty after a refresh');

  const playsBeforeClear = await evaluate('window.__plays.length');

  await evaluate(`(() => {
    const clear = [...document.querySelectorAll('#notif-test-root .page-actions button')]
      .find((button) => button.textContent === 'Clear notifications');
    clear?.click();
    return true;
  })()`);
  await sleep(80);

  const confirmShown = await evaluate(`(() => {
    const modal = document.getElementById('modal-root');
    return {
      text: modal?.textContent ?? '',
      hasConfirm: [...modal.querySelectorAll('button')].some((button) => button.textContent === 'Clear all')
    };
  })()`);
  check(confirmShown.text.includes('Clear notifications') && confirmShown.hasConfirm, 'Clear all asks for confirmation', JSON.stringify(confirmShown));

  await evaluate(`(() => {
    const confirm = [...document.querySelectorAll('#modal-root button')]
      .find((button) => button.textContent === 'Clear all');
    confirm?.click();
    return true;
  })()`);
  await sleep(200);

  const cleared = await evaluate(`(() => {
    const root = window.__root;
    return {
      cards: root.querySelectorAll('.notification-card').length,
      empty: root.textContent.includes('No notifications'),
      stored: window.__inbox.length,
      unread: window.__unread,
      badge: document.querySelector('#sidebar [data-path="/notifications"] .nav-badge')?.textContent ?? null,
      tooltip: document.querySelector('#sidebar [data-path="/notifications"]')?.title ?? '',
      plays: window.__plays.length
    };
  })()`);
  check(cleared.cards === 0 && cleared.empty, 'the grid is empty after Clear all', JSON.stringify(cleared));
  check(cleared.stored === 0 && cleared.unread === 0, 'the stored inbox and unread count are cleared', JSON.stringify(cleared));
  check(cleared.badge === null && cleared.tooltip === 'No unread notifications', 'the sidebar is unread-free', JSON.stringify(cleared));
  check(cleared.plays === playsBeforeClear, 'clearing plays no sound', `${cleared.plays} vs ${playsBeforeClear}`);

  // A fresh render reads the same (now empty) server inbox: the removal persisted, and no
  // stored card ever produces a sound.
  await evaluate(
    `(async () => {
      document.getElementById('notif-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'notif-test-root';
      document.body.append(root);
      const module = await import('/js/pages/notifications.js');
      await module.default.render(root);
      window.__root = root;
      return true;
    })()`,
    true
  );
  await sleep(150);

  const refreshed = await evaluate(`(() => ({
    cards: window.__root.querySelectorAll('.notification-card').length,
    empty: window.__root.textContent.includes('No notifications'),
    plays: window.__plays.length,
    tooltip: document.querySelector('#sidebar [data-path="/notifications"]')?.title ?? ''
  }))()`);
  check(refreshed.cards === 0 && refreshed.empty, 'the cleared inbox does not reappear after a refresh', JSON.stringify(refreshed));
  check(refreshed.plays === playsBeforeClear, 'the refresh plays no sound', String(refreshed.plays));
  check(refreshed.tooltip === 'No unread notifications', 'and stays unread-free', refreshed.tooltip);
} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    await new Promise((resolveIt) => panel.close(resolveIt));
  } catch {
    // Already closed.
  }
  chrome.kill();
  await new Promise((resolveIt) => {
    chrome.once('exit', resolveIt);
    setTimeout(resolveIt, 2000);
  });
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Chrome may still hold a profile file on Windows; the temporary directory is harmless.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

