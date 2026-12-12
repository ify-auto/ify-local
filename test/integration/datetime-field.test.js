/**
 * INTEGRATION, IN A REAL BROWSER: a `datetime` variable, end to end.
 *
 * WHAT IS REAL: Chrome, the Profiles page module as the panel serves it, the group dialog it opens, the
 * custom picker inside that dialog, its DOM, and the request the page sends. WHAT IS STUBBED: the
 * `/api/profiles/:id/variables` answers, so the DECLARATIONS can be exactly what a manifest would write —
 * nothing in the page or the picker is stubbed, and nothing in this file tells the picker which variable it
 * belongs to.
 *
 * WHAT IT PROVES:
 *
 *   1. a `datetime` declaration renders the custom picker (a calendar and day buttons), at two depths of
 *      the declaration tree, while the NUMBER beside it is still a number input;
 *   2. pressing days and adding a time works in the browser, per day, and the value shown is the picker's;
 *   3. `Update` sends the canonical `[{ date, times }]` array for that declaration and NOTHING for the
 *      neighbouring field;
 *   4. a `required` datetime with no day refuses to save, and the dialog stays open;
 *   5. the page throws no JavaScript error doing any of it.
 *
 * Run with: node test/integration/datetime-field.test.js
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
const PORT = 4631;
const DEBUG_PORT = 9361;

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-datetime-field-'));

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
 * THE FIXTURES — what a manifest would have produced, declaration by declaration.
 *
 * `watcher.slots` and `booking.available` are `datetime`; `watcher.minute` is a NUMBER beside one of them,
 * so "the other types are untouched" is visible in the same dialog. `watcher.slots` already holds one day,
 * which is also what makes the calendar open on that month.
 */
const FIXTURES = `
  // THE CLOCK IS PINNED: "today" is 15 December 2026, 09:00 local.
  //
  // The panel reads the clock through \`new Date()\` and its own LOCAL getters, so pinning \`Date\` pins the
  // window (no past days, no passed times today) for the whole suite — without a single production change and
  // without waiting for a real midnight.
  const RealDate = Date;
  const FIXED_NOW = new RealDate(2026, 11, 15, 9, 0, 0).getTime();
  class PinnedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(FIXED_NOW);
      else super(...args);
    }
    static now() {
      return FIXED_NOW;
    }
  }
  window.Date = PinnedDate;
  window.__fixedNow = FIXED_NOW;

  window.__calls = [];
  window.__profiles = [
    {
      id: 'PROFILE-DT-AAA-BBB', label: 'Dates', gmail: 'dates@gmail.com',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', extensions: []
    }
  ];
  window.__declaration = function (path, type, required, value) {
    return {
      path: path,
      name: path.split('.').pop(),
      group: path.slice(0, path.lastIndexOf('.')),
      type: type,
      required: required,
      options: null,
      label: null,
      description: null,
      fileType: null,
      accept: null,
      editable: true,
      configured: value !== null && value !== undefined,
      value: value === undefined ? null : value
    };
  };
  window.__variables = [
    window.__declaration('watcher.slots', 'datetime', false, [{ date: '2026-12-20', times: [] }]),
    window.__declaration('watcher.minute', 'number', false, null),
    window.__declaration('booking.available', 'datetime', true, null)
  ];

  // THE SAME DECLARATIONS, in the document the Variables PAGE reads (a declared tree plus its values).
  window.__pageVariables = {
    ok: true,
    payload: { id: 'blsify', version: '1.0.0' },
    section: 'schema.variables',
    declared: {
      watcher: { slots: { type: 'datetime', required: false }, minute: { type: 'number' } },
      schedule: { open: { type: 'datetime', required: false } }
    },
    values: { watcher: { slots: [{ date: '2026-12-20', times: [] }] } },
    rootPresent: true,
    validation: { ok: true, errors: [] }
  };

  const json = (body) => Promise.resolve(new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' }
  }));

  window.fetch = function (input, init) {
    init = init || {};
    const url = typeof input === 'string' ? input : String(input.url || input);
    const method = String(init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
    window.__calls.push({ url: url, method: method, body: body });

    if (url.endsWith('/api/profiles') && method === 'GET') {
      return json({ ok: true, profiles: window.__profiles, limits: { total: 500 } });
    }
    // THE OTHER HOST: the Variables page reads its own document, with the DECLARED tree and the values.
    if (url.indexOf('/api/variables') !== -1) {
      if (method === 'PUT') return json({ ok: true, result: {}, variables: window.__pageVariables });
      if (method === 'DELETE') return json({ ok: true, result: {}, variables: window.__pageVariables });
      return json({
        ok: true,
        profile: { source: 'root', localProfileId: null },
        variables: window.__pageVariables
      });
    }
    if (url.indexOf('/variables') !== -1) {
      if (method === 'PUT') return json({ ok: true, variable: null });
      if (method === 'DELETE') return json({ ok: true, cleared: true });
      const rest = url.split('/api/profiles/')[1] || '';
      const id = decodeURIComponent(rest.split('/variables')[0] || '');
      const found = window.__profiles.filter(function (entry) { return entry.id === id; })[0] || null;
      return json({
        ok: true,
        profile: found,
        payload: { id: 'blsify', version: '1.0.0' },
        variables: window.__variables,
        validation: { ok: true, errors: [] },
        unavailable: null,
        message: null
      });
    }
    return json({ ok: true });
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
    // A fault in the page OR in the picker is a fault in this feature, so both are collected.
    if (frames.some((frame) => /profiles\.js|datetime-picker\.js|core\/datetime\.js/.test(String(frame.url)))) {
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

  /** Raw CDP: `evaluate` cannot resize the viewport, and the dialog's fit is measured against one. */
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

  // THE PAGE MUST HAVE LANDED before anything is imported: on a cold start Chrome can still be on
  // `about:blank`, and a module specifier resolves against that document's (absent) origin.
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

  // The page module, mounted on the fixtures. Nothing of the shell's own routing is involved.
  await evaluate(
    `(async () => {
      ${FIXTURES}
      document.getElementById('modal-root')?.replaceChildren();
      const root = document.createElement('div');
      root.id = 'datetime-test-root';
      document.body.append(root);
      const module = await import('/js/pages/profiles.js');
      await module.default.render(root);
      return true;
    })()`,
    true
  );
  await sleep(300);

  // THE ONE WAY a profile is chosen: its Variables action.
  await evaluate(
    `[...document.querySelectorAll('#datetime-test-root .profile-card button')]
      .find((node) => node.textContent.trim() === 'Variables').click()`
  );
  await sleep(700);

  // ------------------------------------------------------------ [1] the manifest's groups
  section(1, 'one card per declared group, named by the manifest and nothing else');

  const groups = await evaluate(`(() => {
    const panel = [...document.querySelectorAll('#datetime-test-root .tab-panel')].find((node) => !node.hidden);
    return [...(panel?.querySelectorAll('.variable-group-card') ?? [])].map((card) => ({
      key: card.dataset.group,
      title: card.querySelector('.variable-name')?.textContent ?? '',
      fields: card.querySelector('.variable-value')?.textContent ?? ''
    }));
  })()`);
  check(groups.length === 2, 'the two declared groups are two cards', JSON.stringify(groups));
  check(groups.map((group) => group.key).join(',') === 'watcher,booking', 'in schema order', JSON.stringify(groups.map((g) => g.key)));
  check(groups[0].title === 'Watcher' && groups[1].title === 'Booking', 'titled from their own keys', JSON.stringify(groups.map((g) => g.title)));

  // -------------------------------------------------- [2] the picker, from the declaration
  section(2, 'the Watcher dialog renders the custom picker for `datetime` and a number for `number`');

  await evaluate(`document.querySelector('#datetime-test-root .variable-group-card[data-group="watcher"] .variable-action').click()`);
  await sleep(400);

  const watcher = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    const days = [...root.querySelectorAll('.dtp-day')].filter((node) => !node.className.includes('is-blank'));
    return {
      title: root.querySelector('.modal-title')?.textContent ?? '',
      labels: [...root.querySelectorAll('.modal-form .field > label')].map((node) => node.textContent.trim()),
      pickers: root.querySelectorAll('.dtp').length,
      calendar: root.querySelectorAll('.dtp-calendar').length,
      month: root.querySelector('.dtp-title')?.textContent ?? '',
      days: days.length,
      selected: days.filter((node) => node.getAttribute('aria-pressed') === 'true').map((node) => node.dataset.date),
      items: root.querySelectorAll('.dtp-item').length,
      wholeDay: root.querySelectorAll('.dtp-whole').length,
      numberInputs: root.querySelectorAll('.modal-form input[type="number"]').length,
      dateInputs: root.querySelectorAll('.modal-form input[type="date"]').length
    };
  })()`);

  check(watcher.title === 'Watcher', 'the dialog is the Watcher group', watcher.title);
  check(watcher.pickers === 1, 'ONE date & time picker, for the one datetime declaration', String(watcher.pickers));
  check(watcher.calendar === 1 && watcher.days === 31, 'it draws a calendar of the stored month', `${watcher.calendar}/${watcher.days}`);
  check(watcher.month === 'December 2026', 'and opens on the month the stored day belongs to', watcher.month);
  check(JSON.stringify(watcher.selected) === '["2026-12-20"]', 'the stored day is already selected', JSON.stringify(watcher.selected));
  check(watcher.items === 1 && watcher.wholeDay === 1, 'and listed as a whole day', `${watcher.items}/${watcher.wholeDay}`);
  check(watcher.numberInputs === 1, 'the `number` beside it is still a number input', String(watcher.numberInputs));
  check(watcher.dateInputs === 0, 'and no browser date input was introduced', String(watcher.dateInputs));
  check(watcher.labels.join('|') === 'Slots|Minute', 'both declarations are labelled by their own names', watcher.labels.join('|'));

  // --------------------------------------------- [2b] the window the calendar is limited to
  section('2b', 'a day before today is disabled, today and later are not');

  const window = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    const day = (date) => root.querySelector('.dtp-day[data-date="' + date + '"]');
    const read = (date) => {
      const node = day(date);
      return node ? { disabled: node.disabled, aria: node.getAttribute('aria-disabled'), today: node.className.indexOf('is-today') !== -1 } : null;
    };
    return {
      fixed: new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0'),
      first: read('2026-12-01'),
      yesterday: read('2026-12-14'),
      today: read('2026-12-15'),
      tomorrow: read('2026-12-16'),
      stored: read('2026-12-20')
    };
  })()`);
  check(window.fixed === '2026-12-15', 'the browser’s clock is the PINNED one for this suite', window.fixed);
  check(window.first?.disabled === true, 'the first of the month (past) is disabled');
  check(window.yesterday?.disabled === true, 'and so is yesterday', JSON.stringify(window.yesterday));
  check(window.yesterday?.aria === 'true', 'announced as disabled to assistive technology');
  check(window.today?.disabled === false, 'TODAY is selectable', JSON.stringify(window.today));
  check(window.today?.today === true, 'and marked as today', JSON.stringify(window.today));
  check(window.tomorrow?.disabled === false, 'tomorrow is selectable');
  check(window.stored?.disabled === false, 'and the stored day (later this month) too');

  // A past day cannot be ADDED, even by calling the handler the browser would refuse to run.
  const pastClick = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    const node = root.querySelector('.dtp-day[data-date="2026-12-14"]');
    node.click();
    return [...root.querySelectorAll('.dtp-item')].map((row) => row.dataset.item);
  })()`);
  check(
    JSON.stringify(pastClick) === '["2026-12-20"]',
    'pressing a past day adds nothing to the selection',
    JSON.stringify(pastClick)
  );

  // -------------------------------------- [2c] today's own times: the clock decides what is left
  section('2c', 'on TODAY, a time the clock has passed cannot be chosen — and later ones can');

  const todaySelector = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('.dtp-day[data-date="2026-12-15"]').click();
    root.querySelector('[data-open-clock="2026-12-15"]').click();
    const off = (selector) => [...root.querySelectorAll(selector)].filter((node) => node.disabled).map((node) => node.textContent.trim());
    return {
      hoursOff: off('.dtp-parts-hour [data-hour]'),
      hour09: root.querySelector('[data-hour="09"]')?.disabled,
      hour23: root.querySelector('[data-hour="23"]')?.disabled,
      minutesBeforeNine: off('.dtp-parts-minute [data-minute]').length
    };
  })()`);
  check(
    JSON.stringify(todaySelector.hoursOff) === JSON.stringify(['00', '01', '02', '03', '04', '05', '06', '07', '08']),
    'at 09:00 the hours before this one are disabled',
    JSON.stringify(todaySelector.hoursOff)
  );
  check(todaySelector.hour09 === false, 'the current hour is offered');
  check(todaySelector.hour23 === false, 'and the last hour of the day');

  const todayMinutes = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('[data-hour="09"]').click();
    const all = [...root.querySelectorAll('.dtp-parts-minute [data-minute]')];
    return {
      total: all.length,
      disabled: all.filter((node) => node.disabled).length,
      first30: root.querySelector('[data-minute="00"]')?.disabled,
      last59: root.querySelector('[data-minute="59"]')?.disabled
    };
  })()`);
  check(todayMinutes.total === 60, 'all sixty minutes are on the page', String(todayMinutes.total));
  check(todayMinutes.disabled === 0, 'and at the current hour NONE of them has passed yet', String(todayMinutes.disabled));
  check(todayMinutes.first30 === false && todayMinutes.last59 === false, '09:00 and 09:59 are both available');

  await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('[data-clock-cancel="2026-12-15"]').click();
    root.querySelector('[data-remove-date="2026-12-15"]').click();
    return true;
  })()`);
  const backToStored = await evaluate(`[...document.querySelectorAll('#modal-root .dtp-item')].map((row) => row.dataset.item)`);
  check(JSON.stringify(backToStored) === '["2026-12-20"]', 'and today can be taken off again', JSON.stringify(backToStored));

  // ---------------------------------- [2d] a STORED value that no longer fits is trimmed and SAID
  section('2d', 'a stored day that has passed is trimmed on load, and the control says what it removed');

  const stale = await evaluate(`(async () => {
    const module = await import('/js/components/datetime-picker.js');
    const picker = module.createDatetimePicker({
      value: [
        { date: '2026-12-10', times: [] },
        { date: '2026-12-15', times: ['08:00', '11:00'] },
        { date: '2026-12-20', times: ['09:00'] }
      ],
      label: 'stale'
    });
    picker.root.id = 'stale-picker';
    document.body.append(picker.root);
    const note = picker.root.querySelector('.dtp-stale');
    const result = {
      value: picker.read(),
      noteShown: note.hidden !== true,
      note: note.textContent.trim(),
      pastDisabled: picker.root.querySelector('.dtp-day[data-date="2026-12-10"]').disabled
    };
    picker.root.remove();
    return result;
  })()`, true);
  check(
    JSON.stringify(stale.value) ===
      JSON.stringify([
        { date: '2026-12-15', times: ['11:00'] },
        { date: '2026-12-20', times: ['09:00'] }
      ]),
    'the past day is gone and today keeps only its future times',
    JSON.stringify(stale.value)
  );
  check(stale.noteShown === true, 'a notice states that something was removed');
  check(/1 date/.test(stale.note) && /1 time/.test(stale.note), 'and names exactly what went', stale.note);

  // ---------------------------------------------- [3] choosing a time, in the real dialog
  section(3, 'a time is CHOSEN from the selector — hour, minute, confirm — and never typed');

  const picked = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('.dtp-day[data-date="2026-12-21"]').click();
    root.querySelector('.dtp-day[data-date="2026-12-25"]').click();
    root.querySelector('.dtp-day[data-date="2026-12-21"]').click();
    return {
      items: [...root.querySelectorAll('.dtp-item')].map((node) => node.dataset.item),
      selected: [...root.querySelectorAll('.dtp-day[aria-pressed="true"]')].map((node) => node.dataset.date)
    };
  })()`);
  check(
    JSON.stringify(picked.items) === '["2026-12-20","2026-12-21","2026-12-25"]',
    'a day is added, and pressing it twice does not duplicate it',
    JSON.stringify(picked.items)
  );
  check(
    JSON.stringify(picked.selected) === '["2026-12-20","2026-12-21","2026-12-25"]',
    'the calendar marks all three',
    JSON.stringify(picked.selected)
  );

  const pickTime = (date, hour, minute) =>
    evaluate(`(() => {
      const root = document.getElementById('modal-root');
      const open = root.querySelector('[data-clock="${date}"]');
      if (!open) root.querySelector('[data-open-clock="${date}"]').click();
      root.querySelector('[data-hour="${hour}"]').click();
      root.querySelector('[data-minute="${minute}"]').click();
      root.querySelector('[data-clock-confirm="${date}"]').click();
      return true;
    })()`);

  const selector = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('[data-open-clock="2026-12-21"]').click();
    const panel = root.querySelector('.dtp-clock');
    return {
      open: Boolean(panel),
      hours: panel?.querySelectorAll('[data-hour]').length ?? 0,
      minutes: panel?.querySelectorAll('[data-minute]').length ?? 0,
      preview: panel?.querySelector('[data-clock-preview]')?.textContent.trim() ?? '',
      confirmDisabled: panel?.querySelector('[data-clock-confirm]')?.disabled ?? null,
      typed: panel?.querySelectorAll('input, textarea, select').length ?? 0,
      editing: Boolean(root.querySelector('.dtp-item.is-editing'))
    };
  })()`);
  check(selector.open === true, 'pressing Add time opens the day’s own selector');
  check(selector.hours === 24, 'with every hour', String(selector.hours));
  check(selector.minutes === 60, 'and every minute — all sixty of them', String(selector.minutes));
  check(selector.preview === '--:--' && selector.confirmDisabled === true, 'starting empty, with Confirm disabled');
  check(selector.typed === 0, 'and NOTHING to type into', String(selector.typed));
  check(selector.editing === true, 'the day being edited says so');

  const previewed = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('[data-hour="23"]').click();
    root.querySelector('[data-minute="59"]').click();
    const confirm = root.querySelector('[data-clock-confirm="2026-12-21"]');
    return { preview: root.querySelector('[data-clock-preview]').textContent.trim(), label: confirm.textContent.trim(), disabled: confirm.disabled };
  })()`);
  check(previewed.preview === '23:59', 'the preview is the exact HH:MM that will be stored', previewed.preview);
  check(previewed.label === 'Add 23:59' && previewed.disabled === false, 'and the button names it');

  await evaluate(`document.getElementById('modal-root').querySelector('[data-clock-cancel="2026-12-21"]').click()`);
  const cancelled = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      open: Boolean(root.querySelector('.dtp-clock')),
      chips: [...root.querySelectorAll('.dtp-item[data-item="2026-12-21"] .dtp-chip-time')].map((n) => n.textContent.trim())
    };
  })()`);
  check(cancelled.open === false, 'Cancel closes the selector');
  check(cancelled.chips.length === 0, 'without adding the chosen time');

  await pickTime('2026-12-21', '10', '30');
  await sleep(150);
  await pickTime('2026-12-21', '09', '00');
  await sleep(150);
  await pickTime('2026-12-25', '08', '45');
  await sleep(150);

  const timed = await evaluate(`(() => {
    const chipsOf = (date) => [...document.querySelectorAll('#modal-root .dtp-item[data-item="' + date + '"] .dtp-chip-time')]
      .map((node) => node.textContent.trim());
    return {
      first: chipsOf('2026-12-20'),
      second: chipsOf('2026-12-21'),
      third: chipsOf('2026-12-25'),
      wholeDay: document.querySelectorAll('#modal-root .dtp-whole').length
    };
  })()`);
  check(JSON.stringify(timed.second) === '["09:00","10:30"]', 'a day holds several times, in clock order', JSON.stringify(timed.second));
  check(JSON.stringify(timed.third) === '["08:45"]', 'another day holds its own', JSON.stringify(timed.third));
  check(timed.first.length === 0 && timed.wholeDay === 1, 'and the day with no times is still a whole day');

  const refused = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    root.querySelector('[data-open-clock="2026-12-21"]').click();
    root.querySelector('[data-hour="09"]').click();
    root.querySelector('[data-minute="00"]').click();
    root.querySelector('[data-clock-confirm="2026-12-21"]').click();
    return {
      chips: [...root.querySelectorAll('.dtp-item[data-item="2026-12-21"] .dtp-chip-time')].map((n) => n.textContent.trim()),
      note: root.querySelector('.dtp-note')?.textContent ?? ''
    };
  })()`);
  check(JSON.stringify(refused.chips) === '["09:00","10:30"]', 'a time the day already holds is refused, not duplicated', JSON.stringify(refused.chips));
  check(/already/.test(refused.note), 'and the day says so', refused.note);
  await evaluate(`document.getElementById('modal-root').querySelector('[data-clock-cancel="2026-12-21"]').click()`);

  // ------------------------------------------------------------- [4] what Update sends
  section(4, 'Update delivers the canonical array, and nothing for the field beside it');

  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(700);

  const updated = await evaluate(`(() => {
    const writes = window.__calls
      .filter((call) => call.method === 'PUT')
      .map((call) => ({ url: call.url, path: call.body?.path, value: call.body?.value }));
    return { writes: writes, open: Boolean(document.querySelector('#modal-root form')) };
  })()`);

  check(updated.writes.length === 1, 'ONE write is sent, for the one field that has a value', JSON.stringify(updated.writes));
  check(updated.writes[0]?.path === 'watcher.slots', 'and it is the declared datetime path', String(updated.writes[0]?.path));
  check(Array.isArray(updated.writes[0]?.value), 'the value travelling is a real ARRAY', JSON.stringify(updated.writes[0]?.value));
  check(
    JSON.stringify(updated.writes[0]?.value) ===
      JSON.stringify([
        { date: '2026-12-20', times: [] },
        { date: '2026-12-21', times: ['09:00', '10:30'] },
        { date: '2026-12-25', times: ['08:45'] }
      ]),
    'holding the days and their times, sorted, exactly as the contract defines them',
    JSON.stringify(updated.writes[0]?.value)
  );
  check(typeof updated.writes[0]?.value !== 'string', 'it is not a JSON-encoded string');
  check(updated.open === false, 'and the dialog closed once the server accepted it');

  // ------------------------------------------------------- [5] a required datetime
  section(5, 'a `required` datetime with no day refuses to save');

  await evaluate(`document.querySelector('#datetime-test-root .variable-group-card[data-group="booking"] .variable-action').click()`);
  await sleep(400);
  await evaluate(`window.__calls = []`);
  await evaluate(`document.querySelector('#modal-root button[type="submit"]').click()`);
  await sleep(500);

  const required = await evaluate(`(() => {
    const root = document.getElementById('modal-root');
    return {
      open: Boolean(root.querySelector('form')),
      message: root.querySelector('.modal-message, .form-error, .state-msg, .notice')?.textContent ?? '',
      pickers: root.querySelectorAll('.dtp').length,
      writes: window.__calls.filter((call) => call.method === 'PUT').map((call) => call.body?.path)
    };
  })()`);
  check(required.pickers === 1, 'the required declaration is the same picker', String(required.pickers));
  check(required.open === true, 'the dialog stays open');
  check(/required/i.test(required.message), 'and says a value is required', required.message);
  check(required.writes.length === 0, 'nothing is written while the required day is missing', JSON.stringify(required.writes));

  // A whole day with NO TIMES satisfies it — the same rule the server applies.
  await evaluate(`document.querySelector('#modal-root .dtp-day:not(.is-blank):not(:disabled)')?.click()`);
  await sleep(200);
  const chosenAny = await evaluate(`document.querySelectorAll('#modal-root .dtp-item').length`);
  check(chosenAny >= 1, 'a day can be picked in the required dialog too', String(chosenAny));
  await evaluate(`document.getElementById('modal-root').querySelector('.modal-close').click()`);
  await sleep(200);

  // ------------------------------------------------------------ [6] the dialog's own layout
  section(6, 'the hosting dialog is measured by its content and never leaves the window');

  const measure = () =>
    evaluate(`(() => {
      const modal = document.querySelector('#modal-root .modal');
      const body = modal.querySelector('.modal-body');
      const calendar = modal.querySelector('.dtp-calendar');
      const cells = [...modal.querySelectorAll('.dtp-day')].filter((node) => !node.className.includes('is-blank'));
      const chip = modal.querySelector('.dtp-chip');
      const clock = modal.querySelector('.dtp-clock');
      const rect = modal.getBoundingClientRect();
      const cellBox = cells[0]?.getBoundingClientRect() ?? null;
      const item = modal.querySelector('.dtp-item');
      return {
        variant: [...modal.classList].join(' '),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
        vw: window.innerWidth,
        vh: window.innerHeight,
        bodyClient: body.clientWidth,
        bodyScroll: body.scrollWidth,
        bodyClientHeight: body.clientHeight,
        bodyScrollHeight: body.scrollHeight,
        overflowY: getComputedStyle(body).overflowY,
        calendarWidth: calendar ? Math.round(calendar.getBoundingClientRect().width) : 0,
        cellWidth: cellBox ? Math.round(cellBox.width) : 0,
        cellHeight: cellBox ? Math.round(cellBox.height) : 0,
        chipFits: chip ? chip.getBoundingClientRect().right <= rect.right : true,
        clockFits: clock ? clock.getBoundingClientRect().right <= rect.right : true,
        bodyPadLeft: Math.round(parseFloat(getComputedStyle(body).paddingLeft)),
        timesGap: item ? Math.round(parseFloat(getComputedStyle(item).rowGap)) : 0
      };
    })()`);

  // Open the group again, so the dialog is measured with a calendar, days and times in it.
  await evaluate(`document.querySelector('#datetime-test-root .variable-group-card[data-group="watcher"] .variable-action').click()`);
  await sleep(400);
  const wide = await measure();

  check(wide.variant.includes('modal-auto'), 'the group dialog is the content-sized variant', wide.variant);
  check(wide.right <= wide.vw + 1 && wide.left >= -1, 'it stays inside the window horizontally', JSON.stringify(wide));
  check(
    Math.abs(wide.left - (wide.vw - wide.right)) <= 2,
    'and stays centred in it',
    JSON.stringify([wide.left, wide.right, wide.vw])
  );
  check(wide.bottom <= wide.vh + 1 && wide.top >= -1, 'and vertically', JSON.stringify([wide.top, wide.bottom, wide.vh]));
  check(wide.width > 600, 'its width follows its content, not the 540px default', String(wide.width));
  check(wide.cellWidth >= 28 && wide.cellHeight >= 30, 'a calendar cell stays readable', `${wide.cellWidth}x${wide.cellHeight}`);
  check(wide.chipFits, 'a selected time is not clipped');
  check(wide.bodyScroll <= wide.bodyClient + 1, 'the body needs no horizontal scroll', `${wide.bodyScroll}/${wide.bodyClient}`);
  check(wide.bodyPadLeft >= 20, 'the body keeps comfortable padding', String(wide.bodyPadLeft));
  check(wide.timesGap >= 8, 'and a day card keeps a real gap between its rows', String(wide.timesGap));

  // A time selector open inside the dialog must still be fully inside it.
  await evaluate(`document.querySelector('#modal-root').querySelector('[data-open-clock="2026-12-20"]').click()`);
  await sleep(250);
  const withSelector = await measure();
  check(withSelector.clockFits, 'the open time selector stays inside the dialog');
  check(
    withSelector.right <= withSelector.vw + 1 && withSelector.bottom <= withSelector.vh + 1,
    'and opening it does not push the dialog out of the window',
    JSON.stringify([withSelector.right, withSelector.bottom])
  );

  // All sixty minutes are offered by a bounded grid that scrolls, not by shrinking the cells.
  const parts = await evaluate(`(() => {
    const grid = document.querySelector('#modal-root .dtp-parts-minute');
    const cell = grid?.querySelector('[data-minute]')?.getBoundingClientRect() ?? null;
    return {
      overflowY: grid ? getComputedStyle(grid).overflowY : '',
      scrollHeight: grid?.scrollHeight ?? 0,
      clientHeight: grid?.clientHeight ?? 0,
      cellHeight: cell ? Math.round(cell.height) : 0,
      count: grid?.querySelectorAll('[data-minute]').length ?? 0
    };
  })()`);
  check(parts.count === 60, 'the minute grid holds all sixty', String(parts.count));
  check(['auto', 'scroll'].includes(parts.overflowY), 'it scrolls inside the dialog', parts.overflowY);
  check(parts.scrollHeight > parts.clientHeight, 'because it is taller than the room it keeps', `${parts.scrollHeight}/${parts.clientHeight}`);
  check(parts.cellHeight >= 24, 'and a minute cell is never compressed', String(parts.cellHeight));
  await evaluate(`document.querySelector('#modal-root').querySelector('[data-clock-cancel="2026-12-20"]').click()`);
  await sleep(150);

  // A SHORT viewport: the dialog must not exceed it, and the body must scroll instead of clipping.
  await send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 480, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  const short = await measure();
  check(short.height <= short.vh + 1, 'the dialog never grows past the viewport height', `${short.height}/${short.vh}`);
  check(short.bottom <= short.vh + 1, 'and stays fully on screen', JSON.stringify([short.bottom, short.vh]));
  check(['auto', 'scroll'].includes(short.overflowY), 'the body is the part that scrolls', short.overflowY);
  check(
    short.bodyScrollHeight > short.bodyClientHeight,
    'so nothing is clipped — there is simply more to scroll',
    `${short.bodyScrollHeight}/${short.bodyClientHeight}`
  );

  // A NARROW viewport: one column, still readable, still inside.
  await send('Emulation.setDeviceMetricsOverride', { width: 420, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  const narrow = await measure();
  check(
    narrow.right <= narrow.vw + 1 && narrow.left >= -1,
    'a narrow window still contains the dialog',
    JSON.stringify([narrow.left, narrow.right, narrow.vw])
  );
  check(
    narrow.calendarWidth >= narrow.bodyClient * 0.85,
    'the picker falls back to ONE column',
    `${narrow.calendarWidth}/${narrow.bodyClient}`
  );
  check(narrow.cellWidth >= 24, 'and its cells stay tappable', String(narrow.cellWidth));
  check(narrow.bodyScroll <= narrow.bodyClient + 1, 'with no horizontal overflow', `${narrow.bodyScroll}/${narrow.bodyClient}`);

  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(300);
  await evaluate(`document.getElementById('modal-root').querySelector('.modal-close')?.click()`);
  await sleep(200);

  // ------------------------------------------------- [7] every OTHER dialog is unchanged
  section(7, 'the dialogs that are not this one keep their own size and behaviour');

  const plain = await evaluate(`(async () => {
    const { openModal, confirmModal } = await import('/js/core/dialog.js?' + Date.now());
    const first = openModal('A plain dialog', { desc: 'one sentence' });
    first.body.append(document.createElement('p'));
    first.footer.append(document.createElement('span'));
    const modal = document.querySelector('#modal-root .modal');
    const width = Math.round(modal.getBoundingClientRect().width);
    const variant = [...modal.classList].join(' ');
    first.close();
    // A CLOSED LAYER LEAVES OVER ONE EXIT (core/motion.js#afterExit), so the next dialog is opened — and the
    // final count taken — after that breath rather than in the same frame as the click.
    await new Promise((r) => setTimeout(r, 600));
    const answered = confirmModal('Delete it?', 'Nothing else is affected.', {});
    const confirmWidth = Math.round(document.querySelector('#modal-root .modal').getBoundingClientRect().width);
    document.querySelector('#modal-root .modal-actions .btn')?.click();
    const done = await answered;
    await new Promise((r) => setTimeout(r, 600));
    return { width: width, variant: variant, confirmWidth: confirmWidth, done: done, left: document.querySelectorAll('#modal-root .modal').length };
  })()`, true);

  check(plain.variant.includes('modal-auto') === false, 'a plain dialog is NOT content-sized', plain.variant);
  // 460px is the width every dialog has in this panel TODAY (the shared sheet's cap); the point of the
  // assertion is that the new variant did not change it.
  check(plain.width === 460, 'it keeps exactly the width it has today', String(plain.width));
  check(plain.confirmWidth === 460, 'and so does a confirmation', String(plain.confirmWidth));
  check(plain.done === false, 'Cancel still answers false');
  check(plain.left === 0, 'and both dialog layers closed', String(plain.left));

  section(9, 'the Variables PAGE hosts the same picker, one per declared datetime, each independent');

  await evaluate(
    `(async () => {
      document.getElementById('modal-root')?.replaceChildren();
      const root = document.createElement('div');
      root.id = 'variables-test-root';
      document.body.append(root);
      const page = await import('/js/pages/variables.js?' + Date.now());
      await page.default.render(root);
      return true;
    })()`,
    true
  );
  await sleep(600);

  const pageHosts = await evaluate(`(() => {
    const root = document.getElementById('variables-test-root');
    const pickers = [...root.querySelectorAll('.dtp')];
    return {
      pickers: pickers.length,
      rows: root.querySelectorAll('.var-row').length,
      calendars: root.querySelectorAll('.dtp-calendar').length,
      typed: root.querySelectorAll('.dtp input, .dtp textarea, .dtp select').length,
      first: pickers[0]?.querySelectorAll('.dtp-item').length ?? 0,
      second: pickers[1]?.querySelectorAll('.dtp-item').length ?? 0
    };
  })()`);
  check(pageHosts.pickers === 2, 'ONE picker per declared datetime, and no more', String(pageHosts.pickers));
  check(pageHosts.calendars === 2, 'each with its own calendar', String(pageHosts.calendars));
  check(pageHosts.typed === 0, 'and neither of them has anything to type into', String(pageHosts.typed));
  check(pageHosts.first === 1 && pageHosts.second === 0, 'the stored day belongs to its own declaration', `${pageHosts.first}/${pageHosts.second}`);

  // A day added to the FIRST picker must not touch the SECOND — nothing is shared but the component.
  await evaluate(`(() => {
    const root = document.getElementById('variables-test-root');
    const first = root.querySelectorAll('.dtp')[0];
    first.querySelector('.dtp-day[data-date="2026-12-22"]').click();
    return true;
  })()`);
  await sleep(250);
  const afterPagePick = await evaluate(`(() => {
    const root = document.getElementById('variables-test-root');
    const pickers = [...root.querySelectorAll('.dtp')];
    return {
      first: [...pickers[0].querySelectorAll('.dtp-item')].map((node) => node.dataset.item),
      second: pickers[1].querySelectorAll('.dtp-item').length
    };
  })()`);
  check(
    JSON.stringify(afterPagePick.first) === '["2026-12-20","2026-12-22"]',
    'the first declaration took the new day',
    JSON.stringify(afterPagePick.first)
  );
  check(afterPagePick.second === 0, 'and the second declaration is untouched', String(afterPagePick.second));

  // Its own Save writes the canonical array through the SAME route the dialog uses.
  await evaluate(`window.__calls = []`);
  const clicked = await evaluate(`(() => {
    const root = document.getElementById('variables-test-root');
    const save = [...root.querySelectorAll('.var-row button')].find((node) => node.textContent.trim() === 'Save');
    const before = { found: Boolean(save), disabled: save?.disabled ?? null, connected: save?.isConnected ?? null };
    save?.click();
    return before;
  })()`);
  await sleep(600);
  const pageWrite = await evaluate(`(() => {
    const writes = window.__calls.filter((call) => call.method === 'PUT').map((call) => ({ url: call.url, path: call.body?.path, value: call.body?.value }));
    const root = document.getElementById('variables-test-root');
    return {
      writes: writes,
      message: root.querySelector('.var-row .state-msg, .var-row .notice')?.textContent ?? '',
      toasts: document.getElementById('toasts')?.textContent ?? ''
    };
  })()`);
  check(
    pageWrite.writes.length === 1,
    'the page sends ONE write for the field it was given',
    `${JSON.stringify(pageWrite)} clicked=${JSON.stringify(clicked)}`
  );
  check(
    pageWrite.writes[0]?.path === 'schema.variables.watcher.slots',
    'naming the declared path exactly',
    String(pageWrite.writes[0]?.path)
  );
  check(
    Array.isArray(pageWrite.writes[0]?.value) && JSON.stringify(pageWrite.writes[0].value) === JSON.stringify([
      { date: '2026-12-20', times: [] },
      { date: '2026-12-22', times: [] }
    ]),
    'and carrying the canonical array of days',
    JSON.stringify(pageWrite.writes[0]?.value)
  );

  section(10, 'the page never threw a JavaScript error');
  check(jsErrors.length === 0, 'no exception in profiles.js, the picker or the contract', jsErrors.join(' | '));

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
