/**
 * INTEGRATION, IN A REAL BROWSER: the AUTHENTICATED APPLICATION, not a page mounted by hand.
 *
 * THE POINT THIS TEST EXISTS FOR: the notification center must be started by `app.js` when the
 * shell authenticates, and must keep its SSE connection and sound path while the user is on
 * Dashboard/Account/Proxies. The older page test started the center itself, so it could not
 * prove the application-level lifecycle.
 *
 * REAL: Chrome, `index.html`, `app.js`, the auth controller, the router/nav, the global
 * notification center, and the SSE response from the test server.
 * STUBBED: the JSON API (a signed-in account) and `Audio` (records priming, blocked attempts and
 * audible plays). The SSE connection is real.
 *
 * Run with: node test/integration/notifications-shell.test.js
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
const PORT = 4633;
const DEBUG_PORT = 9363;
const LOCAL_URL = `http://127.0.0.1:${PORT}`;
const PROFILE_ID = 'PROF-NOTIFY-0001';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-notifications-shell-'));

const ACCOUNT = {
  state: 'signed_in',
  connection: 'connected',
  keyStatus: 'active',
  registered: true,
  lastCheckedAt: '2026-11-21T03:00:00.000Z',
  clientId: 'BLS-CLIENT-NOTIFY',
  keyExpires: '2030-01-01T00:00:00.000Z',
  profileId: PROFILE_ID,
  profileStatus: 'active',
  ownerStatus: 'active',
  lastError: null
};

const PRELUDE = `
  window.__test = {
    plays: [],
    attempts: 0,
    primed: 0,
    blocked: false,
    unread: 0,
    history: [{
      id: 'NTF-HISTORY', event: 'telegram', title: 'Stored history', message: 'Already in the inbox.',
      at: '2026-11-20T00:00:00.000Z', receivedAt: '2026-11-20T00:00:01.000Z',
      expiresAt: '2026-11-21T00:00:01.000Z', readAt: null
    }]
  };

  window.Audio = class {
    constructor(url) { this.url = url; this.preload = ''; this.muted = false; this.currentTime = 0; }
    play() {
      if (this.muted) { window.__test.primed += 1; return Promise.resolve(); }
      if (window.__test.blocked) {
        window.__test.attempts += 1;
        return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      }
      window.__test.plays.push(this.url);
      return Promise.resolve();
    }
    pause() {}
  };

  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);

    if (url.includes('/api/auth/refresh')) return json({ ok: true, account: ${JSON.stringify(ACCOUNT)} });
    if (url.includes('/api/auth')) return json({
      ok: true,
      savedKey: { saved: true, at: '2026-11-21T03:00:00.000Z', problem: null },
      account: ${JSON.stringify(ACCOUNT)}
    });

    if (url.includes('/api/status')) return json({
      ok: true, service: 'ify-local', version: '2.0.0', time: '2026-11-21T03:00:00.000Z',
      local: { url: '${LOCAL_URL}', host: '127.0.0.1' },
      mainServer: { url: 'https://main.example.test' },
      account: { state: 'signed_in', connection: 'connected', profileId: '${PROFILE_ID}', lastError: null },
      payload: { ready: true, payloadId: 'blsify@1.4.1' },
      sessions: { counts: { total: 0, open: 0 }, limits: {}, list: [] },
      proxy: { selected: null, total: 0, available: 0 },
      gmail: { configured: true, profiles: 1 }
    });

    if (url.includes('/api/notifications/unread')) return json({ ok: true, unread: window.__test.unread });
    if (url.includes('/api/notifications/read')) {
      window.__test.unread = 0;
      return json({ ok: true, read: window.__test.history.length, unread: 0 });
    }
    if (url.includes('/api/notifications')) return json({
      ok: true, ttlMs: 86400000, unread: window.__test.unread, notifications: window.__test.history
    });

    if (url.includes('/api/gmail/status')) return json({ ok: true, gmail: { configured: true, profiles: 1, connectedProfiles: 0, connected: false, email: null } });
    if (url.includes('/api/agency/oauth')) return json({ ok: true, agency: { configured: false, type: null, clientId: null, secretStored: false, problem: null } });
    if (url.includes('/api/sessions')) return json({ ok: true, counts: { total: 0, open: 0 }, runs: { counts: {}, list: [] }, sessions: [], limits: {} });
    if (url.includes('/api/payloads')) return json({ ok: true, status: { ready: true, payloadId: 'blsify@1.4.1' }, versions: [] });
    if (url.includes('/api/proxies')) return json({ ok: true, proxies: [], selected: null, owners: [], inUse: [] });

    return json({ ok: true });
  };
`;


const mediaDir = join(localRoot, 'src', 'media');
const indexPath = join(localRoot, 'public', 'index.html');
const indexHtml = readFileSync(indexPath, 'utf8');
const appScript = '<script type="module" src="/js/app.js"></script>';
const injectedIndex = indexHtml.replace(appScript, `<script>${PRELUDE}</script>\n    ${appScript}`);

/** The live SSE responses, controlled directly by this test process. */
const streams = new Set();
let streamOpens = 0;
let streamUnread = 0;

const server = createHttpServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? '/').split('?')[0]);

  if (path === '/api/notifications/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive'
    });
    res.flushHeaders?.();
    res.write('retry: 200\n\n');
    res.write('event: ready\ndata: {}\n\n');
    streams.add(res);
    streamOpens += 1;
    res.on('close', () => streams.delete(res));
    return;
  }

  if (path.startsWith('/media/')) {
    const file = join(mediaDir, path.slice('/media/'.length));
    if (!existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    const data = readFileSync(file);
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length, 'Accept-Ranges': 'none' });
    res.end(data);
    return;
  }

  if (path === '/' || path === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(injectedIndex);
    return;
  }

  const file = join(localRoot, 'public', path);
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
await new Promise((resolveIt) => server.listen(PORT, '127.0.0.1', resolveIt));

/** Sends one first-save notification to every open panel stream. */
function emit(notification) {
  streamUnread += 1;
  const frame = JSON.stringify({ type: 'notification.received', notification, unread: streamUnread });
  for (const stream of streams) stream.write(`event: notification.received\ndata: ${frame}\n\n`);
}

/** Drops every stream; the browser's EventSource reconnects on its own. */
function dropStreams() {
  for (const stream of streams) stream.end();
  streams.clear();
}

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


const note = (id, title, at) => ({
  id,
  event: 'telegram',
  title,
  message: `${title} message.`,
  at,
  receivedAt: at,
  expiresAt: '2026-11-22T00:00:00.000Z',
  readAt: null
});

let socket = null;

try {
  check(injectedIndex !== indexHtml, 'the test prelude is injected before app.js');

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

  const waitFor = async (label, predicate, timeoutMs = 10000) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (await predicate()) return true;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  const audio = () => evaluate(`({
    plays: window.__test.plays.length,
    last: window.__test.plays[window.__test.plays.length - 1] ?? '',
    attempts: window.__test.attempts,
    primed: window.__test.primed
  })`);

  const badge = () => evaluate(`(() => {
    const button = document.querySelector('#sidebar [data-path="/notifications"]');
    return {
      badge: button?.querySelector('.nav-badge')?.textContent ?? null,
      title: button?.title ?? ''
    };
  })()`);

  await waitFor('the authenticated shell', () =>
    evaluate(`document.getElementById('app')?.hidden === false && Boolean(document.querySelector('#sidebar [data-path="/dashboard"]'))`)
  );
  await waitFor('the application-level notification SSE', async () => streams.size >= 1);
  await sleep(400);


  section(1, 'app.js starts the notification stream once for the authenticated shell');

  const boot = await evaluate(`({
    hash: location.hash,
    shellVisible: document.getElementById('app')?.hidden === false,
    loginHidden: document.getElementById('login')?.hidden === true,
    plays: window.__test.plays.length,
    historyPlays: window.__test.plays.slice()
  })`);
  check(boot.shellVisible && boot.loginHidden, 'the authenticated shell is the visible application', JSON.stringify(boot));
  check(boot.hash !== '#/notifications', 'the test starts on a non-Notifications page', boot.hash);
  check(streams.size === 1 && streamOpens === 1, 'app.js opened exactly one notification SSE connection', `${streams.size}/${streamOpens}`);
  check(boot.plays === 0, 'the stored history at initial load plays NO sound', JSON.stringify(boot.historyPlays));

  section(2, 'a new notification is heard on Dashboard, once');

  emit(note('NTF-LIVE-ONE', 'Live on dashboard', '2026-11-21T04:00:00.000Z'));
  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  await sleep(250);

  const first = await audio();
  const firstBadge = await badge();
  check(first.plays === 1 && first.last.endsWith('/media/notification.mp3'), 'the sound plays on the Dashboard', JSON.stringify(first));
  check(firstBadge.badge === '1' && firstBadge.title === '1 unread notification', 'the unread badge follows independently', JSON.stringify(firstBadge));

  emit(note('NTF-LIVE-ONE', 'Live on dashboard', '2026-11-21T04:00:00.000Z'));
  await sleep(150);
  const duplicate = await audio();
  check(duplicate.plays === 1 && duplicate.attempts === 0, 'a duplicate id plays no second sound', JSON.stringify(duplicate));


  section(3, 'a reconnect is silent, and navigation keeps the listener');

  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  dropStreams();
  await waitFor('the browser to reconnect its SSE stream', async () => streams.size >= 1);
  await sleep(400);

  const reconnected = await audio();
  check(reconnected.plays === 1, 'reconnect restoration plays NO sound', JSON.stringify(reconnected));
  check(streamOpens >= 2, 'the stream reconnected by itself', String(streamOpens));

  await evaluate(`document.querySelector('#sidebar [data-path="/account"]')?.click(); true`);
  await waitFor('the Account route', () => evaluate(`location.hash === '#/account'`));
  await sleep(300);
  check(streams.size === 1, 'navigating to Account keeps the same live SSE connection', String(streams.size));

  emit(note('NTF-LIVE-TWO', 'Live on account', '2026-11-21T04:10:00.000Z'));
  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  await sleep(250);
  const accountAudio = await audio();
  check(accountAudio.plays === 2, 'the sound plays while on Account', JSON.stringify(accountAudio));

  await evaluate(`document.querySelector('#sidebar [data-path="/proxies"]')?.click(); true`);
  await waitFor('the Proxies route', () => evaluate(`location.hash === '#/proxies'`));
  await sleep(300);

  emit(note('NTF-LIVE-THREE', 'Live on proxies', '2026-11-21T04:20:00.000Z'));
  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  await sleep(250);
  const proxiesAudio = await audio();
  check(proxiesAudio.plays === 3, 'the sound still plays while on Proxies', JSON.stringify(proxiesAudio));
  check(streams.size === 1, 'and no page navigation opened a second stream', String(streams.size));


  section(4, 'a sound blocked AFTER priming is still drained by a later gesture');

  await evaluate(`(() => { window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; })()`);
  await sleep(150);
  const primed = await audio();
  check(primed.primed > 0 && primed.plays === 3, 'the first gesture primes without playing a sound', JSON.stringify(primed));

  await evaluate('window.__test.blocked = true; true');
  emit(note('NTF-BLOCKED-AFTER-PRIME', 'Blocked after priming', '2026-11-21T04:30:00.000Z'));
  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  await sleep(200);

  const blockedAfterPrime = await audio();
  check(
    blockedAfterPrime.attempts === 1 && blockedAfterPrime.plays === 3,
    'a later blocked notification is queued, not played or retried',
    JSON.stringify(blockedAfterPrime)
  );

  await evaluate(`(() => {
    window.__test.blocked = false;
    window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    return true;
  })()`);
  await sleep(200);

  const drained = await audio();
  check(
    drained.plays === 4 && drained.attempts === 1,
    'the next gesture plays the queued sound exactly once',
    JSON.stringify(drained)
  );

  emit(note('NTF-BLOCKED-AFTER-PRIME', 'Blocked after priming', '2026-11-21T04:30:00.000Z'));
  await sleep(150);
  const blockedDuplicate = await audio();
  check(blockedDuplicate.plays === 4, 'the queued id is not replayed', JSON.stringify(blockedDuplicate));

  emit(note('NTF-LIVE-AFTER-RECOVERY', 'After recovery', '2026-11-21T04:40:00.000Z'));
  await evaluate(`window.__test.unread = ${streamUnread}; true`);
  await sleep(200);
  const afterRecovery = await audio();
  check(afterRecovery.plays === 5, 'later notifications play normally', JSON.stringify(afterRecovery));

  section(5, 'sign-out removes the SSE connection and the gesture listeners');

  await evaluate(`document.getElementById('sign-out')?.click(); true`);
  await waitFor('the login screen after sign-out', () => evaluate(`document.getElementById('app')?.hidden === true`));
  await waitFor('the SSE connection to close on sign-out', async () => streams.size === 0, 5000);
  await sleep(300);

  const signedOut = await evaluate(`({
    shellHidden: document.getElementById('app')?.hidden === true,
    loginVisible: document.getElementById('login')?.hidden === false,
    plays: window.__test.plays.length,
    primed: window.__test.primed
  })`);
  check(signedOut.shellHidden && signedOut.loginVisible, 'the shell is closed after sign-out', JSON.stringify(signedOut));
  check(streams.size === 0, 'the notification SSE connection is closed', String(streams.size));

  emit(note('NTF-AFTER-LOGOUT', 'After logout', '2026-11-21T04:50:00.000Z'));
  await evaluate(`window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); true`);
  await sleep(200);
  const afterLogout = await evaluate('({ plays: window.__test.plays.length, primed: window.__test.primed })');
  check(afterLogout.plays === signedOut.plays, 'a notification after logout plays no sound', JSON.stringify(afterLogout));
  check(afterLogout.primed === signedOut.primed, 'the gesture listeners were removed on sign-out', JSON.stringify(afterLogout));
} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    await new Promise((resolveIt) => server.close(resolveIt));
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

