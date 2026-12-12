/**
 * INTEGRATION, IN A REAL BROWSER: the Proxies page, as a user gets it.
 *
 * WHAT IS REAL: Chrome, the page module as the panel serves it, its DOM, its dialogs and its request
 * shapes. WHAT IS STUBBED: the `/api/proxies*` answers, so each state (a refused list, a confirmed
 * replacement) can be set up exactly.
 *
 * WHAT IT PROVES:
 *
 *   [1] the page RENDERS, with one textarea and no tab strip, and none of the removed controls (Add,
 *       Import, Export, Edit) exists anywhere;
 *   [2] the stored pool is still a compact grid of cards carrying the address, the credential marker and
 *       its owner — with NO Test action;
 *   [3] a refused list shows its line numbers and reasons, sends NO replace request, and leaves the pool
 *       exactly as it was;
 *   [4] a usable list is confirmed FIRST — the dialog says the stored proxies are replaced — and only an
 *       accepted confirmation sends the replace request;
 *   [5] a successful replacement clears the textarea and re-reads the pool;
 *   [6] nothing polls and nothing reloads.
 *
 * Run with: node test/integration/proxies-page.test.js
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
const PORT = 4619;
const DEBUG_PORT = 9349;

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-proxies-page-'));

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
    // THE WINDOW IS NOT ALWAYS IN FRONT: without these, Chrome throttles a hidden or occluded tab's timers to
    // once a minute, and a page that waits 1s for a re-read would look like a hung evaluate.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1440,960',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

/**
 * THE FIXTURES — four stored proxies (one disabled, one OWNED by a session) and two switchable answers:
 * `window.__preview` (the checked list) and `window.__replace` (what the apply route answers), so a test
 * can hold every state a real refusal produces.
 */
const FIXTURES = `
  window.__calls = [];
  window.__intervals = 0;
  const realSetInterval = window.setInterval;
  window.setInterval = (...args) => { window.__intervals += 1; return realSetInterval(...args); };

  window.__proxies = [
    { id: 'PRX-A', label: 'Alpha', url: 'http://10.0.0.1:8080', line: '10.0.0.1:8080',
      scheme: 'http', host: '10.0.0.1', port: 8080, enabled: true, hasPassword: true },
    { id: 'PRX-B', label: 'Beta', url: 'http://10.0.0.2:8080', line: '10.0.0.2:8080',
      scheme: 'http', host: '10.0.0.2', port: 8080, enabled: true, hasPassword: false },
    { id: 'PRX-C', label: 'Gamma', url: 'socks5://10.0.0.3:1080', line: '10.0.0.3:1080',
      scheme: 'socks5', host: '10.0.0.3', port: 1080, enabled: false, hasPassword: false },
    { id: 'PRX-D', label: 'Delta', url: 'http://10.0.0.4:3128', line: '10.0.0.4:3128',
      scheme: 'http', host: '10.0.0.4', port: 3128, enabled: true, hasPassword: true }
  ];
  window.__owners = [{ proxyId: 'PRX-D', ownerKey: 'PROFILE-AAA-BBB-CCC', sessionId: 'SESSION-DDDD4444', at: 'now' }];
  window.__selected = 'PRX-A';

  /** The formats the RUNTIME advertises — the page's selector is built from exactly this list. */
  window.__formats = [
    { id: 'host-port-user-pass', label: 'host:port:user:pass', example: 'gate.example.test:8080:operator:secret', scheme: false, credentials: true, decoded: false },
    { id: 'host-port-at-user-pass', label: 'host:port@user:pass', example: 'gate.example.test:8080@operator:secret', scheme: false, credentials: true, decoded: false },
    { id: 'scheme-host-port-user-pass', label: 'scheme://host:port:user:pass', example: 'http://gate.example.test:8080:operator:secret', scheme: true, credentials: true, decoded: false },
    { id: 'scheme-user-pass-at-host-port', label: 'scheme://user:pass@host:port', example: 'http://operator:secret@gate.example.test:8080', scheme: true, credentials: true, decoded: true },
    { id: 'scheme-host-port-at-user-pass', label: 'scheme://host:port@user:pass', example: 'socks5://gate.example.test:1080@operator:secret', scheme: true, credentials: true, decoded: false },
    { id: 'user-pass-at-host-port', label: 'user:pass@host:port', example: 'operator:secret@gate.example.test:8080', scheme: false, credentials: true, decoded: true },
    { id: 'host-port', label: 'host:port', example: 'gate.example.test:8080', scheme: false, credentials: false, decoded: false }
  ];

  // The NEXT preview/apply answers. Null means "usable" / "succeeds".
  window.__preview = null;
  window.__replace = null;
  // The NEXT delete answers. Null means "it worked".
  window.__deleteOne = null;
  window.__deleteAll = null;

  const json = (body, status) => Promise.resolve(new Response(JSON.stringify(body), {
    status: status || 200, headers: { 'content-type': 'application/json' }
  }));

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;
    window.__calls.push({ url, method, body });

    const list = () => ({
      ok: true, proxies: window.__proxies, selected: window.__selected,
      owners: window.__owners, inUse: window.__owners.map((o) => o.proxyId), formats: window.__formats
    });

    if (url.endsWith('/api/proxies') && method === 'GET') return json(list());

    // REMOVE ALL — the collection's own route. A refusal is switchable, so the page's error path can be checked.
    if (url.endsWith('/api/proxies') && method === 'DELETE') {
      if (window.__deleteAll) return json(window.__deleteAll);
      const removed = window.__proxies.length;
      window.__proxies = [];
      window.__owners = [];
      window.__selected = null;
      return json({ ok: true, removed, released: 0, releasedOwners: [], selected: null, proxies: [] });
    }

    // REMOVE ONE — its own record.
    if (/\\/api\\/proxies\\/[^/]+$/.test(url) && method === 'DELETE') {
      if (window.__deleteOne) return json(window.__deleteOne);
      const id = url.split('/').pop();
      const held = window.__owners.find((owner) => owner.proxyId === id) ?? null;
      window.__proxies = window.__proxies.filter((row) => row.id !== id);
      window.__owners = window.__owners.filter((owner) => owner.proxyId !== id);
      if (window.__selected === id) window.__selected = null;
      return json({ ok: true, removed: id, selected: window.__selected, releasedOwner: held ? { ownerKey: held.ownerKey, sessionId: held.sessionId } : null });
    }

    if (url.endsWith('/api/proxies/replace/preview')) {
      if (window.__preview) return json(window.__preview);
      return json({
        ok: true, error: null, message: null, format: 'host:port:user:pass',
        counts: { lines: 2, valid: 2, invalid: 0, duplicates: 0, blank: 1 },
        replacement: { stored: window.__proxies.length, incoming: 2, removesAll: true },
        valid: [{ line: 1, hasPassword: true }, { line: 2, hasPassword: true }],
        invalid: [], duplicates: []
      });
    }

    if (url.endsWith('/api/proxies/replace')) {
      if (window.__replace) return json(window.__replace);
      // A SUCCESSFUL replacement: the pool becomes the pasted two.
      window.__proxies = [
        { id: 'PRX-N1', label: '', url: 'http://203.0.113.10:8080', line: '203.0.113.10:8080',
          scheme: 'http', host: '203.0.113.10', port: 8080, enabled: true, hasPassword: true },
        { id: 'PRX-N2', label: '', url: 'http://203.0.113.11:8081', line: '203.0.113.11:8081',
          scheme: 'http', host: '203.0.113.11', port: 8081, enabled: true, hasPassword: true }
      ];
      window.__selected = null;
      return json({ ok: true, replaced: true, removed: 4, imported: 2, proxies: window.__proxies });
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
    if (frames.some((frame) => String(frame.url).includes('proxies.js'))) {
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
      socket.send(
        JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true } })
      );
      setTimeout(() => rej(new Error('evaluate timed out')), 20000);
    });

  // The page module, mounted on fixtures. Nothing of the shell's own routing is involved.
  await evaluate(
    `(async () => {
      ${FIXTURES}
      const module = await import('/js/pages/proxies.js');
      const root = document.createElement('div');
      root.id = 'proxies-test-root';
      document.body.append(root);
      await module.default.render(root);
    })()`,
    true
  );

  // ------------------------------------------------------------------ [1] the page, and what is gone
  section(1, 'the page renders: a format selector, one textarea, and none of the removed controls');

  const surface = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        rendered: Boolean(document.querySelector('#proxies-test-root .page-header')),
        errorState: Boolean(document.querySelector('#proxies-test-root .state-error')),
        textareas: document.querySelectorAll('#proxies-test-root textarea').length,
        tabs: document.querySelectorAll('#proxies-test-root .tabs').length,
        panels: document.querySelectorAll('#proxies-test-root .panel').length,
        buttons: [...document.querySelectorAll('#proxies-test-root button')].map((b) => b.textContent.trim()),
        fileInputs: document.querySelectorAll('#proxies-test-root input[type="file"]').length,
        count: document.querySelector('#proxies-test-root .field-hint')?.textContent ?? '',
        format: document.querySelector('#proxies-test-root .notice')?.textContent ?? '',
        picker: document.querySelector('#proxies-test-root .dd-label')?.textContent ?? '',
        pickerValue: document.querySelector('#proxies-test-root .dd-value')?.textContent ?? '',
        pickerOptions: window.__formats.map((entry) => entry.label),
        placeholder: document.querySelector('#proxies-test-root textarea')?.placeholder ?? ''
      })`
    )) ?? '{}'
  );

  check(surface.rendered === true, 'the page rendered its header');
  check(surface.errorState === false, 'and no error state — the page is available');
  check(surface.textareas === 1, 'exactly ONE input: the textarea', String(surface.textareas));
  check(surface.tabs === 0, 'the tab strip is gone', String(surface.tabs));
  check(surface.fileInputs === 0, 'no file picker exists any more', String(surface.fileInputs));
  check(
    surface.buttons.every((label) => !/^Add proxy$|Export|Import|Choose \.txt/i.test(label)),
    'no Add / Import / Export control exists',
    JSON.stringify(surface.buttons)
  );
  check(surface.buttons.includes('Replace proxy pool'), 'the replacement action is the page’s one primary control', JSON.stringify(surface.buttons));
  check(
    surface.buttons.every((label) => !/^(Use as default|Clear default|Rotate default)$/.test(label)),
    'and NONE of the removed default actions exists anywhere',
    JSON.stringify(surface.buttons)
  );
  check(surface.buttons.includes('Remove all'), 'the pool offers Remove all', JSON.stringify(surface.buttons));
  check(/4 proxies stored now/.test(surface.count), 'the current proxy count is stated', surface.count.slice(0, 90));
  check(!/\bof \d+ stored\b/.test(surface.count), 'with NO ceiling in the sentence', surface.count.slice(0, 90));
  check(/selected format/i.test(surface.format), 'and the notice says the format is the operator’s choice', surface.format.slice(0, 90));

  // THE FORMAT SELECTOR: every shape the runtime advertises, in its order, with the first one chosen.
  check(/input format/i.test(surface.picker), 'a format selector is offered, labelled', surface.picker);
  check(surface.pickerValue === 'host:port:user:pass', 'defaulting to the shape the page used to assume', surface.pickerValue);
  check(/gate\.example\.test:8080:operator:secret/.test(surface.placeholder), 'the textarea shows an example of THAT shape', surface.placeholder.slice(0, 60));


  // ------------------------------------------------------------------ [1b] the rack
  section('1b', 'the rack: one slot per stored proxy, in the pool’s order, and it is the page’s first band');

  const rack = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        panels: [...document.querySelectorAll('#proxies-test-root .panel')].map((n) => n.querySelector('.panel-title, h2')?.textContent?.trim() ?? ''),
        firstPanelTitle: document.querySelector('#proxies-test-root .panel')?.querySelector('.panel-title, h2')?.textContent?.trim() ?? '',
        slots: [...document.querySelectorAll('#proxies-test-root .rack-slot')].map((n) => ({
          class: n.className,
          title: n.getAttribute('title') ?? ''
        })),
        label: document.querySelector('#proxies-test-root .rack')?.getAttribute('aria-label') ?? '',
        pagerHost: Boolean(document.querySelector('#proxies-test-root .rack-pager')),
        tally: [...document.querySelectorAll('#proxies-test-root .tally')].map((n) => ({
          value: n.querySelector('.tally-value')?.textContent ?? '',
          label: n.querySelector('.tally-label')?.textContent ?? ''
        })),
        schemes: [...document.querySelectorAll('#proxies-test-root .scheme-chip')].map((n) => n.textContent.trim()),
        focusable: document.querySelectorAll('#proxies-test-root .rack button, #proxies-test-root .rack [tabindex]').length
      })`
    )) ?? '{}'
  );

  check(rack.slots.length === 4, 'four stored proxies are four slots', String(rack.slots.length));
  check(
    rack.slots.map((slot) => (slot.title.match(/10\.0\.0\.(\d)/) ?? [])[1]).join('') === '1234',
    'in the pool’s own order',
    JSON.stringify(rack.slots.map((slot) => slot.title))
  );
  check(rack.slots[0].class.includes('is-default'), 'the default proxy is the one carrying the bar', rack.slots[0].class);
  check(
    rack.slots[3].class.includes('is-in-use'),
    'the proxy a session holds is the lit one',
    rack.slots[3].class
  );
  check(
    rack.slots[1].class.includes('is-idle') && rack.slots[1].class.includes('is-in-use') === false,
    'an enabled proxy nobody is out through is idle',
    rack.slots[1].class
  );
  check(rack.slots[2].class.includes('is-disabled'), 'a switched-off proxy is dim, and keeps its slot', rack.slots[2].class);
  check(
    rack.label === '4 stored proxies: 1 in use, 2 idle, 1 disabled',
    'the rack states the pool in words, for a screen reader',
    rack.label
  );
  check(
    JSON.stringify(rack.tally) ===
      JSON.stringify([
        { value: '4', label: 'Stored' },
        { value: '3', label: 'Enabled' },
        { value: '1', label: 'In use' },
        { value: '2', label: 'Idle' }
      ]),
    'the instrument line counts what the slots show',
    JSON.stringify(rack.tally)
  );
  check(
    rack.schemes.join(',') === 'http3,socks51',
    'the schemes present are read off the records',
    JSON.stringify(rack.schemes)
  );
  check(rack.focusable === 0, 'the rack is a picture, not a stack of buttons', String(rack.focusable));
  check(
    rack.panels[0] === 'Replace the proxy pool' && rack.panels[1] === 'The pool' && rack.panels[2] === 'Stored proxies',
    'the page reads composer -> pool -> records',
    JSON.stringify(rack.panels)
  );
  check(rack.pagerHost === true, 'and the strip is mounted on the shared gallery, pager host and all');

  section(2, 'the stored pool: compact cards with the address, the credential marker and the owner');

  const cards = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        count: document.querySelectorAll('#proxies-test-root .proxy-card').length,
        addresses: [...document.querySelectorAll('#proxies-test-root .proxy-card .record-subtitle')].map((n) => n.textContent.trim()),
        bodies: [...document.querySelectorAll('#proxies-test-root .proxy-card .card-shell-body')].map((n) => n.textContent),
        actions: [...document.querySelectorAll('#proxies-test-root .proxy-card button')].map((b) => b.textContent.trim()),
        testAction: [...document.querySelectorAll('#proxies-test-root button')].some((b) => /^test/i.test(b.textContent.trim()))
      })`
    )) ?? '{}'
  );

  check(cards.count === 4, 'all four stored proxies are cards', String(cards.count));
  check(cards.addresses.some((line) => /10\.0\.0\.1:8080/.test(line)), 'a card shows its address', JSON.stringify(cards.addresses));
  check(cards.addresses.some((line) => /credential stored/i.test(line)), 'and marks a stored credential without printing it');
  check(cards.bodies.some((body) => /SESSION-DDDD4444/.test(body)), 'the owned proxy names the session holding it');
  check(cards.testAction === false, 'no Test action exists anywhere on the page');

  // ------------------------------------------------------------------ [2b] smooth: nodes survive
  section('2b', 'a re-read keeps every card that did not change — no rebuild, no blink');

  const stability = JSON.parse(
    (await evaluate(
      `(async () => {
        const cardOf = (id) => [...document.querySelectorAll('#proxies-test-root .proxy-card')].find((c) => c.dataset.proxy === id);
        // Mark the two cards this action must NOT touch.
        const untouched = ['PRX-C', 'PRX-D'].map(cardOf);
        const before = untouched.map((node) => node?.dataset.proxy ?? 'missing');
        window.__kept = untouched;

        // A REFUSED Remove all re-reads the pool (the server refused, so nothing changed) — a re-read driven from the
        // page, which is what this section is about.
        window.__deleteAll = { ok: false, error: 'session_active', message: 'an automation run is in flight' };
        const bulk = [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Remove all');
        bulk.click();
        const accept = await new Promise((resolve) => {
          const started = Date.now();
          const tick = () => {
            const found = [...document.querySelectorAll('#modal-root .modal button')].find((b) => b.textContent.trim().startsWith('Remove '));
            if (found) return resolve(found);
            if (Date.now() - started > 4000) return resolve(null);
            setTimeout(tick, 50);
          };
          tick();
        });
        if (accept) accept.click();

        // Watch the grid while the re-read lands: it must never empty out.
        let emptiest = 99;
        for (let tick = 0; tick < 40; tick += 1) {
          const count = document.querySelectorAll('#proxies-test-root .proxy-card').length;
          emptiest = Math.min(emptiest, count);
          await new Promise((r) => setTimeout(r, 25));
        }
        window.__deleteAll = null;

        const now = [...document.querySelectorAll('#proxies-test-root .proxy-card')];
        return JSON.stringify({
          before,
          emptiest,
          count: now.length,
          identical: window.__kept.every((node) => node && now.indexOf(node) >= 0),
          stillSameRefs: window.__kept.map((node) => node?.dataset.proxy ?? 'missing'),
          toast: [...document.querySelectorAll('.toast')].map((n) => n.textContent).join(' | ')
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(stability.count === 4, 'the pool still shows four cards after the re-read', String(stability.count));
  check(stability.emptiest === 4, 'and NEVER emptied on the way (no loading state, no blink)', String(stability.emptiest));
  check(stability.identical === true, 'the two unaffected cards are the SAME DOM nodes', JSON.stringify(stability.stillSameRefs));
  check(/not removed/i.test(stability.toast ?? ''), 'and the refusal was reported, not swallowed', String(stability.toast));

  // ------------------------------------------------------------------ [2c] the format selector
  section('2c', 'the format selector decides the shape, and travels with the request');

  const picking = JSON.parse(
    (await evaluate(
      `(async () => {
        const trigger = document.querySelector('#proxies-test-root .dd-trigger');
        trigger.click();
        await new Promise((r) => setTimeout(r, 200));
        const options = [...document.querySelectorAll('#dropdown-portal .dd-option')];
        const values = options.map((n) => n.dataset.value);
        const setSize = options[0]?.getAttribute('aria-setsize') ?? '';
        // THE LIST IS PAGED (six per page), so a shape on page one is enough to prove the choice works.
        const scheme = options.find((n) => n.dataset.value === 'scheme-user-pass-at-host-port');
        if (scheme) scheme.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 250));
        const value = document.querySelector('#proxies-test-root .dd-value')?.textContent ?? '';
        const placeholder = document.querySelector('#proxies-test-root textarea')?.placeholder ?? '';
        const hint = [...document.querySelectorAll('#proxies-test-root .field-hint')].map((n) => n.textContent).join(' | ');
        return JSON.stringify({ values, setSize, value, placeholder, hint });
      })()`,
      true
    )) ?? '{}'
  );

  check(
    (picking.values ?? []).length === 6 && (picking.values ?? []).includes('scheme-user-pass-at-host-port'),
    'the selector pages its list, and offers the scheme shapes on the first page',
    JSON.stringify(picking.values)
  );
  check(picking.setSize === '7', 'while saying how many shapes it holds in total', String(picking.setSize));
  check(picking.value === 'scheme://user:pass@host:port', 'choosing one shows it on the trigger', String(picking.value));
  check(
    /operator:secret@gate\.example\.test:8080/.test(String(picking.placeholder)),
    'and the textarea now shows THAT shape as its example',
    String(picking.placeholder).slice(0, 60)
  );
  check(/read as scheme:\/\/user:pass@host:port/i.test(String(picking.hint)), 'with a sentence saying how every line will be read', String(picking.hint).slice(0, 140));
  check(/URL-decoded/.test(String(picking.hint)), 'and that this shape decodes its credentials', String(picking.hint).slice(0, 160));

  // BACK TO THE FIRST SHAPE, so the sections that follow paste what their fixtures describe.
  await evaluate(
    `(async () => {
      document.querySelector('#proxies-test-root .dd-trigger').click();
      await new Promise((r) => setTimeout(r, 150));
      const first = [...document.querySelectorAll('#dropdown-portal .dd-option')].find((n) => n.dataset.value === 'host-port-user-pass');
      if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 150));
      return true;
    })()`,
    true
  );

  // ------------------------------------------------------------------ [2d] the record's dialog
  section('2d', 'a record opens its own dialog: every fact the client holds, and the one action it offers');

  const details = JSON.parse(
    (await evaluate(
      `(async () => {
        const row = [...document.querySelectorAll('#proxies-test-root .proxy-card')].find((n) => n.dataset.proxy === 'PRX-A');
        const button = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Details');
        button.focus();
        button.click();
        await new Promise((r) => setTimeout(r, 400));
        const modal = document.querySelector('#modal-root .modal');
        const text = modal?.textContent ?? '';
        const result = {
          opened: Boolean(modal),
          title: modal?.querySelector('.modal-title')?.textContent ?? '',
          body: modal?.querySelector('.modal-body')?.textContent ?? '',
          labels: [...(modal?.querySelectorAll('.card-label') ?? [])].map((n) => n.textContent.trim()),
          buttons: [...(modal?.querySelectorAll('button') ?? [])].map((b) => (b.textContent || b.getAttribute('aria-label') || '').trim()),
          credentials: /operator:secret|secret/i.test(text),
          rowStillThere: document.querySelectorAll('#proxies-test-root .proxy-card').length
        };
        // CLOSING RESTORES FOCUS to the button that opened it.
        modal?.querySelector('.modal-close')?.click();
        await new Promise((r) => setTimeout(r, 400));
        result.closed = Boolean(document.querySelector('#modal-root .modal'));
        result.focusBack = document.activeElement?.textContent?.trim() ?? '';
        return JSON.stringify(result);
      })()`,
      true
    )) ?? '{}'
  );

  check(details.opened === true, 'the row opens a dialog');
  check(details.title === 'Alpha', 'titled with the record’s own name', details.title);
  check(/http:\/\/10\.0\.0\.1:8080/.test(details.body), 'the address, in full', details.body.slice(0, 80));
  check(/Stored on this machine/.test(details.body), 'the credential MARKER, never the credential', details.body.slice(0, 200));
  check(/PRX-A/.test(details.body), 'and the record’s id, for a support call', details.body.slice(-80));
  check(details.labels.includes('Holder') && details.labels.includes('Default'), 'the facts are the shared label-over-value rows', JSON.stringify(details.labels));
  check(details.body.includes('Yes'), 'the default is stated as a fact', details.body.slice(0, 120));
  check(details.credentials === false, 'no credential value is rendered anywhere in it');
  check(details.buttons.includes('Remove'), 'and the one action it offers is the row’s own Remove', JSON.stringify(details.buttons));
  check(details.rowStillThere === 4, 'closing changes nothing');
  check(details.closed === false, 'the dialog closes when asked');
  check(details.focusBack === 'Details', 'and focus goes back to the button that opened it', details.focusBack);

  // ------------------------------------------------------------------ [3] a refused list
  section(3, 'a refused list names its lines and writes NOTHING');

  const refused = JSON.parse(
    (await evaluate(
      `(async () => {
        // The server refuses line 2 and line 4, with a reason for each.
        window.__preview = {
          ok: false,
          error: 'invalid_file',
          message: '2 lines are not a usable proxy (line 2, line 4); nothing has been written',
          counts: { lines: 4, valid: 2, invalid: 2, duplicates: 0, blank: 0 },
          capacity: { limit: 50, stored: 4, addable: 46 },
          replacement: { stored: 4, incoming: 2, removesAll: true },
          valid: [],
          invalid: [
            { line: 2, text: '10.0.0.9', problems: ['expected host:port:user:pass (four colon-separated fields), found 2'] },
            { line: 4, text: '10.0.0.8:0:***:***', problems: ['the port must be a number between 1 and 65535, got "0"'] }
          ],
          duplicates: []
        };
        const area = document.querySelector('#proxies-test-root textarea');
        area.value = '203.0.113.10:8080:u:p\\n10.0.0.9\\n203.0.113.11:8081:u:p\\n10.0.0.8:0:u:p';
        const button = [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Replace proxy pool');
        button.click();
        await new Promise((r) => setTimeout(r, 400));
        return JSON.stringify({
          problems: [...document.querySelectorAll('#proxies-test-root .proxy-problems li')].map((li) => li.textContent),
          message: document.querySelector('#proxies-test-root .notice.is-error')?.textContent ?? '',
          modal: Boolean(document.querySelector('#modal-root .modal')),
          replaceCalls: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).length,
          textarea: document.querySelector('#proxies-test-root textarea').value,
          cards: document.querySelectorAll('#proxies-test-root .proxy-card').length
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(refused.problems.length === 2, 'each bad line is listed', JSON.stringify(refused.problems));
  check(refused.problems.some((line) => /^line 2/.test(line)), 'the first is named by number', JSON.stringify(refused.problems));
  check(refused.problems.some((line) => /^line 4/.test(line)), 'and the second too');
  check(refused.problems.some((line) => /four colon-separated fields/.test(line)), 'with the reason it cannot be used');
  check(refused.problems.some((line) => /port must be a number/.test(line)), 'including an invalid port');
  check(/nothing was changed/i.test(refused.message), 'and the page says nothing was changed', refused.message);
  check(refused.modal === false, 'no confirmation was offered for a refused list');
  check(refused.replaceCalls === 0, 'NO replace request was sent', String(refused.replaceCalls));
  check(refused.textarea.startsWith('203.0.113.10'), 'the pasted text is kept, so it can be fixed');
  check(refused.cards === 4, 'and the stored pool is untouched', String(refused.cards));


  // ------------------------------------------------------------------ [4] the confirmation
  section(4, 'a usable list is confirmed BEFORE anything is replaced, and a cancel writes nothing');

  const confirming = JSON.parse(
    (await evaluate(
      `(async () => {
        window.__preview = null;   // the default answer: two usable lines
        window.__replace = null;
        const area = document.querySelector('#proxies-test-root textarea');
        area.value = '203.0.113.10:8080:user:pass\\n203.0.113.11:8081:user:pass';
        const button = [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Replace proxy pool');
        button.click();
        await new Promise((r) => setTimeout(r, 500));
        const modal = document.querySelector('#modal-root .modal');
        return JSON.stringify({
          modal: Boolean(modal),
          title: modal?.querySelector('.modal-title')?.textContent ?? '',
          body: modal?.querySelector('.modal-text')?.textContent ?? '',
          buttons: [...(modal?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim()),
          replaceCalls: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).length,
          previewCalls: window.__calls.filter((c) => c.url.endsWith('/replace/preview')).length
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(confirming.previewCalls >= 1, 'the list was checked first', String(confirming.previewCalls));
  check(confirming.modal === true, 'a confirmation dialog opened');
  check(/Replace the proxy pool/i.test(confirming.title), 'titled for the replacement', confirming.title);
  check(/will be REMOVED and replaced/i.test(confirming.body), 'and it states that the stored proxies are replaced', confirming.body.slice(0, 140));
  check(/4 stored proxies/.test(confirming.body), 'naming how many are stored now', confirming.body.slice(0, 140));
  check(/Nothing is merged/i.test(confirming.body), 'and that nothing is merged', confirming.body.slice(0, 200));
  check(confirming.replaceCalls === 0, 'NO replacement has been sent while the dialog is open', String(confirming.replaceCalls));

  const cancelled = JSON.parse(
    (await evaluate(
      `(async () => {
        const cancel = [...document.querySelectorAll('#modal-root .modal button')].find((b) => b.textContent.trim() === 'Cancel');
        cancel.click();
        await new Promise((r) => setTimeout(r, 300));
        return JSON.stringify({
          modal: Boolean(document.querySelector('#modal-root .modal')),
          message: [...document.querySelectorAll('#proxies-test-root .notice')].map((n) => n.textContent).join(' | '),
          replaceCalls: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).length,
          textarea: document.querySelector('#proxies-test-root textarea').value,
          cards: document.querySelectorAll('#proxies-test-root .proxy-card').length
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(cancelled.modal === false, 'Cancel closes the dialog');
  check(cancelled.replaceCalls === 0, 'and sends nothing', String(cancelled.replaceCalls));
  check(/cancelled/i.test(cancelled.message), 'the page says the replacement was cancelled', cancelled.message);
  check(cancelled.textarea.length > 0, 'the pasted text is still there');
  check(cancelled.cards === 4, 'and the pool is unchanged', String(cancelled.cards));


  // ------------------------------------------------------------------ [5] the replacement
  section(5, 'a confirmed replacement replaces the whole pool, and only then clears the textarea');

  const replaced = JSON.parse(
    (await evaluate(
      `(async () => {
        const button = [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Replace proxy pool');
        button.click();
        // Accept the confirmation once it appears.
        const accept = await new Promise((resolve) => {
          const started = Date.now();
          const tick = () => {
            const found = [...document.querySelectorAll('#modal-root .modal button')].find((b) => b.textContent.trim() === 'Replace pool');
            if (found) return resolve(found);
            if (Date.now() - started > 4000) return resolve(null);
            setTimeout(tick, 100);
          };
          tick();
        });
        if (accept) accept.click();
        await new Promise((r) => setTimeout(r, 800));
        return JSON.stringify({
          replaceCalls: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).length,
          sent: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).map((c) => c.body?.text ?? '').join(''),
          sentFormat: window.__calls.filter((c) => c.url.endsWith('/api/proxies/replace')).map((c) => c.body?.format ?? '').join(''),
          textarea: document.querySelector('#proxies-test-root textarea').value,
          cards: [...document.querySelectorAll('#proxies-test-root .proxy-card .record-subtitle')].map((n) => n.textContent.trim()),
          message: [...document.querySelectorAll('#proxies-test-root .notice')].map((n) => n.textContent).join(' | '),
          count: document.querySelector('#proxies-test-root .field-hint')?.textContent ?? ''
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(replaced.replaceCalls === 1, 'exactly ONE replace request was sent', String(replaced.replaceCalls));
  check(/203\.0\.113\.10:8080:user:pass/.test(replaced.sent), 'carrying the pasted text unchanged', replaced.sent.slice(0, 80));
  check(replaced.sentFormat === 'host-port-user-pass', 'and the SELECTED format with it', String(replaced.sentFormat));
  check(replaced.textarea === '', 'the textarea is cleared only after the server confirmed');
  check(replaced.cards.length === 2, 'the pool now holds the pasted two', String(replaced.cards.length));
  check(replaced.cards.some((line) => /203\.0\.113\.10:8080/.test(line)), 'and the new proxies are the ones listed');
  check(/replaced the pool/i.test(replaced.message), 'the page reports the replacement', replaced.message.slice(0, 120));
  check(/2 proxies stored now/.test(replaced.count), 'and the count follows the new pool', replaced.count);

  // ------------------------------------------------------------------ [6] remove ONE
  section(6, 'Remove takes ONE proxy: it asks first, and the other cards keep their nodes');

  const removingOne = JSON.parse(
    (await evaluate(
      `(async () => {
        const cards = () => [...document.querySelectorAll('#proxies-test-root .proxy-card')];
        const keep = cards().find((card) => card.dataset.proxy === 'PRX-N2');
        window.__keep = keep;
        const bulkBefore = window.__calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/api/proxies')).length;
        const press = async (label) => {
          const card = cards().find((c) => c.dataset.proxy === 'PRX-N1');
          [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === label).click();
        };
        const waitFor = async (test) =>
          new Promise((resolve) => {
            const started = Date.now();
            const tick = () => {
              const found = test();
              if (found) return resolve(found);
              if (Date.now() - started > 4000) return resolve(null);
              setTimeout(tick, 50);
            };
            tick();
          });

        // 1. CANCEL first: the dialog names the address and nothing is deleted.
        await press('Remove');
        const dialog = await waitFor(() => document.querySelector('#modal-root .modal'));
        const title = dialog?.querySelector('.modal-title')?.textContent ?? '';
        const body = dialog?.querySelector('.modal-text')?.textContent ?? '';
        const buttons = [...(dialog?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim());
        [...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Cancel')?.click();
        await new Promise((r) => setTimeout(r, 300));
        const afterCancel = cards().length;

        // 2. ACCEPT: exactly one DELETE for that record, and the card goes in place.
        await press('Remove');
        const accept = await waitFor(() =>
          [...document.querySelectorAll('#modal-root .modal button')].find((b) => b.textContent.trim() === 'Remove')
        );
        if (accept) accept.click();
        await new Promise((r) => setTimeout(r, 700));

        return JSON.stringify({
          title,
          body,
          buttons,
          afterCancel,
          cards: cards().map((card) => card.dataset.proxy),
          keptNode: cards().includes(window.__keep),
          recordDeletes: window.__calls.filter((c) => c.method === 'DELETE' && c.url.includes('/api/proxies/')).length,
          bulkDeletes: window.__calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/api/proxies')).length - bulkBefore,
          toast: [...document.querySelectorAll('.toast')].map((n) => n.textContent).join(' | '),
          count: document.querySelector('#proxies-test-root .field-hint')?.textContent ?? ''
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(/Remove proxy/i.test(removingOne.title ?? ''), 'a confirmation is asked for, titled for the removal', String(removingOne.title));
  check(/203\.0\.113\.10:8080/.test(removingOne.body ?? ''), 'naming the address that goes', String(removingOne.body).slice(0, 120));
  check(
    /refuse to (run|start)/i.test(removingOne.body ?? ''),
    'and stating what a session still using it will do',
    String(removingOne.body).slice(0, 200)
  );
  check(removingOne.afterCancel === 2, 'cancelling removes nothing', String(removingOne.afterCancel));
  check(removingOne.recordDeletes === 1, 'exactly ONE delete was sent, for that record', String(removingOne.recordDeletes));
  check(removingOne.bulkDeletes === 0, 'and none for the collection', String(removingOne.bulkDeletes));
  check(
    JSON.stringify(removingOne.cards) === JSON.stringify(['PRX-N2']),
    'the accepted removal took exactly its own card',
    JSON.stringify(removingOne.cards)
  );
  check(removingOne.keptNode === true, 'and the other card is the SAME node (a targeted update)', String(removingOne.keptNode));
  check(/removed/i.test(removingOne.toast ?? ''), 'the removal is reported', String(removingOne.toast));
  check(/1 proxy stored now/.test(removingOne.count), 'and the count follows it', removingOne.count.slice(0, 80));

  // ------------------------------------------------------------------ [7] remove ALL
  section(7, 'Remove all: it asks with the COUNT, and an accepted removal empties the pool');

  const removingAll = JSON.parse(
    (await evaluate(
      `(async () => {
        const bulk = () => [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Remove all');
        const waitFor = async (test) =>
          new Promise((resolve) => {
            const started = Date.now();
            const tick = () => {
              const found = test();
              if (found) return resolve(found);
              if (Date.now() - started > 4000) return resolve(null);
              setTimeout(tick, 50);
            };
            tick();
          });

        bulk().click();
        const dialog = await waitFor(() => document.querySelector('#modal-root .modal'));
        // THE COLLECTION DELETES BEFORE THIS POINT (a refused one earlier in the suite) are not this section's.
        const before = window.__calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/api/proxies')).length;
        const title = dialog?.querySelector('.modal-title')?.textContent ?? '';
        const body = dialog?.querySelector('.modal-text')?.textContent ?? '';
        const confirmLabel = [...(dialog?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim());
        [...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Cancel')?.click();
        await new Promise((r) => setTimeout(r, 250));
        const afterCancel = document.querySelectorAll('#proxies-test-root .proxy-card').length;

        // THE BUTTON IS BUSY WHILE ITS DIALOG IS OPEN, so wait for it to be pressable again before the second click.
        const ready = await waitFor(() => {
          const node = bulk();
          return node && node.disabled === false ? node : null;
        });
        if (ready) ready.click();
        // NO BACKSLASHES IN THIS SCRIPT: a template literal would eat them, so the count is checked as a number.
        const isCountedRemove = (node) => {
          const label = node.textContent.trim();
          return label.startsWith('Remove ') && Number.isFinite(Number(label.slice('Remove '.length)));
        };
        const accept = await waitFor(() =>
          [...document.querySelectorAll('#modal-root .modal button')].find((node) => isCountedRemove(node))
        );
        if (accept) accept.click();
        await new Promise((r) => setTimeout(r, 800));

        return JSON.stringify({
          title,
          body,
          confirmLabel,
          afterCancel,
          cards: document.querySelectorAll('#proxies-test-root .proxy-card').length,
          empty: Boolean(document.querySelector('#proxies-test-root .state-empty')),
          deletes: window.__calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/api/proxies')).length - before,
          toast: [...document.querySelectorAll('.toast')].map((n) => n.textContent).join(' | ')
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(/Remove all proxies/i.test(removingAll.title ?? ''), 'Remove all asks first, with its own title', String(removingAll.title));
  check(/All 1 stored proxy/i.test(removingAll.body ?? ''), 'and states HOW MANY proxies go', String(removingAll.body).slice(0, 120));
  check(
    (removingAll.confirmLabel ?? []).includes('Remove 1'),
    'the confirm button carries the count too',
    JSON.stringify(removingAll.confirmLabel)
  );
  check(removingAll.afterCancel === 1, 'cancelling removes nothing', String(removingAll.afterCancel));
  check(removingAll.deletes === 1, 'exactly ONE collection delete was sent', String(removingAll.deletes));
  check(removingAll.cards === 0, 'the accepted removal leaves no card', String(removingAll.cards));
  check(removingAll.empty === true, 'and the pool shows its empty state', String(removingAll.empty));
  check(/removed/i.test(removingAll.toast ?? ''), 'the removal is reported', String(removingAll.toast));

  // ------------------------------------------------------------------ [8] no polling, no reload
  section(8, 'nothing polls, nothing reloads, and no step threw');

  const runtime = JSON.parse(
    (await evaluate(
      `JSON.stringify({
        intervals: window.__intervals,
        location: location.pathname,
        requests: window.__calls.length
      })`
    )) ?? '{}'
  );

  check(runtime.intervals === 0, 'no repeating timer was created', String(runtime.intervals));
  check(runtime.location === '/index.html', 'the document never navigated', runtime.location);
  check(jsErrors.length === 0, 'no step threw a JavaScript error', jsErrors.join(' | '));

  // ------------------------------------------------------------------ [9] the rack's pagination
  section(9, 'the rack pages the pool with the SHARED control, three rows at a time');

  const paging = JSON.parse(
    (await evaluate(
      `(async () => {
        // A pool far bigger than one page: one page holds the columns the panel lays out, times THREE.
        const many = [];
        for (let i = 0; i < 240; i += 1) {
          many.push({
            id: 'PRX-B' + String(i).padStart(3, '0'),
            label: 'Gate ' + i,
            url: 'http://10.9.0.' + (i % 250) + ':9000',
            line: '10.9.0.' + (i % 250) + ':9000',
            scheme: i % 7 === 0 ? 'socks5' : 'http',
            host: '10.9.0.' + (i % 250),
            port: 9000,
            enabled: i % 11 !== 0,
            hasPassword: false
          });
        }
        window.__proxies = many;
        window.__owners = [];
        window.__selected = null;
        // A replacement re-reads the pool; the fixture answers it, so the pool above is what comes back.
        window.__preview = null;
        window.__replace = { ok: true, replaced: true, removed: 0, imported: many.length };

        const area = document.querySelector('#proxies-test-root textarea');
        area.value = '203.0.113.10:8080:user:pass';
        [...document.querySelectorAll('#proxies-test-root button')].find((b) => b.textContent.trim() === 'Replace proxy pool').click();
        await new Promise((r) => setTimeout(r, 300));
        [...document.querySelectorAll('#modal-root .modal-actions .btn')].find((b) => /Replace pool/i.test(b.textContent)).click();
        await new Promise((r) => setTimeout(r, 700));

        // THE RACK RE-MEASURES ITSELF when the pool changes, so the reading is taken once the strip has settled
        // (the slot count and the column count agree) rather than mid-reflow.
        const grid = document.querySelector('#proxies-test-root .rack');
        const columnsOf = () => getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
        for (let tick = 0; tick < 40; tick += 1) {
          await new Promise((r) => setTimeout(r, 50));
          if (document.querySelectorAll('#proxies-test-root .rack-slot').length === columnsOf() * 3) break;
        }

        const columns = columnsOf();
        const page1 = [...document.querySelectorAll('#proxies-test-root .rack-slot')];
        const nav = document.querySelector('#proxies-test-root .rack-pager .pagination');
        const info = nav?.querySelector('.pagination-info')?.textContent ?? '';
        const next = [...(nav?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Next');
        const firstBefore = page1[0]?.getAttribute('title') ?? '';
        next?.click();
        await new Promise((r) => setTimeout(r, 400));
        const page2 = [...document.querySelectorAll('#proxies-test-root .rack-slot')];
        const columns2 = columnsOf();
        return JSON.stringify({
          total: many.length,
          columns,
          columns2,
          slots: page1.length,
          capacity: columns * 3,
          capacity2: columns2 * 3,
          navTag: nav?.tagName ?? '',
          info,
          info2: document.querySelector('#proxies-test-root .rack-pager .pagination-info')?.textContent ?? '',
          nextDisabled: next ? next.disabled : null,
          movedOn: page2[0]?.getAttribute('title') !== firstBefore,
          page2Slots: page2.length,
          rows: new Set(page2.map((node) => Math.round(node.getBoundingClientRect().top))).size,
          tally: document.querySelector('#proxies-test-root .tally-value')?.textContent ?? ''
        });
      })()`,
      true
    )) ?? '{}'
  );

  check(paging.navTag === 'NAV', 'the rack is paged by the shared control', paging.navTag);
  check(/Page 1 of \d+/.test(paging.info), 'which names the page it is on', paging.info);
  check(
    new RegExp(`${paging.total} proxies in the pool`).test(paging.info),
    'and how many proxies it is paging through',
    paging.info
  );
  check(paging.slots === paging.capacity, 'one page holds exactly THREE rows of slots', `${paging.slots} of ${paging.capacity}`);
  check(paging.slots < paging.total, 'so a big pool is never drawn all at once', `${paging.slots} of ${paging.total}`);
  check(paging.nextDisabled === false, 'and Next is offered');
  check(/Page 2 of/.test(paging.info2) && paging.movedOn === true, 'clicking it draws the next page', paging.info2);
  check(paging.rows === 3, 'which is THREE rows of marks, on the page it moved to', String(paging.rows));
  check(
    paging.page2Slots > paging.columns2 * 2,
    'filled past the second row, so the third is really used',
    `${paging.page2Slots} over ${paging.columns2} columns`
  );
  check(paging.tally === String(paging.total), 'while the counts still describe the WHOLE pool', paging.tally);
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
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

