/**
 * INTEGRATION, IN A REAL BROWSER: the Profiles page and its creation workflow.
 *
 * WHAT IS REAL: Chrome, the page module as the panel serves it, its DOM, its dialogs, its field
 * validation and its request shape. WHAT IS STUBBED: the `/api/profiles` and `/api/extensions`
 * answers, so each of the three availability states can be set up exactly.
 *
 * WHAT IT PROVES, in order: the page lists each profile with the extensions it holds and has no bulk
 * controls left; the New profile dialog offers ONLY unassigned extensions and can select several;
 * it refuses an incomplete submission; it posts ONE profile with exactly the selected ids; the two
 * blocked states explain what to do next instead of showing an unusable selector; and the available
 * options follow a create and a delete.
 *
 * Run with: node test/integration/profiles-page.test.js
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
const PORT = 4617;
const DEBUG_PORT = 9347;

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-profiles-page-'));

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
    // THE WINDOW IS NOT ALWAYS IN FRONT: without these, Chrome treats an occluded window as hidden — no
    // animation frames, throttled timers — and a paint or an exit this suite is waiting for never happens.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

/**
 * THE FIXTURES.
 *
 * Three registered extensions, one of them already assigned — so CASE C (two free) is the default,
 * and the test can move to CASE A (none registered) or CASE B (all taken) by editing the arrays.
 */
const FIXTURES = `
  window.__calls = [];
  window.__profiles = [
    {
      id: 'PROFILE-AAA-BBB-CCC', label: 'Agency', gmail: 'agency@gmail.com',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      extensions: ['EXT-AAAA-BBBB-CCCC']
    }
  ];
  window.__extensions = [
    { id: 'EXT-AAAA-BBBB-CCCC', label: 'Chrome A', chromeProfile: 'Default', online: true },
    { id: 'EXT-BBBB-CCCC-DDDD', label: 'Chrome B', chromeProfile: 'Work', online: false },
    { id: 'EXT-CCCC-DDDD-EEEE', label: 'Chrome C', chromeProfile: 'Default', online: true }
  ];

  // ONE GOOGLE AUTHORIZATION PER PROFILE. The map is the server: a profile that is not in it answers
  // "not connected" with the agency application configured, which is the default state of a fresh panel.
  window.__gmail = {};
  window.__opened = [];
  window.open = (...args) => {
    window.__opened.push(String(args[0] ?? ''));
    return null;
  };
  window.__variablesByProfile = {};

  const json = (body) => Promise.resolve(new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
    window.__calls.push({ url, method, body });
    window.__uploads = window.__uploads ?? [];

    if (url.includes('/variables/file') && method === 'POST') {
      const rest = url.split('/api/profiles/')[1] ?? '';
      const id = decodeURIComponent(rest.split('/variables/file')[0] ?? '');
      const query = new URL(url, location.href).searchParams;
      const name = query.get('name') ?? 'file';
      const fileType = query.get('type') ?? 'application/octet-stream';
      window.__uploads.push({ id, path: query.get('path'), name, fileType, size: init.body?.size ?? null });
      return json({
        ok: true,
        file: {
          kind: 'file', name, mime: fileType, fileType: 'image', size: init.body?.size ?? 0,
          stored: 'stored-file.jpg', uploadedAt: new Date().toISOString()
        },
        variable: null
      });
    }

    if (url.endsWith('/api/profiles') && method === 'GET') {
      return json({ ok: true, profiles: window.__profiles, limits: { total: 500 } });
    }
    if (url.endsWith('/api/extensions') && method === 'GET') {
      return json({ ok: true, extensions: window.__extensions, online: window.__extensions.length, commands: [] });
    }
    if (url.endsWith('/api/profiles') && method === 'POST') {
      const profile = {
        id: 'PROFILE-NEW-NEW-' + String(window.__profiles.length + 1).padStart(3, '0'),
        label: body.label ?? '', gmail: body.gmail,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        extensions: body.extensions ?? []
      };
      window.__profiles.push(profile);
      return json({ ok: true, profile, profiles: window.__profiles });
    }
    if (url.includes('/api/profiles/') && method === 'DELETE' && !url.includes('/variables')) {
      const id = url.split('/api/profiles/')[1];
      window.__profiles = window.__profiles.filter((entry) => entry.id !== id);
      return json({ ok: true, removed: id, profiles: window.__profiles });
    }
    // The Variables tab reads the SELECTED profile's declarations: window.__variablesByProfile lets ONE
    // section give two profiles different values, which is how profile isolation is proved.
    if (url.includes('/variables')) {
      const rest = url.split('/api/profiles/')[1] ?? '';
      const id = decodeURIComponent(rest.split('/variables')[0] ?? '');
      const declared = window.__variablesByProfile[id] ?? window.__variables ?? [];
      return json({
        ok: true,
        profile: window.__profiles.find((entry) => entry.id === id) ?? null,
        payload: declared.length ? { id: 'blsify', version: '1.0.0' } : null,
        variables: declared,
        validation: { ok: true, errors: [] },
        unavailable: declared.length ? null : 'payload_unavailable',
        message: 'no payload in this fixture'
      });
    }
    // ONE profile's own Google connection: read, authorize (a URL, never followed here) and disconnect.
    if (url.includes('/gmail')) {
      const rest = url.split('/api/profiles/')[1] ?? '';
      const id = decodeURIComponent(rest.split('/gmail')[0] ?? '');
      const action = rest.split('/gmail')[1] ?? '';
      const current = window.__gmail[id] ?? {
        connected: false,
        email: null,
        reconnectRequired: false,
        agency: { configured: true, clientId: 'client.apps.googleusercontent.com' }
      };
      if (action.indexOf('/authorize') === 0) return json({ ok: true, url: 'about:blank' });
      if (action.indexOf('/disconnect') === 0) {
        window.__gmail[id] = { ...current, connected: false, email: null, reconnectRequired: false };
        return json({ ok: true });
      }
      return json({ ok: true, connection: current });
    }
    return json({ ok: true });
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
    if (frames.some((frame) => String(frame.url).includes('profiles.js'))) {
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
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true } }));
      setTimeout(() => rej(new Error('evaluate timed out')), 20000);
    });

  /** Raw CDP: `evaluate` cannot resize the viewport, and the gallery's columns are what it decides. */
  const send = (method, params = {}) =>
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

  // The page module, mounted on fixtures. Nothing of the shell's own routing is involved.
  const rendered = await evaluate(
    `(async () => {
      ${FIXTURES}
      const module = await import('/js/pages/profiles.js');
      const root = document.createElement('div');
      root.id = 'profiles-test-root';
      document.body.append(root);
      await module.default.render(root);
      return document.getElementById('profiles-test-root').textContent.slice(0, 4000);
    })()`,
    true
  );

  check(String(rendered ?? '').includes('Agency'), 'the page rendered its profiles', String(rendered).slice(0, 100));
  check(jsErrors.length === 0, 'and threw no JavaScript error', jsErrors.join(' | '));


  // ---------------------------------------------------- [1] the profile card, after the rewrite
  section(1, 'a profile shows its identity, and the extension surface is gone');

  const listText = await evaluate(`document.getElementById('profiles-test-root').textContent`);
  const listHtml = await evaluate(`document.getElementById('profiles-test-root').innerHTML`);
  check(String(listText).includes('agency@gmail.com'), 'the Gmail address is on the card');
  check(!String(listText).includes('EXT-'), 'and no extension id is');
  check(!/How many/i.test(String(listText)), 'there is no "How many" selector anywhere');
  check(!listHtml.includes('bulk-row'), 'and no bulk row markup', String(listHtml).slice(0, 80));
  check(!/extension/i.test(String(listText)), 'and no extension wording at all', String(listText).slice(0, 200));

  const buttons = await evaluate(
    `[...document.querySelectorAll('#profiles-test-root button')].map((b) => b.textContent.trim())`
  );
  check(!buttons.includes('New profiles'), 'no plural "New profiles" button remains', JSON.stringify(buttons));
  check(buttons.includes('New profile'), 'the singular "New profile" button is there', JSON.stringify(buttons));

  /**
   * Mounts the page again on (optionally) new fixtures. Remounting is what navigating away and back
   * does, and several sections rely on it.
   */
  const remount = async (rootId, mutate = '') => {
    await evaluate(
      `(async () => {
        document.getElementById('modal-root')?.replaceChildren();
        document.body.querySelectorAll('[id^="profiles-"]').forEach((node) => node.remove());
        const root = document.createElement('div');
        root.id = ${JSON.stringify(rootId)};
        document.body.append(root);
        ${mutate}
        const module = await import('/js/pages/profiles.js?' + Date.now());
        await module.default.render(root);
        return true;
      })()`,
      true
    );
    await sleep(250);
  };

  section(9, 'the profiles are a responsive gallery: columns × TWO rows per page, every profile reachable');

  const POOL = 11;

  /** Replaces the collection with a pool no viewport can show at once, so paging has to be real. */
  const seedPool = () =>
    evaluate(`(() => {
      window.__profiles = Array.from({ length: ${POOL} }, (_, i) => ({
        id: 'PROFILE-P' + String(i + 1).padStart(2, '0'),
        label: 'Pool ' + (i + 1),
        gmail: 'pool' + (i + 1) + '@gmail.com',
        createdAt: '2026-01-0' + ((i % 9) + 1) + 'T00:00:00.000Z',
        extensions: []
      }));
      window.__extensions = [
        { id: 'EXT-AAAA-BBBB-CCCC', label: 'Chrome A', chromeProfile: 'Default', online: true },
        { id: 'EXT-BBBB-CCCC-DDDD', label: 'Chrome B', chromeProfile: 'Work', online: false }
      ];
      return window.__profiles.length;
    })()`);

  /** What the gallery actually did: columns, cards, ROWS (by offset), ids, and where the pager lives. */
  const measureGallery = (rootId) =>
    evaluate(`(() => {
      const root = document.getElementById(${JSON.stringify(rootId)});
      const grid = root?.querySelector('.profile-gallery');
      const cards = [...(grid?.children ?? [])].filter((node) => node.dataset.profile);
      const tops = [...new Set(cards.map((card) => Math.round(card.getBoundingClientRect().top)))];
      const pager = root?.querySelector('.pagination');
      return {
        columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
        cards: cards.length,
        rows: tops.length,
        ids: cards.map((card) => card.dataset.profile),
        pager: pager ? pager.textContent.replace(/\\s+/g, ' ').trim() : null,
        pagerInsideGrid: Boolean(pager && grid && grid.contains(pager))
      };
    })()`);

  /** Presses Next until it is disabled, collecting the ids of every card shown. */
  const walkGallery = async (rootId) => {
    const seen = [];
    for (let step = 0; step < 12; step += 1) {
      const current = await measureGallery(rootId);
      seen.push(...current.ids);
      const advanced = await evaluate(`(() => {
        const next = [...document.querySelectorAll('#' + ${JSON.stringify(rootId)} + ' .pagination button')]
          .find((button) => button.textContent.trim() === 'Next');
        if (!next || next.disabled) return false;
        next.click();
        return true;
      })()`);
      if (!advanced) break;
      await sleep(150);
    }
    return seen;
  };

  await seedPool();
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await remount('profiles-pagination');
  await sleep(400);

  const wide = await measureGallery('profiles-pagination');
  check((wide.columns ?? 0) >= 2, 'a wide panel fits more than one profile per row', String(wide.columns));
  check(
    wide.cards === Math.min(POOL, wide.columns * 2),
    'the page holds columns × 2 profiles and no more',
    `${wide.cards} cards, ${wide.columns} columns`
  );
  check(wide.rows === 2, 'which is exactly TWO rows of profiles', String(wide.rows));
  check(wide.pagerInsideGrid === false, 'with the pager OUTSIDE the card grid');
  check(String(wide.pager).includes('Page 1 of'), 'and the pager says which page this is', String(wide.pager));

  const walked = await walkGallery('profiles-pagination');
  check(walked.length === POOL, 'every profile is reachable across the pages', `${walked.length} cards walked`);
  check(new Set(walked).size === POOL, 'with no profile shown twice and none missing', `${new Set(walked).size} distinct`);

  // NARROW: fewer columns, so fewer profiles per page — still two rows, never a fixed six.
  await send('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false });
  await remount('profiles-narrow');
  await sleep(400);
  const narrow = await measureGallery('profiles-narrow');
  check(narrow.columns < wide.columns, 'a narrower panel fits fewer columns', `${narrow.columns} < ${wide.columns}`);
  check(
    narrow.cards === Math.min(POOL, narrow.columns * 2),
    'so its page holds columns × 2 too: the capacity followed the layout',
    `${narrow.cards} cards, ${narrow.columns} columns`
  );
  check(narrow.rows === 2, 'and still exactly two rows', String(narrow.rows));
  await send('Emulation.clearDeviceMetricsOverride');

  // --------------------------- [10] two tabs, one selection, one Google control per card
  section(10, 'TWO tabs (no Auth), ONE selected profile per page, and a Google control on every card');

  // Two profiles with DIFFERENT variables and DIFFERENT authorizations, so isolation is provable.
  await evaluate(`(() => {
    window.__profiles = [
      { id: 'PROFILE-A', label: 'Alpha', gmail: 'alpha@gmail.com', createdAt: '2026-01-01T00:00:00.000Z', extensions: ['EXT-AAAA-BBBB-CCCC'] },
      { id: 'PROFILE-B', label: 'Beta', gmail: 'beta@gmail.com', createdAt: '2026-01-02T00:00:00.000Z', extensions: [] }
    ];
    window.__extensions = [
      { id: 'EXT-AAAA-BBBB-CCCC', label: 'Chrome A', chromeProfile: 'Default', online: true },
      { id: 'EXT-BBBB-CCCC-DDDD', label: 'Chrome B', chromeProfile: 'Work', online: false }
    ];
    window.__calls = [];
    window.__gmail = {
      'PROFILE-A': { connected: true, email: 'alpha@gmail.com', reconnectRequired: false, agency: { configured: true, clientId: 'client.apps' } },
      'PROFILE-B': { connected: false, email: null, reconnectRequired: false, agency: { configured: true, clientId: 'client.apps' } }
    };
    // The manifest of this fixture: two direct schema objects, and one group the page knows nothing about.
    const declaration = (path, extra = {}) => ({
      path, name: path.split('.').pop(), type: 'string', required: false, options: null,
      label: null, description: null, editable: true, configured: false, value: null, ...extra
    });
    window.__variablesByProfile = {
      'PROFILE-A': [
        declaration('account.email', { configured: true, value: 'alpha@gmail.com' }),
        declaration('account.password'),
        declaration('visa.location', {
          required: true,
          options: [
            { label: 'Rabat', value: 'rabat' },
            { label: 'Casablanca', value: 'casa' }
          ],
          configured: true,
          value: 'casa'
        }),
        declaration('visa.type', {
          required: true,
          // A rule the fixture cannot answer yet: the page must still OFFER it (that was the bug — a
          // pending rule used to hide every option and render a dead end).
          options: [
            { label: 'Tourist', value: 'tourist', under: { country: 1 }, eligible: true, pending: true },
            { label: 'Work', value: 'work', under: { country: 2 }, eligible: true, pending: true }
          ]
        }),
        declaration('visa.category', { required: false, options: ['first', 'second'] }),
        declaration('bank.iban'),
        declaration('documents.photo', { type: 'file', fileType: 'image', accept: '*/*' })
      ],
      'PROFILE-B': [
        declaration('account.email', { configured: true, value: 'beta@gmail.com' }),
        declaration('visa.location', { required: true, options: ['rabat', 'casa'] })
      ]
    };
    return true;
  })()`);

  await remount('profiles-choice');
  await sleep(500);

  const shell = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    const root = document.getElementById('profiles-choice');
    const tabs = [...root.querySelectorAll('.tabs button')];
    const cards = [...root.querySelectorAll('.profile-card')];
    return {
      selectedId: store.selectedProfileId,
      tabIds: tabs.map((node) => node.dataset.tab),
      tabTitles: tabs.map((node) => node.textContent.trim()),
      cards: cards.map((node) => {
        const fields = [...node.querySelectorAll('.card-shell-body .card-field')];
        const first = fields[0];
        const term = first?.querySelector('.card-label');
        const value = first?.querySelector('.card-value');
        return {
          id: node.dataset.profile,
          marked: node.classList.contains('is-selected') || node.getAttribute('aria-current') === 'true',
          actions: [...node.querySelectorAll('.card-shell-foot button')].map((button) => button.textContent.trim()),
          auth: node.querySelector('.profile-auth button')?.textContent.trim() ?? '',
          badge: node.querySelector('.profile-auth-badge')?.textContent.trim() ?? '',
          // WHERE THE BADGES AND THE FIELDS LIVE: the shell's own sections.
          headerBadges: node.querySelectorAll('.card-shell-head .badge').length,
          stripBadges: node.querySelectorAll('.card-shell-badges .badge').length,
          bodyBadges: node.querySelectorAll('.card-shell-body .badge').length,
          labels: fields.map((field) => field.querySelector('.card-label')?.textContent.trim() ?? ''),
          stacked: Boolean(term && value) && term.getBoundingClientRect().bottom <= value.getBoundingClientRect().top + 1,
          divided: fields.length > 1 && parseFloat(getComputedStyle(fields[0]).borderBottomWidth) > 0
        };
      })
    };
  })()`, true);

  check(shell.tabIds.join(',') === 'profiles,variables', 'the page has TWO tabs', shell.tabIds.join(','));
  check(!shell.tabTitles.includes('Auth'), 'and NO Auth tab', shell.tabTitles.join('|'));
  check(shell.cards.length === 2, 'both profiles are cards', String(shell.cards.length));
  check(shell.selectedId === 'PROFILE-A', 'the first profile is the selected one by default', shell.selectedId);
  check(
    shell.cards.every((card) => card.marked === false),
    'and NO card carries a selected mark of its own',
    JSON.stringify(shell.cards.map((card) => card.marked))
  );
  check(
    shell.cards.every((card) => !card.actions.includes('Select') && !card.actions.includes('Selected')),
    'no profile card offers a Select action',
    shell.cards.map((card) => card.actions.join('|')).join(' || ')
  );
  check(shell.cards[0].auth === 'Disconnect', 'a CONNECTED profile offers Disconnect', shell.cards[0].auth);
  check(shell.cards[1].auth === 'Connect', 'a disconnected profile offers Connect', shell.cards[1].auth);
  check(
    shell.cards[0].badge === 'Connected' && shell.cards[1].badge === 'Not connected',
    'each card states its OWN authorization',
    `${shell.cards[0].badge} | ${shell.cards[1].badge}`
  );
  check(
    shell.cards.every((card) => card.headerBadges === 0 && card.stripBadges === 1 && card.bodyBadges === 0),
    'every badge is in the card’s badge strip — none in the header, none in the body',
    JSON.stringify(shell.cards.map((card) => [card.headerBadges, card.stripBadges, card.bodyBadges]))
  );
  check(
    shell.cards[0].labels.join('|') === 'Gmail|Created',
    'the body is the profile’s label/value fields',
    shell.cards[0].labels.join('|')
  );
  check(
    shell.cards.every((card) => card.stacked && card.divided),
    'each label sits above its value, with a divider between the rows',
    JSON.stringify(shell.cards.map((card) => [card.stacked, card.divided]))
  );
  check(
    shell.cards[0].actions.includes('Edit') && shell.cards[0].actions.includes('Delete'),
    'with the profile CRUD it always had',
    shell.cards[0].actions.join('|')
  );
  check(shell.cards[0].actions.includes('Variables'), 'and its Variables action', shell.cards[0].actions.join('|'));

  // VARIABLES IS THE SELECTION: clicking it selects FIRST, then activates the tab and reads ITS values.
  await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    const original = window.fetch;
    window.__selectionAtRead = [];
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : String(input.url ?? input);
      if (url.includes('/variables')) window.__selectionAtRead.push(store.selectedProfileId);
      return original(input, init);
    };
    window.__calls = [];
  })()`, true);

  await evaluate(
    `[...document.querySelectorAll('#profiles-choice .profile-card[data-profile="PROFILE-B"] .card-shell-foot button')]
      .find((node) => node.textContent.trim() === 'Variables').click()`
  );
  await sleep(500);

  const moved = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    const root = document.getElementById('profiles-choice');
    const panel = [...root.querySelectorAll('.tab-panel')].find((node) => !node.hidden);
    return {
      shared: store.selectedProfileId,
      visible: panel?.querySelector('.panel-title')?.textContent ?? '',
      context: panel?.querySelector('.profile-context')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      requests: window.__calls.filter((call) => call.url.includes('/variables')).map((call) => call.url),
      atRead: window.__selectionAtRead
    };
  })()`, true);

  check(moved.shared === 'PROFILE-B', 'the Variables action updates the SHARED selected profile', moved.shared);
  check(moved.visible === 'Variables', 'and activates the Variables view', moved.visible);
  check(/Beta/.test(moved.context), 'which states the profile that was chosen', moved.context);
  check(
    moved.requests.some((url) => url.includes('/profiles/PROFILE-B/variables')),
    'and reads THAT profile’s values',
    moved.requests.join(' | ')
  );
  check(
    !moved.requests.some((url) => url.includes('/profiles/PROFILE-A/variables')),
    'without reading the previous profile again',
    moved.requests.join(' | ')
  );
  check(
    moved.atRead.length > 0 && moved.atRead.every((id) => id === 'PROFILE-B'),
    'the selection was already PROFILE-B WHEN the values were read',
    JSON.stringify(moved.atRead)
  );

  // The selection survives a remount, which is what navigating away and back does.
  await remount('profiles-choice-again');
  await sleep(400);
  const persisted = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    const root = document.getElementById('profiles-choice-again');
    return {
      shared: store.selectedProfileId,
      marked: root.querySelectorAll('.profile-card.is-selected, .profile-card[aria-current="true"]').length
    };
  })()`, true);
  check(
    persisted.shared === 'PROFILE-B' && persisted.marked === 0,
    'the selection is preserved when the page is shown again, without marking a card',
    JSON.stringify(persisted)
  );

  // --------------------------------------------------------- [11] per-card authentication
  section(11, 'each card connects and disconnects ITS OWN Google account, and neither moves the selection');

  await evaluate(`window.__calls = []`);
  await evaluate(`window.__opened = []`);
  await evaluate(`document.querySelector('#profiles-choice-again .profile-card[data-profile="PROFILE-B"] .profile-auth button').click()`);
  await sleep(500);

  const connected = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    return {
      calls: window.__calls.filter((call) => call.method === 'POST').map((call) => call.url),
      opened: window.__opened.length,
      shared: store.selectedProfileId
    };
  })()`, true);

  check(
    connected.calls.length === 1 && connected.calls[0].includes('/profiles/PROFILE-B/gmail/authorize'),
    'Connect starts the authorization for THAT profile only',
    JSON.stringify(connected.calls)
  );
  check(connected.opened === 1, 'the consent window was opened once', String(connected.opened));
  check(connected.shared === 'PROFILE-B', 'and the selection did not move', connected.shared);

  // DISCONNECT on the OTHER card (PROFILE-A): the confirmation is asked first, then one request is sent.
  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#profiles-choice-again .profile-card[data-profile="PROFILE-A"] .profile-auth button').click()`);
  await sleep(300);

  const confirming = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      title: root.querySelector('.modal-title')?.textContent ?? '',
      posts: window.__calls.filter((call) => call.method === 'POST').length
    };
  })()`);
  check(confirming.title === 'Disconnect Google', 'disconnecting asks first', confirming.title);
  check(confirming.posts === 0, 'and nothing is sent until it is confirmed', String(confirming.posts));

  await evaluate(`[...document.querySelectorAll('#modal-root button')].find((node) => node.textContent.trim() === 'Disconnect').click()`);
  await sleep(700);

  const disconnected = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    const card = document.querySelector('#profiles-choice-again .profile-card[data-profile="PROFILE-A"]');
    const other = document.querySelector('#profiles-choice-again .profile-card[data-profile="PROFILE-B"]');
    return {
      calls: window.__calls.filter((call) => call.method === 'POST').map((call) => call.url),
      badge: card.querySelector('.profile-auth-badge')?.textContent.trim() ?? '',
      control: card.querySelector('.profile-auth button')?.textContent.trim() ?? '',
      otherBadge: other.querySelector('.profile-auth-badge')?.textContent.trim() ?? '',
      otherControl: other.querySelector('.profile-auth button')?.textContent.trim() ?? '',
      shared: store.selectedProfileId
    };
  })()`, true);

  check(
    disconnected.calls.length === 1 && disconnected.calls[0].includes('/profiles/PROFILE-A/gmail/disconnect'),
    'Disconnect names THAT profile only',
    JSON.stringify(disconnected.calls)
  );
  check(
    disconnected.badge === 'Not connected' && disconnected.control === 'Connect',
    'the card is updated immediately',
    `${disconnected.badge}/${disconnected.control}`
  );
  check(
    disconnected.otherBadge === 'Not connected' && disconnected.otherControl === 'Connect',
    'and the other card keeps its own answer',
    `${disconnected.otherBadge}/${disconnected.otherControl}`
  );
  check(disconnected.shared === 'PROFILE-B', 'an authorization operation never changes the selection', disconnected.shared);

  // ------------------------------------------------------- [12] grouped variables
  section(12, 'the Variables tab has NO picker and ONE card per DIRECT schema key');

  // Back to PROFILE-A, whose manifest declares three direct objects (account, visa, bank) — chosen the
  // ONE way a profile is chosen: its Variables action.
  await evaluate(
    `[...document.querySelectorAll('#profiles-choice-again .profile-card[data-profile="PROFILE-A"] .card-shell-foot button')]
      .find((node) => node.textContent.trim() === 'Variables').click()`
  );
  await sleep(600);

  const grouped = await evaluate(`(() => {
    const root = document.getElementById('profiles-choice-again');
    const panel = [...root.querySelectorAll('.tab-panel')].find((node) => !node.hidden);
    return {
      hidden: root.querySelectorAll('.tab-panel')[1]?.hidden ?? null,
      selectors: panel.querySelectorAll('.dd, select').length,
      context: panel.querySelector('.profile-context')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      cards: panel.querySelectorAll('.variable-card').length,
      groups: [...panel.querySelectorAll('.variable-group-card')].map((card) => ({
        key: card.dataset.group,
        title: card.querySelector('.variable-name')?.textContent ?? '',
        fields: card.querySelector('.variable-value')?.textContent ?? ''
      }))
    };
  })()`);

  check(grouped.selectors === 0, 'the Variables tab shows NO profile selector', String(grouped.selectors));
  check(/Selected profile/.test(grouped.context) && /Alpha/.test(grouped.context), 'it states the profile selected on Profiles', grouped.context);
  check(grouped.cards === 4, 'one card per direct key, and no more', JSON.stringify(grouped.groups));
  check(
    grouped.groups.map((group) => group.title).join('|') === 'Account|Visa|Bank|Documents',
    'titled by their schema keys',
    grouped.groups.map((group) => group.title).join('|')
  );
  check(
    grouped.groups[1].fields.includes('Location') && !grouped.groups[1].fields.includes('Email'),
    'each card names ITS OWN fields only',
    grouped.groups[1].fields
  );
  check(grouped.groups[2].key === 'bank', 'a group nobody coded appears from the manifest alone', grouped.groups[2].key);

  // ---------------------------------------------------------- [13] the group modal
  section(13, 'the Visa modal holds Visa ONLY: Update writes its group, Clear clears its group');

  await evaluate(`document.querySelector('#profiles-choice-again .variable-group-card[data-group="visa"] .variable-action').click()`);
  await sleep(400);

  const visaModal = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      title: root.querySelector('.modal-title')?.textContent ?? '',
      labels: [...root.querySelectorAll('.modal-form .field > label')].map((node) => node.textContent.trim()),
      dropdowns: root.querySelectorAll('.modal-form .dd').length,
      shown: [...root.querySelectorAll('.modal-form .dd-value')].map((node) => node.textContent.trim()),
      submit: root.querySelector('button[type="submit"]')?.textContent.trim() ?? '',
      actions: [...root.querySelectorAll('.modal-footer button')].map((node) => node.textContent.trim()),
      meta: root.querySelector('.modal-meta')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''
    };
  })()`);

  check(visaModal.title === 'Visa', 'the modal is titled by its schema key', visaModal.title);
  check(visaModal.labels.join('|') === 'Location|Type|Category', 'it holds every field of that object', visaModal.labels.join('|'));
  check(visaModal.dropdowns === 3, 'each enum is a selector', String(visaModal.dropdowns));
  check(visaModal.shown[0] === 'Casablanca', 'an option’s LABEL is what the control shows', JSON.stringify(visaModal.shown));
  check(
    visaModal.shown[1] === 'Tourist',
    'and an option whose `under` is UNANSWERED is offered, not withheld (no dead-end notice)',
    JSON.stringify(visaModal.shown)
  );
  check(!visaModal.labels.includes('Email') && !visaModal.labels.includes('Password'), 'and NOTHING from Account is in it', visaModal.labels.join('|'));
  check(visaModal.submit === 'Update', 'its primary action is Update', visaModal.submit);
  check(visaModal.actions.includes('Clear'), 'and it offers Clear', visaModal.actions.join('|'));
  check(/Alpha/.test(visaModal.meta) && /visa/.test(visaModal.meta), 'the dialog names the profile and the group', visaModal.meta);

  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(600);

  const updated = await evaluate(`(() => {
    const writes = window.__calls.filter((call) => call.method === 'PUT').map((call) => ({ url: call.url, path: call.body?.path, value: call.body?.value }));
    return { writes, open: Boolean(document.querySelector('#modal-root form')) };
  })()`);

  check(updated.writes.length === 2, 'Update sends one write per field that has a value', JSON.stringify(updated.writes));
  check(
    updated.writes.every((write) => write.url.includes('/profiles/PROFILE-A/variables')),
    'all of them for the selected profile',
    JSON.stringify(updated.writes.map((write) => write.url))
  );
  check(
    updated.writes.every((write) => String(write.path).startsWith('visa.')),
    'and only for THIS group',
    JSON.stringify(updated.writes.map((write) => write.path))
  );
  check(
    updated.writes.some((write) => write.path === 'visa.location' && write.value === 'casa'),
    'the LABEL is shown, and the option’s VALUE is what is written',
    JSON.stringify(updated.writes)
  );
  check(updated.open === false, 'the dialog closed after the server accepted the group');

  // CLEAR: it asks once inside the dialog, then removes only THIS group's stored values.
  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#profiles-choice-again .variable-group-card[data-group="visa"] .variable-action').click()`);
  await sleep(300);
  await evaluate(`[...document.querySelectorAll('#modal-root .modal-footer button')].find((node) => node.textContent.trim() === 'Clear').click()`);
  await sleep(300);

  const asking = await evaluate(`(() => ({
    question: document.querySelector('#modal-root .modal-error')?.textContent ?? '',
    deletes: window.__calls.filter((call) => call.method === 'DELETE').length,
    label: [...document.querySelectorAll('#modal-root .modal-footer button')].map((node) => node.textContent.trim()).join('|')
  }))()`);
  check(/Confirm clear/.test(asking.label), 'Clear asks for a confirmation inside the dialog', asking.label);
  check(/removes the stored values/i.test(asking.question), 'and says what it will remove', asking.question.slice(0, 120));
  check(asking.deletes === 0, 'nothing is deleted on the first press', String(asking.deletes));

  await evaluate(`[...document.querySelectorAll('#modal-root .modal-footer button')].find((node) => node.textContent.trim() === 'Confirm clear').click()`);
  await sleep(600);

  const cleared = await evaluate(`(() => ({
    deletes: window.__calls.filter((call) => call.method === 'DELETE').map((call) => ({ url: call.url, path: decodeURIComponent((call.url.match(/[?&]path=([^&]*)/) ?? [])[1] ?? '') })),
    open: Boolean(document.querySelector('#modal-root form'))
  }))()`);

  check(cleared.deletes.length === 1, 'Confirm clear sends ONE delete for the stored value', JSON.stringify(cleared.deletes));
  check(
    cleared.deletes.every((call) => call.path.startsWith('visa.') && call.url.includes('/profiles/PROFILE-A/variables')),
    'and it names this group and this profile only',
    JSON.stringify(cleared.deletes)
  );
  check(cleared.open === false, 'the dialog closes once the group was cleared');

  // ------------------------------------------------------- [13.5] file variables
  section(13.5, 'a file declaration renders a custom picker and uploads the chosen bytes');

  await evaluate(`window.__uploads = []`);
  await evaluate(`document.querySelector('#profiles-choice-again .variable-group-card[data-group="documents"] .variable-action').click()`);
  await sleep(400);

  const fileField = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    const field = root.querySelector('.file-field');
    const input = field?.querySelector('input[type="file"]');
    return {
      labels: [...root.querySelectorAll('.modal-form .field > label')].map((node) => node.textContent.trim()),
      hasField: Boolean(field),
      name: field?.querySelector('.file-name')?.textContent.trim() ?? '',
      button: field?.querySelector('button')?.textContent.trim() ?? '',
      type: input?.type ?? '',
      accept: input?.accept ?? '',
      hint: root.querySelector('.field-hint')?.textContent ?? ''
    };
  })()`);

  check(fileField.hasField === true, 'the file declaration renders the file field', JSON.stringify(fileField));
  check(fileField.labels.join('|') === 'Photo', 'with its manifest label', fileField.labels.join('|'));
  check(fileField.type === 'file' && fileField.accept === '', 'a native file input with no restriction by default', `${fileField.type}/${fileField.accept}`);
  check(fileField.name === 'No file selected' && fileField.button === 'Choose file', 'and an empty state with a picker', `${fileField.name}/${fileField.button}`);
  check(/file · image/.test(fileField.hint), 'the default preferred type is stated', fileField.hint);

  // Choose a real File in the page, exactly as a person's picker would.
  const chosen = await evaluate(`(() => {
    const input = document.querySelector('#modal-root .file-field input[type="file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['jpeg-bytes'], 'passport.jpg', { type: 'image/jpeg' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      name: document.querySelector('#modal-root .file-field .file-name')?.textContent.trim() ?? '',
      button: document.querySelector('#modal-root .file-field button')?.textContent.trim() ?? ''
    };
  })()`);
  check(chosen.name === 'passport.jpg', 'the selected file name is shown', chosen.name);
  check(chosen.button === 'Choose another', 'and the control offers another choice', chosen.button);

  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(600);

  const uploadedFromUi = await evaluate(`(() => ({
    uploads: window.__uploads,
    writes: window.__calls.filter((call) => call.method === 'PUT').length,
    open: Boolean(document.querySelector('#modal-root form'))
  }))()`);
  check(uploadedFromUi.uploads.length === 1, 'Update sends ONE upload', JSON.stringify(uploadedFromUi.uploads));
  check(
    uploadedFromUi.uploads[0].path === 'documents.photo' &&
      uploadedFromUi.uploads[0].name === 'passport.jpg' &&
      uploadedFromUi.uploads[0].fileType === 'image/jpeg' &&
      uploadedFromUi.uploads[0].size === 10,
    'with the declaration path, the file name/type and the real byte length',
    JSON.stringify(uploadedFromUi.uploads[0])
  );
  check(uploadedFromUi.writes === 0, 'and no JSON write is invented for the file');
  check(uploadedFromUi.open === false, 'the dialog closes after the upload was stored');

  // -------------------------------------------------- [14] the captured profile wins
  section(14, 'a profile switch while a dialog is open cannot write against the wrong profile');

  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#profiles-choice-again .variable-group-card[data-group="account"] .variable-action').click()`);
  await sleep(300);

  // The operator switches profiles behind the open dialog — through the SHARED store, as the Profiles tab
  // would. The dialog's captured profile is PROFILE-A; the selection is now PROFILE-B.
  const switched = await evaluate(`(async () => {
    const { store } = await import('/js/core/state.js');
    store.selectProfile('PROFILE-B');
    return store.selectedProfileId;
  })()`, true);
  check(switched === 'PROFILE-B', 'the shared selection moved while the dialog stayed open', switched);

  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(400);

  const guarded = await evaluate(`(() => ({
    writes: window.__calls.filter((call) => call.method === 'PUT').length,
    message: document.querySelector('#modal-root .modal-error')?.textContent ?? '',
    open: Boolean(document.querySelector('#modal-root form'))
  }))()`);
  check(guarded.writes === 0, 'NOT one write is sent for the profile that is open', String(guarded.writes));
  check(/selected profile changed/i.test(guarded.message), 'the refusal says why', guarded.message.slice(0, 140));
  check(guarded.open === true, 'and the dialog stays open with what was typed');

  await evaluate(`document.getElementById('modal-root').replaceChildren()`);

  // ------------------------- [15] a value this payload no longer offers is SHOWN, never a dead end
  section(15, 'a stored value the payload no longer offers is shown, and the options are still offered');

  await remount(
    'profiles-legacy',
    `(() => {
      window.__profiles = [
        { id: 'PROFILE-L', label: 'Legacy', gmail: 'legacy@gmail.com', createdAt: '2026-01-01T00:00:00.000Z', extensions: [] }
      ];
      window.__gmail = {};
      const declaration = (path, extra = {}) => ({
        path, name: path.split('.').pop(), type: 'string', required: false, options: null,
        label: null, description: null, editable: true, configured: false, value: null, ...extra
      });
      window.__variablesByProfile = {
        'PROFILE-L': [
          // The payload renamed its identity field (\\\`value\\\` → \\\`id\\\`) AFTER this profile was filled, so the
          // held value is no longer one of the options and every rule naming \\\`visa.id\\\` is unanswered. Before
          // the fix this excluded every option and painted the dead-end notice.
          declaration('legacy.location', {
            type: 'object', required: true, configured: true, value: { value: 6, type: 'hub' },
            options: [
              { label: 'Agadir', value: { id: 2, type: 'hub' }, under: { 'visa.id': 1 }, eligible: true, pending: true },
              { label: 'Rabat', value: { id: 1, type: 'hub' }, under: { 'visa.id': 1 }, eligible: true, pending: true }
            ]
          }),
          declaration('legacy.note', { label: 'Note' })
        ]
      };
      return true;
    })()`
  );
  await sleep(400);

  await evaluate(
    `[...document.querySelectorAll('#profiles-legacy .profile-card .card-shell-foot button')]
      .find((node) => node.textContent.trim() === 'Variables').click()`
  );
  await sleep(500);
  await evaluate(`document.querySelector('#profiles-legacy .variable-group-card[data-group="legacy"] .variable-action').click()`);
  await sleep(400);

  const legacyModal = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      notices: [...root.querySelectorAll('.notice.is-warning')].map((node) => node.textContent.trim()),
      dropdowns: root.querySelectorAll('.modal-form .dd').length,
      shown: [...root.querySelectorAll('.modal-form .dd-value')].map((node) => node.textContent.trim()),
      hints: [...root.querySelectorAll('.modal-form .field-hint')].map((node) => node.textContent.trim()),
      labels: [...root.querySelectorAll('.modal-form .field > label')].map((node) => node.textContent.trim())
    };
  })()`);

  check(legacyModal.notices.length === 0, 'the dead-end notice is GONE', legacyModal.notices.join(' | '));
  check(legacyModal.dropdowns === 1 && legacyModal.labels.join('|') === 'Location|Note', 'the enum is still a selector', legacyModal.labels.join('|'));
  check(
    legacyModal.shown.length === 1 && legacyModal.shown[0].includes('"value":6') && legacyModal.shown[0].includes('(stored)'),
    'the value the profile actually holds is what the control shows',
    JSON.stringify(legacyModal.shown)
  );
  check(
    legacyModal.hints.some((hint) => /no longer one of the payload/i.test(hint)),
    'and its hint says the payload no longer offers it',
    legacyModal.hints.join(' | ')
  );

  // The rest of the group still saves: the stale value is NEVER written back, so the payload cannot refuse
  // the whole group over a value the operator did not touch.
  await evaluate(`(() => {
    const field = document.querySelector('#modal-root .modal-form input[type="text"]');
    field.value = 'kept as it is';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(500);

  const legacyWrites = await evaluate(`window.__calls.filter((call) => call.method === 'PUT').map((call) => call.body)`);

  check(
    legacyWrites.length === 1 && legacyWrites[0].path === 'legacy.note' && legacyWrites[0].value === 'kept as it is',
    'Update writes the field that was edited',
    JSON.stringify(legacyWrites)
  );
  check(
    !legacyWrites.some((write) => write.path === 'legacy.location'),
    'and sends NOTHING for the value the payload no longer offers',
    JSON.stringify(legacyWrites)
  );

  check(jsErrors.length === 0, 'the page threw no JavaScript error in any state', jsErrors.join(' | '));

  // ---------------------- [16] a profile that cannot connect says why, and takes you there
  section(16, 'an installation with no Google OAuth is a step, never a dead end');

  // The installation has no OAuth application at all: the state a fresh machine starts in, and the one
  // that used to leave a profile permanently unusable behind a disabled button.
  await evaluate(`(() => {
    window.__profiles = [
      { id: 'PROFILE-NO1-NO1-NO1', label: 'No Google', gmail: 'nog@gmail.com', createdAt: '2026-01-01T00:00:00.000Z' }
    ];
    window.__gmail = {
      'PROFILE-NO1-NO1-NO1': {
        connected: false,
        email: null,
        reconnectRequired: false,
        agency: { configured: false, secretStored: false, problem: null }
      }
    };
    window.__calls = [];
    window.__variablesByProfile = {};
    location.hash = '#/profiles';
  })()`);

  await remount('profiles-no-oauth');
  await sleep(600);

  const noOauth = await evaluate(`(() => {
    const root = document.getElementById('profiles-no-oauth');
    const card = root.querySelector('.profile-card');
    const control = card?.querySelector('.profile-auth button');
    const fields = [...(card?.querySelectorAll('.card-shell-body .card-field') ?? [])].map((field) => ({
      label: field.querySelector('.card-label')?.textContent.trim() ?? '',
      value: field.querySelector('.card-value')?.textContent.trim() ?? ''
    }));
    return {
      badge: card?.querySelector('.profile-auth-badge')?.textContent.trim() ?? '',
      control: control?.textContent.trim() ?? '',
      enabled: control ? control.disabled !== true : false,
      primary: control ? control.classList.contains('btn-primary') : false,
      fields
    };
  })()`);

  check(noOauth.badge === 'Not configured', 'the badge states the state', noOauth.badge);
  check(noOauth.control === 'Set up Google', 'the control names the way out, not "Connect"', noOauth.control);
  check(noOauth.enabled === true, 'and it is ENABLED — the dead end was a disabled button', String(noOauth.enabled));
  check(noOauth.primary === true, 'drawn as the primary action, because it is the next step', String(noOauth.primary));
  check(
    noOauth.fields.some((field) => field.label === 'Google' && /Account > OAuth/.test(field.value)),
    'and the card body says why, without needing a tooltip',
    JSON.stringify(noOauth.fields)
  );

  // Pressing it goes where the only fix lives.
  await evaluate(`document.querySelector('#profiles-no-oauth .profile-auth button').click()`);
  await sleep(300);
  const wentTo = await evaluate(`location.hash`);
  check(wentTo === '#/account', 'the button navigates to Account, where the agency client is configured', String(wentTo));
  check(
    (await evaluate(`window.__calls.filter((call) => call.method === 'POST').length`)) === 0,
    'and it starts no authorization it cannot finish'
  );
  await evaluate(`location.hash = '#/profiles'`);

  check(jsErrors.length === 0, 'the page threw no JavaScript error in any state', jsErrors.join(' | '));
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

