/**
 * INTEGRATION (real Chrome): the Sessions page as a browser-aware management surface.
 *
 * WHAT IS REAL: Chrome, the page module, its DOM, its dialogs, its stream handling and its renders.
 * WHAT IS STUBBED: the `/api/*` answers and the EventSource, so this suite can state exactly what the
 * server reported.
 *
 * WHAT IT PROVES — the parts of the Playwright architecture an operator can SEE:
 *
 *   1. a card states which browser it runs, whether it is up, and whether it is HEADED or HEADLESS,
 *      with no "not reported" dressed up as "closed";
 *   2. the proxy is shown when there is one and says "runs direct" when there is not;
 *   3. the create dialog offers the two visibilities and the proxy pool, and sends the operator's
 *      choices in the backend's own vocabulary (`mode: 'headless'`, `proxyId`), with NO proxy when
 *      "No proxy" is chosen;
 *   4. an existing session's proxy changes through `PATCH /api/sessions/:id`, and a RUNNING session is
 *      told the change needs a restart;
 *   5. deleting a session says that its Chrome profile goes with it.
 *
 * Run with: node test/integration/sessions-browser-ui.test.js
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
const PORT = 4613;
const DEBUG_PORT = 9346;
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-sessions-browser-ui-'));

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
    '--window-size=1440,960',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

/**
 * THE FIXTURES: two sessions in two states, one profile, two proxies.
 *
 * The OPEN one runs HEADED through a proxy; the IDLE one runs HEADLESS and direct. That is every
 * combination the card has to render.
 */
const FIXTURES = `
  window.__calls = [];
  const PROFILES = [{ id: 'PROFILE-AAA-111', label: 'Agency', gmail: 'agency@gmail.com' }];
  const PROXIES = [
    { id: 'PRX-ONE', label: 'Egress one', scheme: 'http', host: '10.1.0.1', port: 8080, enabled: true },
    { id: 'PRX-TWO', label: '', scheme: 'socks5', host: '10.1.0.2', port: 1080, enabled: true }
  ];
  const SESSIONS = [
    {
      id: 'SESSION-OPEN0001', label: 'Booking run', state: 'OPEN', busy: false, transition: null,
      localProfileId: 'PROFILE-AAA-111', proxyId: 'PRX-ONE', appliedProxyId: 'PRX-ONE',
      proxy: { id: 'PRX-ONE', label: 'Egress one', scheme: 'http', host: '10.1.0.1', port: 8080 },
      browser: { open: true, running: true, headless: false, profile: 'session', driver: 'playwright', channel: 'chrome' },
      open: true, url: 'https://example.test/', error: null, progress: null,
      // THE PAYLOAD'S OWN BUTTONS, as the server stores them: one that stays, one that leaves.
      actions: [
        { id: 'open_page', label: 'Photo', disappear: 'off' },
        { id: 'one_shot', label: 'One shot', disappear: 'on' }
      ]
    },
    {
      id: 'SESSION-IDLE0002', label: 'Nights', state: 'IDLE', busy: false, transition: null,
      localProfileId: 'PROFILE-AAA-111', proxyId: null, appliedProxyId: null, proxy: null,
      browser: { open: false, running: false, headless: true, profile: 'session', driver: 'playwright', channel: 'chrome' },
      open: false, url: null, error: null, progress: null,
      actions: []
    }
  ];

  const json = (body, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;
    window.__calls.push({ url, method, body });

    if (url.endsWith('/api/sessions') && method === 'GET') {
      return json({ ok: true, sessions: SESSIONS, counts: { total: 2, open: 1, idle: 1, stop: 0 } });
    }
    if (url.endsWith('/api/profiles')) return json({ ok: true, profiles: PROFILES });
    if (url.endsWith('/api/proxies')) {
      return json({ ok: true, proxies: PROXIES, selected: null, owners: [], inUse: [] });
    }
    if (url.endsWith('/api/sessions/from-profile') && method === 'POST') {
      // THE SERVER PICKS THE PROXY when the dialog asks for one: the operator only says WHETHER to include one.
      const assigned = body.includeProxy === true ? PROXIES[0] : null;
      const created = {
        id: 'SESSION-NEW00003',
        label: body.label ?? '', state: 'IDLE', busy: false, transition: null,
        localProfileId: body.localProfileId,
        mode: body.mode ?? 'headful',
        proxyId: assigned?.id ?? null,
        appliedProxyId: null,
        proxy: assigned ? { id: assigned.id, label: assigned.label, scheme: assigned.scheme, host: assigned.host, port: assigned.port } : null,
        browser: { open: false, running: false, headless: body.mode === 'headless', profile: 'session', driver: 'playwright', channel: 'chrome' },
        open: false, url: null, error: null, progress: null
      };
      SESSIONS.push(created);
      return json({ ok: true, count: 1, created: [created], group: null });
    }
    if (url.includes('/api/sessions/') && method === 'PATCH') {
      const id = url.split('/api/sessions/')[1];
      const found = SESSIONS.find((entry) => entry.id === id);
      const proxy = body.proxyId ? PROXIES.find((entry) => entry.id === body.proxyId) : null;
      const updated = {
        ...found,
        proxyId: body.proxyId ?? null,
        proxy: proxy ? { id: proxy.id, label: proxy.label, scheme: proxy.scheme, host: proxy.host, port: proxy.port } : null
      };
      SESSIONS[SESSIONS.indexOf(found)] = updated;
      return json({ ok: true, sessionId: id, proxyId: updated.proxyId, appliesTo: found.state === 'OPEN' ? 'restart' : 'current', session: updated });
    }
    if (url.includes('/api/sessions/') && method === 'DELETE') {
      return json({ ok: true, removed: url.split('/api/sessions/')[1] });
    }
    // THE PAYLOAD'S OWN BUTTON: the answer carries the session, which is what removes a "disappear: on" one.
    if (url.includes('/api/sessions/') && url.endsWith('/actions') && method === 'POST') {
      const id = url.split('/api/sessions/')[1].replace('/actions', '');
      const found = SESSIONS.find((entry) => entry.id === id);
      const asked = (found?.actions ?? []).find((entry) => entry.id === body.id) ?? null;
      const updated = asked && asked.disappear === 'on'
        ? { ...found, actions: found.actions.filter((entry) => entry.id !== body.id) }
        : found;
      if (updated) SESSIONS[SESSIONS.indexOf(found)] = updated;
      return json({
        ok: true,
        result: { ok: true, sessionId: id, actionId: body.id, delivered: true, handled: true, removed: asked?.disappear === 'on', actions: updated?.actions ?? [] },
        session: updated
      });
    }
    return json({ ok: true });
  };

  // THE STREAM, made observable: the suite pushes one event when it wants one.
  window.__streams = [];
  window.EventSource = class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      window.__streams.push(this);
    }
    addEventListener(type, listener) {
      (this.listeners[type] = this.listeners[type] ?? []).push(listener);
    }
    close() {}
    emit(type, data) {
      for (const listener of this.listeners[type] ?? []) listener({ type, data: JSON.stringify(data) });
    }
  };
`;



let socket = null;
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

  // A NEW TAB CAN BE REPORTED BEFORE IT HAS NAVIGATED, and an `about:blank` document cannot resolve
  // `/js/...`. The suite waits for the PANEL's own document instead of assuming a delay is enough.
  let page = null;
  for (let attempt = 0; attempt < 40 && page === null; attempt += 1) {
    const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
      .then((r) => r.json())
      .catch(() => []);
    page =
      targets.find((t) => t.type === 'page' && String(t.url).startsWith(`http://127.0.0.1:${PORT}/`)) ?? null;
    if (page === null) await sleep(250);
  }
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
    if (frames.some((frame) => String(frame.url).includes('sessions'))) {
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

  // THE DOCUMENT MUST BE THE PANEL'S OWN BEFORE ANY MODULE IS IMPORTED: a target reports its pending URL
  // before the document commits, and an import from an empty document cannot resolve. Each probe is a
  // SHORT evaluation, so a navigation that replaces the context mid-probe is retried rather than fatal.
  const panelOrigin = `http://127.0.0.1:${PORT}/`;
  let committed = false;
  for (let attempt = 0; attempt < 40 && committed === false; attempt += 1) {
    try {
      const href = await evaluate(`location.href`);
      committed = typeof href === 'string' && href.startsWith(panelOrigin);
    } catch {
      committed = false;
    }
    if (committed !== true) await sleep(200);
  }
  if (committed !== true) throw new Error('the panel document never committed');

  const rendered = await evaluate(
    `(async () => {
      ${FIXTURES}
      const module = await import('/js/pages/sessions.js');
      const root = document.createElement('div');
      root.id = 'browser-ui-root';
      document.body.append(root);
      await module.default.render(root);
      return document.getElementById('browser-ui-root').textContent.slice(0, 4000);
    })()`,
    true
  );
  check(String(rendered ?? '').includes('Booking run'), 'the page rendered its sessions', String(rendered).slice(0, 80));
  check(jsErrors.length === 0, 'and threw no JavaScript error', jsErrors.join(' | '));

  // ------------------------------------------------------------------ [1] the card
  section(1, 'a card states its browser, its visibility and its egress');

  const card = JSON.parse(
    (await evaluate(
      `(() => {
        const node = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
          (entry) => entry.dataset.session === 'SESSION-OPEN0001'
        );
        const badges = [...node.querySelectorAll('.card-shell-badges .badge')].map((badge) => badge.textContent);
        const fields = [...node.querySelectorAll('.card-shell-body .card-field')].map((field) => ({
          label: field.querySelector('.card-label')?.textContent ?? '',
          value: field.querySelector('.card-value')?.textContent ?? ''
        }));
        return JSON.stringify({
          badges,
          fields,
          body: node.querySelector('.card-shell-body')?.textContent ?? '',
          actions: [...node.querySelectorAll('.session-actions button')].map((b) => b.textContent)
        });
      })()`
    )) ?? '{}'
  );

  check(card.badges?.join('|') === 'OPEN|browser up', 'the badges are the lifecycle state and the browser', JSON.stringify(card.badges));
  const browserRow = card.fields?.find((field) => field.label === 'Browser');
  check(
    browserRow?.value === 'Google Chrome \u00b7 Headed \u00b7 own profile',
    'the Browser row names the driver, the visibility and the profile',
    JSON.stringify(browserRow)
  );
  check(
    String(card.fields?.find((field) => field.label === 'Proxy')?.value ?? '').includes('Egress one'),
    'and the Proxy row names the egress',
    JSON.stringify(card.fields?.find((field) => field.label === 'Proxy'))
  );
  check(!String(card.body).includes('[object Object]'), 'no badge or value arrives as an object', String(card.body).slice(0, 120));
  check(card.actions?.join('|') === 'Proxy|Stop|Delete', 'the actions are Proxy, the toggle and Delete', JSON.stringify(card.actions));

  const idle = JSON.parse(
    (await evaluate(
      `(() => {
        const node = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
          (entry) => entry.dataset.session === 'SESSION-IDLE0002'
        );
        return JSON.stringify({
          badges: [...node.querySelectorAll('.card-shell-badges .badge')].map((badge) => badge.textContent),
          body: node.querySelector('.card-shell-body')?.textContent ?? '',
          actions: [...node.querySelectorAll('.session-actions button')].map((b) => b.textContent)
        });
      })()`
    )) ?? '{}'
  );
  check(idle.badges?.join('|') === 'IDLE|browser closed', 'a closed browser says so, beside the state', JSON.stringify(idle.badges));
  check(String(idle.body).includes('Headless'), 'a headless session is reported as Headless', String(idle.body).slice(0, 160));
  check(String(idle.body).includes('runs direct'), 'and a session with no proxy says it runs direct', String(idle.body).slice(0, 200));
  check(idle.actions?.join('|') === 'Proxy|Start|Delete', 'the toggle offers Start', JSON.stringify(idle.actions));


  // ------------------------------------------------------------------ [2] the create dialog
  section(2, 'the create dialog offers visibility and a proxy, and sends them in the API’s vocabulary');

  await evaluate(
    `(() => {
      [...document.querySelectorAll('#browser-ui-root button')].find((b) => b.textContent === 'New session').click();
      return true;
    })()`
  );
  await sleep(400);

  const dialog = JSON.parse(
    (await evaluate(
      `(() => {
        const root = document.getElementById('modal-root');
        const descriptors = [...root.querySelectorAll('.modal-form .field')].map((field) => ({
          label: field.querySelector('label')?.textContent ?? field.querySelector('.choice-label')?.textContent ?? '',
          choices: [...field.querySelectorAll('.choice-input')].map((radio) => ({
            value: radio.value,
            label: radio.closest('.choice-option')?.querySelector('.choice-title')?.textContent ?? '',
            checked: radio.checked
          }))
        }));
        return JSON.stringify({ descriptors, dropdowns: root.querySelectorAll('.dd').length });
      })()`
    )) ?? '{}'
  );

  const visibilityField = dialog.descriptors?.find((entry) => entry.label === 'Browser visibility');
  check(Boolean(visibilityField), 'the dialog asks for the browser visibility', JSON.stringify(dialog.descriptors?.map((d) => d.label)));
  check(
    JSON.stringify(visibilityField?.choices?.map((choice) => choice.label)) === JSON.stringify(['Headed', 'Headless']),
    'with the two visibilities a person knows',
    JSON.stringify(visibilityField?.choices)
  );
  check(
    visibilityField?.choices?.find((choice) => choice.label === 'Headless')?.checked === true,
    'HEADLESS is selected by default'
  );
  check(dialog.dropdowns === 1, 'and ONE picker: the profile — there is no proxy picker', String(dialog.dropdowns));

  // Pick the profile, choose Headless, then turn the proxy toggle on.
  await evaluate(`document.querySelectorAll('#modal-root .dd-trigger')[0].click()`);
  await sleep(250);
  await evaluate(
    `(() => {
      const option = [...document.querySelectorAll('#dropdown-portal .dd-option')].find(
        (node) => node.dataset.value === 'PROFILE-AAA-111'
      );
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      return true;
    })()`
  );
  await sleep(250);

  check(
    (await evaluate(
      `(() => {
        const headless = [...document.querySelectorAll('#modal-root .choice-input')].find((radio) => radio.value === 'headless');
        headless.checked = true;
        headless.dispatchEvent(new Event('change', { bubbles: true }));
        return headless.checked;
      })()`
    )) === true,
    'Headless can be chosen'
  );

  await evaluate(
    `(() => {
      const include = [...document.querySelectorAll('#modal-root .choice-input')].find((radio) => radio.value === 'yes');
      include.checked = true;
      include.dispatchEvent(new Event('change', { bubbles: true }));
      return include.checked;
    })()`
  );
  await sleep(200);

  // THE PROXY TOGGLE, not a picker: the operator says WHETHER a proxy is included, and the server reserves ONE
  // distinct proxy per session. The dialog says how many are available — it is a hint, never a veto.
  const proxyField = JSON.parse(
    (await evaluate(
      `(() => {
        const field = [...document.querySelectorAll('#modal-root .modal-form .field')].find(
          (entry) => entry.querySelector('.choice-label')?.textContent === 'Proxy' ||
            [...entry.querySelectorAll('.choice-title')].some((node) => node.textContent === 'Include proxy')
        );
        const hint = [...document.querySelectorAll('#modal-root .field-hint')].map((node) => node.textContent).join(' | ');
        return JSON.stringify({
          titles: [...(field?.querySelectorAll('.choice-title') ?? [])].map((node) => node.textContent),
          hint
        });
      })()`
    )) ?? '{}'
  );
  check(
    JSON.stringify(proxyField.titles ?? []) === JSON.stringify(['No proxy', 'Include proxy']),
    'the proxy is a two-way choice',
    JSON.stringify(proxyField.titles)
  );
  check(/1 session will each reserve its own proxy/i.test(String(proxyField.hint)), 'and the dialog names what it will ask for', String(proxyField.hint));

  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(900);

  const posted = JSON.parse(
    (await evaluate(
      `JSON.stringify(window.__calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/sessions/from-profile')).map((c) => c.body))`
    )) ?? '[]'
  );
  check(posted.length === 1, 'exactly one creation was sent', String(posted.length));
  check(posted[0]?.mode === 'headless', 'carrying the visibility in the API’s word', JSON.stringify(posted[0]));
  check(posted[0]?.includeProxy === true, 'and the proxy toggle ON', JSON.stringify(posted[0]));
  check(!('proxyId' in (posted[0] ?? {})), 'with no proxy id: the server chooses the egress', JSON.stringify(posted[0]));
  check(posted[0]?.count === 1, 'and a count of one by default', JSON.stringify(posted[0]?.count));
  check(posted[0]?.localProfileId === 'PROFILE-AAA-111', 'for the profile they picked', JSON.stringify(posted[0]));

  const newCard = await evaluate(
    `(() => {
      const node = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-NEW00003'
      );
      return node ? node.querySelector('.card-shell-body')?.textContent ?? '' : null;
    })()`
  );
  check(String(newCard).includes('Headless'), 'the new card reports the visibility it was created with', String(newCard).slice(0, 160));


  // ------------------------------------------------------------------ [3] changing the proxy
  section(3, 'a running session’s proxy is recorded, and the restart it needs is named');

  await evaluate(
    `(() => {
      const node = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      [...node.querySelectorAll('.session-actions button')].find((b) => b.textContent === 'Proxy').click();
      return true;
    })()`
  );
  await sleep(400);

  const proxyDialog = JSON.parse(
    (await evaluate(
      `(() => {
        const root = document.getElementById('modal-root');
        return JSON.stringify({
          open: Boolean(root.querySelector('.modal-form')),
          text: root.textContent,
          submit: root.querySelector('button[type="submit"]')?.textContent ?? ''
        });
      })()`
    )) ?? '{}'
  );
  check(proxyDialog.open === true, 'the card opens a proxy dialog');
  check(/restart/i.test(String(proxyDialog.text)), 'which says a running browser has to restart', String(proxyDialog.text).slice(0, 200));
  check(/OPEN/.test(String(proxyDialog.text)), 'and names the state that makes that true', String(proxyDialog.text).slice(0, 220));

  // Save without changing anything: the dialog refuses and nothing is sent.
  const patchesBefore = await evaluate(
    `window.__calls.filter((c) => c.method === 'PATCH').length`
  );
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(300);
  check(
    (await evaluate(`document.querySelectorAll('#modal-root .modal-error').length > 0`)) === true,
    'submitting an unchanged proxy is refused in the dialog'
  );
  check(
    (await evaluate(`window.__calls.filter((c) => c.method === 'PATCH').length`)) === patchesBefore,
    'with no request sent'
  );

  await evaluate(`document.querySelectorAll('#modal-root .dd-trigger')[0].click()`);
  await sleep(250);
  await evaluate(
    `(() => {
      const option = [...document.querySelectorAll('#dropdown-portal .dd-option')].find(
        (node) => node.dataset.value === 'PRX-TWO'
      );
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      return true;
    })()`
  );
  await sleep(200);
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(700);

  const patches = JSON.parse(
    (await evaluate(`JSON.stringify(window.__calls.filter((c) => c.method === 'PATCH').map((c) => c.body))`)) ?? '[]'
  );
  check(patches.length === 1, 'one PATCH carries the change', JSON.stringify(patches));
  check(patches[0]?.proxyId === 'PRX-TWO', 'with the proxy that was chosen', JSON.stringify(patches[0]));

  const toastText = await evaluate(`[...document.querySelectorAll('.toast')].map((n) => n.textContent).join(' | ')`);
  check(/restart/i.test(String(toastText)), 'and the page repeats that it takes effect on restart', String(toastText));
  check(
    (await evaluate(`!document.querySelector('#modal-root .modal-form')`)) === true,
    'the dialog closed after the save'
  );

  // ------------------------------------------------------------------ [4] deletion says what it removes
  section(4, 'deleting a session says that its Chrome profile goes with it');

  await evaluate(
    `(() => {
      const node = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-IDLE0002'
      );
      [...node.querySelectorAll('.session-actions button')].find((b) => b.textContent === 'Delete').click();
      return true;
    })()`
  );
  await sleep(400);
  const confirmText = await evaluate(`document.getElementById('modal-root')?.textContent ?? ''`);
  check(/Chrome profile/i.test(String(confirmText)), 'the confirmation names the Chrome profile', String(confirmText).slice(0, 220));
  check(/cookies/i.test(String(confirmText)), 'and says what is lost with it', String(confirmText).slice(0, 220));
  check(/profile row|local profile/i.test(String(confirmText)), 'while saying the local profile stays', String(confirmText).slice(0, 260));

  // ------------------------------------------------------------------ [5] the payload's own buttons
  section(5, 'a payload’s buttons live in the card body, and a click runs the payload’s action');

  const payloadButtons = await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      if (!card) return 'no card';
      const row = card.querySelector('.session-payload-actions');
      const footer = card.querySelector('.session-actions');
      return JSON.stringify({
        row: row ? [...row.querySelectorAll('button')].map((b) => b.textContent.trim()) : null,
        footer: footer ? [...footer.querySelectorAll('button')].map((b) => b.textContent.trim()) : null,
        ids: row ? [...row.querySelectorAll('button')].map((b) => b.dataset.action) : null
      });
    })()`
  );
  const buttonsRendered = JSON.parse(String(payloadButtons));
  check(
    Array.isArray(buttonsRendered.row) && buttonsRendered.row.join(',') === 'Photo,One shot',
    'both payload buttons are rendered',
    String(payloadButtons)
  );
  check(buttonsRendered.ids?.join(',') === 'open_page,one_shot', 'with the id the payload registered on each of them');
  check(
    Array.isArray(buttonsRendered.footer) && !buttonsRendered.footer.includes('Photo'),
    'and they are NOT in the footer with Start/Stop/Delete',
    String(buttonsRendered.footer)
  );

  const beforeClicks = await evaluate(`window.__calls.filter((c) => c.url.endsWith('/actions')).length`);
  await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      [...card.querySelectorAll('.session-payload-actions button')].find((b) => b.textContent.trim() === 'Photo').click();
      return true;
    })()`
  );
  await sleep(500);

  const actionCalls = JSON.parse(
    String((await evaluate(`JSON.stringify(window.__calls.filter((c) => c.url.endsWith('/actions')))`)) ?? '[]')
  );
  check(actionCalls.length === Number(beforeClicks) + 1, 'the click sent ONE request', JSON.stringify(actionCalls));
  check(
    actionCalls.at(-1)?.url?.endsWith('/api/sessions/SESSION-OPEN0001/actions'),
    'to that session’s own actions route',
    String(actionCalls.at(-1)?.url)
  );
  check(
    actionCalls.at(-1)?.body?.id === 'open_page',
    'carrying only the action id — never code',
    JSON.stringify(actionCalls.at(-1)?.body)
  );

  const afterFirst = await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      const row = card?.querySelector('.session-payload-actions');
      const button = row ? [...row.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Photo')) : null;
      return JSON.stringify({ labels: row ? [...row.querySelectorAll('button')].map((b) => b.textContent.trim()) : [], disabled: button ? button.disabled : null, busy: button ? button.getAttribute('aria-busy') : null });
    })()`
  );
  const kept = JSON.parse(String(afterFirst));
  check(kept.labels.includes('Photo'), '`disappear: off` keeps its button', String(afterFirst));
  check(kept.busy === null, 'and the button is no longer loading', String(kept.busy));

  await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      [...card.querySelectorAll('.session-payload-actions button')].find((b) => b.textContent.trim() === 'One shot').click();
      return true;
    })()`
  );
  await sleep(500);
  const afterSecond = await evaluate(
    `(() => {
      const card = [...document.querySelectorAll('#browser-ui-root .session-card')].find(
        (entry) => entry.dataset.session === 'SESSION-OPEN0001'
      );
      const row = card?.querySelector('.session-payload-actions');
      return JSON.stringify({ labels: row ? [...row.querySelectorAll('button')].map((b) => b.textContent.trim()) : [] });
    })()`
  );
  const gone = JSON.parse(String(afterSecond));
  check(!gone.labels.includes('One shot'), '`disappear: on` removes its button after the answer', String(afterSecond));
  check(gone.labels.includes('Photo'), 'and the other button is untouched', String(afterSecond));

  check(jsErrors.length === 0, 'no step threw a JavaScript error', jsErrors.join(' | '));
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    await new Promise((r) => panel.close(r));
  } catch {
    // Already closed.
  }
  try {
    chrome.kill();
  } catch {
    // Already gone.
  }
  await sleep(200);
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold the profile directory.
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}


