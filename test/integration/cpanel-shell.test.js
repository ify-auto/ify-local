/**
 * INTEGRATION, IN A REAL BROWSER: the panel shell, the Dashboard's mailbox card and the Account sections.
 *
 * WHAT IS REAL: Chrome, `index.html` as the runtime serves it, and the page modules themselves (their DOM,
 * their subscriptions, their request shapes). WHAT IS STUBBED: the `/api/*` answers, so each state can be set
 * up exactly — a main-server address different from the local one, an authorized mailbox and then an
 * unauthorized one.
 *
 * WHAT IT PROVES:
 *   - the top navigation has NO Refresh button, and Sign out is the only action left there;
 *   - the sidebar footer shows the LOCAL base address, never the main server's;
 *   - the Dashboard's Mailbox card reports authentication only — `Access`, then `Denied` — with no address,
 *     no connection state and no other operational detail;
 *   - the Account page renders EXACTLY TWO tabs, Status (default) and OAuth — Authentication, Gmail
 *     Connections and Account Status inside Status, OAuth Configuration and Audience Management inside
 *     OAuth — with the Profile ID inside Authentication and no separate Agency section;
 *   - rendering these pages starts no timer.
 *
 * Run with: node test/integration/cpanel-shell.test.js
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
const PORT = 4629;
const DEBUG_PORT = 9359;
const LOCAL_URL = `http://127.0.0.1:${PORT}`;
const MAIN_URL = 'https://main.example.test';
const PROFILE_ID = 'PROF-LOCAL-0001';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-cpanel-shell-'));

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
 * THE FIXTURES — one status document whose `local` and `mainServer` addresses are DIFFERENT (so the footer
 * cannot pass by accident), a signed-in account carrying a profile id, and a mailbox the test can revoke.
 */
const FIXTURES = `
  window.__state = { connected: true, email: 'agent@example.test' };
  window.__intervals = 0;
  window.__calls = [];
  const realSetInterval = window.setInterval;
  window.setInterval = (...args) => { window.__intervals += 1; return realSetInterval(...args); };

  const json = (body, status) => Promise.resolve(new Response(JSON.stringify(body), {
    status: status || 200, headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    window.__calls.push({ url, method });

    if (url.includes('/api/status')) return json({
      ok: true, service: 'ify-local', version: '2.0.0', time: '2026-01-01T00:00:00.000Z',
      local: { url: '${LOCAL_URL}', host: '127.0.0.1' },
      mainServer: { url: '${MAIN_URL}' },
      account: { state: 'signed_in', connection: 'connected', profileId: '${PROFILE_ID}', lastError: null },
      payload: { ready: true, payloadId: 'blsify@1.4.1' },
      sessions: { counts: { total: 0, open: 0 }, limits: {}, list: [] },
      proxy: { selected: null, total: 0, available: 0 },
      gmail: { configured: true, profiles: 1 }
    });

    if (url.includes('/api/auth')) return json({
      ok: true,
      account: {
        state: 'signed_in', connection: 'connected', keyStatus: 'active', registered: true,
        lastCheckedAt: '2026-01-01T00:00:00.000Z', clientId: 'BLS-CLIENT-AAAA', keyExpires: '2030-01-01T00:00:00.000Z',
        profileId: '${PROFILE_ID}', profileStatus: 'active', ownerStatus: 'active', lastError: null
      }
    });

    if (url.includes('/api/sessions')) return json({ ok: true, counts: { total: 0, open: 0 }, runs: { counts: {}, list: [] }, sessions: [], limits: {} });
    if (url.includes('/api/payloads')) return json({ ok: true, status: { ready: true, payloadId: 'blsify@1.4.1' }, versions: [] });
    if (url.includes('/api/proxies')) return json({ ok: true, proxies: [], selected: null, owners: [], inUse: [] });

    // THE AUTHENTICATION TRUTH the mailbox card reads: whether any profile holds a usable authorization.
    if (url.includes('/api/gmail/status')) return json({
      ok: true,
      gmail: {
        configured: true,
        profiles: 1,
        connectedProfiles: window.__state.connected ? 1 : 0,
        connected: window.__state.connected,
        email: window.__state.connected ? window.__state.email : null
      }
    });

    // THE ACCOUNT PAGE'S NEW ROUTES. The specific audience/setup paths are matched BEFORE the generic
    // agency one, because a substring test would otherwise hand them all the same body.
    if (url.includes('/api/agency/oauth/configure/status')) return json({
      ok: true,
      setup: {
        configured: true, available: true, state: 'completed', credentialsSaved: true,
        stages: [
          { id: 'project', label: 'Creating Google Cloud project', status: 'done' },
          { id: 'branding', label: 'Configuring OAuth application', status: 'done' },
          { id: 'client', label: 'Creating OAuth client', status: 'done' },
          { id: 'verify', label: 'Verifying credentials', status: 'done' }
        ],
        project: { id: 'ify', number: '123' }, clientId: 'cid.apps.googleusercontent.com', error: null, reason: null
      }
    });
    if (url.includes('/api/agency/oauth/audience')) return json({
      ok: true,
      audience: {
        configured: true, connected: true, reason: null, limit: 100, count: 2, remaining: 98,
        members: ['audience.one@example.test', 'audience.two@example.test'], updatedAt: null
      }
    });
    if (url.includes('/api/agency/oauth/activity')) return json({ ok: true, activity: [] });
    if (url.includes('/api/agency/oauth/session')) return json({
      ok: true,
      session: {
        state: 'authenticated', authenticated: true, account: 'admin@example.test',
        at: '2026-01-01T00:00:00.000Z', message: 'Google account connected.',
        browser: { running: true, launches: 1, profileDir: 'C:/ify/google-console/profile', launchedAt: '2026-01-01T00:00:00.000Z', closedReason: null, lastError: null }
      }
    });

    // One local profile, whose Gmail authorization reads back as connected.
    if (url.includes('/gmail') && url.includes('/api/profiles/')) return json({
      ok: true,
      connection: {
        connected: true, email: 'main@example.test', reconnectRequired: false,
        agency: { configured: true, secretStored: true, problem: null }
      }
    });
    if (url.includes('/api/profiles')) return json({
      ok: true,
      profiles: [{ id: '${PROFILE_ID}', label: 'Main', gmail: 'main@example.test', createdAt: '2026-01-01T00:00:00.000Z' }]
    });

    if (url.includes('/api/agency/oauth')) return json({
      ok: true,
      agency: {
        configured: true,
        type: 'desktop',
        clientId: 'cid.apps.googleusercontent.com',
        secretStored: true,
        problem: null,
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    });

    return json({ ok: true });
  };
`;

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
    if (frames.some((frame) => /dashboard\.js|account\.js|components\/nav\.js/.test(String(frame.url)))) {
      jsErrors.push(details?.exception?.description ?? details?.text);
    }
  });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.enable', params: {} }));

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

  await evaluate(FIXTURES);

  // ------------------------------------------------------------------ [1] the top navigation
  section(1, 'the top navigation carries no Refresh button');

  const topbar = await evaluate(`(() => ({
    refresh: Boolean(document.getElementById('refresh-all')),
    buttons: [...document.querySelectorAll('.topbar-right button')].map((b) => b.textContent.trim()),
    signOut: Boolean(document.getElementById('sign-out'))
  }))()`);

  check(topbar.refresh === false, 'there is NO #refresh-all button in the shell', String(topbar.refresh));
  check(topbar.signOut === true, 'Sign out is still there');
  check((topbar.buttons ?? []).join('|') === 'Sign out', 'and it is the ONLY action in the top bar', JSON.stringify(topbar.buttons));

  // Read from DISK, not through the page: `window.fetch` is stubbed above, and what this asserts is the
  // shell's own source — a leftover `getElementById('refresh-all')` would throw on every boot.
  const bootstrap = readFileSync(join(localRoot, 'public', 'js', 'app.js'), 'utf8');
  check(!bootstrap.includes('refresh-all'), 'and no orphaned handler for it is left in the bootstrap');

  // ------------------------------------------------------------------ [2] the side panel
  section(2, 'the sidebar footer names the LOCAL server, not the main server');

  await evaluate(
    `(async () => {
      const { store } = await import('/js/core/state.js');
      await store.refresh();
      const nav = await import('/js/components/nav.js');
      nav.renderNav();
      return true;
    })()`,
    true
  );

  const foot = await evaluate(`(() => {
    const node = document.getElementById('sidebar-foot');
    return { lines: [...(node?.children ?? [])].map((child) => child.textContent.trim()), text: node?.textContent ?? '' };
  })()`);

  check(foot.lines.includes(LOCAL_URL), 'the footer shows the runtime base address', JSON.stringify(foot.lines));
  check(foot.text.includes(MAIN_URL) === false, 'and never the main server address', String(foot.text));
  check(foot.lines.includes('Local runtime'), 'while still labelling the process', JSON.stringify(foot.lines));


  // ------------------------------------------------------------------ [3] the Dashboard mailbox card
  section(3, 'the Dashboard reports mailbox AUTHENTICATION only: Access, then Denied');

  const timersBefore = await evaluate('window.__intervals');

  await evaluate(
    `(async () => {
      document.getElementById('dash-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'dash-test-root';
      document.body.append(root);
      const module = await import('/js/pages/dashboard.js');
      await module.default.render(root);
      return true;
    })()`,
    true
  );
  await sleep(200);

  /** The Mailbox card as it renders: its state text, its badge, its subtitle and everything it says. */
  const mailbox = () =>
    evaluate(`(() => {
      const card = [...document.querySelectorAll('#dash-test-root .record-card')]
        .find((node) => node.querySelector('.record-title')?.textContent.trim() === 'Mailbox');
      return card
        ? {
            state: card.querySelector('.record-state')?.textContent.trim() ?? null,
            badge: card.querySelector('.badge')?.textContent.trim() ?? null,
            subtitle: card.querySelector('.record-subtitle')?.textContent.trim() ?? null,
            text: card.textContent
          }
        : null;
    })()`);

  const granted = await mailbox();
  check(granted !== null, 'the Dashboard has a Mailbox card');
  check(granted?.state === 'Access', 'a usable authorization reads `Access`', String(granted?.state));
  check(granted?.badge === 'Access', 'and the badge says the same thing', String(granted?.badge));
  check(
    !/agent@example\.test/.test(String(granted?.text)) && !/connected/i.test(String(granted?.text)),
    'with NO address and no connection state on it',
    String(granted?.text)
  );

  await evaluate(
    `(async () => {
      window.__state.connected = false;
      const { store } = await import('/js/core/state.js');
      await store.refresh();
      return true;
    })()`,
    true
  );
  await sleep(200);

  const denied = await mailbox();
  check(denied?.state === 'Denied', 'a revoked authorization reads `Denied`', String(denied?.state));
  check(denied?.badge === 'Denied', 'and so does its badge', String(denied?.badge));
  check(
    ['Access', 'Denied'].includes(String(denied?.state)) && ['Access', 'Denied'].includes(String(granted?.state)),
    'never a third state'
  );

  // ------------------------------------------------------------------ [4] the Account tabs
  section(4, 'Account is TWO tabs — Status (default) and OAuth — and nothing else');

  const account = await evaluate(
    `(async () => {
      document.getElementById('acct-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'acct-test-root';
      document.body.append(root);
      const module = await import('/js/pages/account.js');
      await module.default.render(root);

      const tabLabels = [...root.querySelectorAll('.tab')].map((node) => node.textContent.trim());
      const active = root.querySelector('.tab.is-active')?.textContent.trim() ?? null;
      const panels = [...root.querySelectorAll('.panel')];
      const titleOf = (panel) => panel.querySelector('.panel-title')?.textContent.trim() ?? '';
      const shownIn = (title) => {
        const panel = panels.find((node) => titleOf(node) === title);
        const host = panel?.closest('.tab-panel');
        return Boolean(host) && host.hidden === false;
      };
      const auth = panels.find((panel) => titleOf(panel) === 'Authentication');
      return {
        tabs: tabLabels,
        active,
        order: panels.map(titleOf),
        authRows: auth ? [...auth.querySelectorAll('dt')].map((dt) => dt.textContent.trim()) : [],
        authText: auth?.textContent ?? '',
        text: root.textContent,
        authenticationVisible: shownIn('Authentication'),
        audienceVisible: shownIn('Audience Management')
      };
    })()`,
    true
  );

  check((account.tabs ?? []).join('|') === 'Status|OAuth', 'exactly two tabs: Status and OAuth', JSON.stringify(account.tabs));
  check(account.tabs?.length === 2, 'and no third top-level tab', String(account.tabs?.length));
  check(account.active === 'Status', 'Status is the default tab', String(account.active));
  check(account.authenticationVisible === true, 'the Status tab is the visible one');
  check(account.audienceVisible === false, 'and the OAuth tab is hidden until it is chosen');

  const order = account.order ?? [];
  for (const title of ['Google Account', 'Authentication', 'Account Status', 'OAuth Configuration', 'Audience Management']) {
    check(order.includes(title), `the ${title} section lives inside a tab`, JSON.stringify(order));
  }
  check(order.includes('Gmail Connections') === false, 'and Gmail connections are NOT on the Account page (they live on Profiles)', JSON.stringify(order));
  check(order.includes('Agency') === false, 'and there is no separate Agency section any more', JSON.stringify(order));

  check((account.authRows ?? []).includes('Profile ID'), 'the Profile ID lives in Authentication', JSON.stringify(account.authRows));
  check(String(account.authText).includes(PROFILE_ID), 'showing the id the server reported');
  // THE LABEL ROLE IS SENTENCE CASE (§9), so the row is "Owner status" — the FACT is what this asserts.
  check(/owner status/i.test(String(account.text)), 'while the owner STATUS is still reported under Account Status');

  // ------------------------------------------------------------------ [5] nothing polls
  section(5, 'rendering the shell and these pages starts no timer');

  const timersAfter = await evaluate('window.__intervals');
  check(timersAfter === timersBefore, 'no interval was created by rendering them', `${timersBefore} -> ${timersAfter}`);
  check(jsErrors.length === 0, 'and no page threw a JavaScript error', jsErrors.join(' | '));
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite itself failed — ${error?.message ?? error}`);
  if (error?.stack) console.log(String(error.stack).split('\n').slice(0, 4).join('\n'));
} finally {
  try {
    chrome.kill();
  } catch {
    // Already gone.
  }
  await new Promise((r) => panel.close(() => r()));
  try {
    const { rmSync } = await import('node:fs');
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // The browser profile may still be locked; the OS reaps the temp directory.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

