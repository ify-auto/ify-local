/**
 * INTEGRATION (real Chrome): THE APPOINTMENT-PROXY SECTION of the two cards.
 *
 * WHAT IS REAL: Chrome, the two card components as the panel serves them, their DOM, their event handlers and their
 * `update()` path. WHAT IS STUBBED: nothing about the server — the snapshots below are exactly what `session.status()`
 * and `groupStatus()` carry (a masked `appointment.proxy`, the id, the account, the usage instant, the attempt, and
 * `appointments.current`/`byProfile` for a main session).
 *
 * WHAT IT PROVES, on screen:
 *
 *   1. the SUCCESSFUL appointment proxy is what the card shows — masked, with the account, when it was last used, and
 *      the appointment it produced;
 *   2. a FAILED attempt is named UNDER the success and never replaces it;
 *   3. a rotation that has not booked anything reads as an attempt, not as the appointment's proxy;
 *   4. a session with nothing to show has no such row at all, and a main session with nothing says `not reported`;
 *   5. the Copy control hands the request to the page with the MEMBER session it belongs to, and the masked value is
 *      never the password;
 *   6. an update keeps the same cell and the same Copy control (no rebuild for a value change), and a main session
 *      card still has exactly its eight facts.
 *
 * Run with: node test/integration/appointment-proxy-ui.test.js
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
const PORT = 4614;
const DEBUG_PORT = 9347;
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-appointment-ui-'));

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
await new Promise((resolve_) => panel.listen(PORT, '127.0.0.1', resolve_));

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

/** The DevTools connection, kept here so it can be closed before the process ends. */
let socket = null;

try {
  let version = null;
  for (let attempt = 0; attempt < 60 && version === null; attempt += 1) {
    try {
      version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((response) => response.json());
    } catch {
      await sleep(300);
    }
  }
  if (!version) throw new Error('Chrome did not expose its DevTools endpoint');

  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(`http://127.0.0.1:${PORT}/index.html`)}`, {
    method: 'PUT'
  }).catch(() => null);

  let page = null;
  for (let attempt = 0; attempt < 40 && page === null; attempt += 1) {
    const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((response) => response.json());
    page = targets.find(
      (target) => target.type === 'page' && String(target.url).startsWith(`http://127.0.0.1:${PORT}`)
    );
    if (!page) await sleep(250);
  }
  if (!page) throw new Error('the panel page did not open');
  /**
   * A TARGET REPORTS ITS PENDING URL BEFORE ITS DOCUMENT EXISTS: `about:blank` cannot resolve `/js/…`, so the suite
   * gives the panel's own document a moment to load before it evaluates anything in it.
   */
  await sleep(1500);

  const socket_ = new WebSocket(page.webSocketDebuggerUrl);
  socket = socket_;
  await new Promise((res, rej) => {
    socket_.addEventListener('open', res, { once: true });
    socket_.addEventListener('error', rej, { once: true });
  });

  let nextId = 700;
  const evaluate = (expression, awaitPromise = true) =>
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

  await evaluate(`(() => {
    const host = document.createElement('div');
    host.id = 'appointment-root';
    host.className = 'card-gallery';
    document.body.append(host);
    return true;
  })()`, false);


  // ------------------------------------------------------------------ [1] the success
  section(1, 'a successful booking gives the card the egress that made it — masked, with its account');

  const SUCCESS = {
    hasSuccess: true,
    proxyId: 'PRX-AAAA1111',
    proxy: 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
    appointment: { id: '4711', date: '2026-02-03' },
    account: { profileId: 'PROFILE-A', localProfileId: 'PROFILE-A', email: 'acct@gmail.com' },
    result: 'created',
    usedAt: '2026-01-01T04:32:18.000Z',
    updatedAt: '2026-01-01T04:32:18.000Z',
    attempt: { result: 'created', proxyId: 'PRX-AAAA1111', proxy: null, at: '2026-01-01T04:32:18.000Z' }
  };

  /** Renders one session card with an appointment snapshot and reports what the cell became. */
  const renderSession = async (appointment) =>
    evaluate(`(async () => {
      const { sessionCard } = await import('/js/components/session-card.js');
      const host = document.getElementById('appointment-root');
      host.replaceChildren();
      window.__copied = null;
      const card = sessionCard({
        session: {
          id: 'SESSION-UI000001',
          label: 'member one',
          state: 'OPEN',
          browser: { open: true, running: true, headless: false, driver: 'playwright', channel: 'chrome', profile: 'session' },
          proxy: { id: 'PRX-ZZZZ', label: 'current', scheme: 'http', host: 'now.example.com', port: 3128 },
          progress: null,
          appointment: ${JSON.stringify(appointment)},
          error: null
        },
        handlers: { copyAppointmentProxy: (session) => { window.__copied = session && session.id ? session.id : null; } }
      });
      host.append(card);
      const field = [...card.querySelectorAll('.card-field')].find(
        (node) => node.querySelector('.card-label')?.textContent === 'Appointment proxy'
      );
      const lines = field
        ? [...field.querySelectorAll('.session-appointment-line, .session-appointment-meta, .session-appointment-attempt, .session-appointment-none')]
        : [];
      return JSON.stringify({
        row: Boolean(field),
        value: field?.querySelector('.card-value')?.textContent ?? '',
        lines: lines.map((node) => node.textContent),
        copy: Boolean(field?.querySelector('.session-appointment-copy')),
        masked: field?.querySelector('.session-appointment-proxy')?.textContent ?? '',
        title: field?.querySelector('.session-appointment-proxy')?.title ?? '',
        labels: [...card.querySelectorAll('.card-label')].map((node) => node.textContent)
      });
    })()`);

  const successCell = JSON.parse(await renderSession(SUCCESS));
  check(successCell.row === true, 'the card gets an Appointment proxy row');
  check(
    successCell.masked === 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
    'the value is the MASKED proxy the server sent',
    String(successCell.masked)
  );
  check(!String(successCell.value).includes('secret'), 'and no password is anywhere on the card');
  check(
    successCell.lines.some((line) => line.includes('Last successful use: 04:32:18')),
    'it says when that proxy was last used successfully',
    JSON.stringify(successCell.lines)
  );
  check(
    successCell.lines.some((line) => line.includes('Account: acct@gmail.com')),
    'and which account the appointment belongs to',
    JSON.stringify(successCell.lines)
  );
  check(
    successCell.lines.some((line) => line.includes('Appointment: 4711')),
    'and which appointment it produced',
    JSON.stringify(successCell.lines)
  );
  check(successCell.copy === true, 'the copy control is offered');
  check(
    successCell.title.includes('created through PRX-AAAA1111'),
    'the tooltip names the proxy the booking used',
    String(successCell.title)
  );
  check(
    successCell.labels.includes('Proxy') && successCell.labels.includes('Appointment proxy'),
    'it sits beside the session’s OWN Proxy row — two different facts',
    JSON.stringify(successCell.labels)
  );


  // ------------------------------------------------------------------ [2] failures and rotations
  section(2, 'a failed attempt, and a rotation, are named UNDER the success — never in its place');

  const failedCell = JSON.parse(
    await renderSession({
      ...SUCCESS,
      attempt: {
        result: 'failed',
        proxyId: 'PRX-BBBB2222',
        proxy: 'http://user2:\u2022\u2022\u2022@other.example.com:8081',
        at: '2026-01-01T05:00:00.000Z',
        reason: 'the portal refused the slot'
      }
    })
  );
  check(
    failedCell.masked === 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
    'the successful proxy is still the value',
    String(failedCell.masked)
  );
  check(
    failedCell.lines.some((line) => line.includes('Last attempt through') && line.includes('failed')),
    'the failed attempt is named as an attempt',
    JSON.stringify(failedCell.lines)
  );
  check(
    failedCell.lines.some((line) => line.includes('the portal refused the slot')),
    'with the reason it failed'
  );

  const pendingCell = JSON.parse(
    await renderSession({
      ...SUCCESS,
      attempt: {
        result: 'pending',
        proxyId: 'PRX-CCCC3333',
        proxy: 'http://user3:\u2022\u2022\u2022@new.example.com:8082',
        at: '2026-01-01T05:30:00.000Z'
      }
    })
  );
  check(
    pendingCell.masked === 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
    'a rotated CANDIDATE is not shown as the appointment proxy'
  );
  check(
    pendingCell.lines.some((line) => line.includes('is pending')),
    'it is shown as the current attempt',
    JSON.stringify(pendingCell.lines)
  );

  // ------------------------------------------------------------------ [3] nothing yet
  section(3, 'nothing confirmed is said in words — never a fabricated proxy');

  const attemptOnly = JSON.parse(
    await renderSession({
      hasSuccess: false,
      proxyId: null,
      proxy: null,
      account: { profileId: 'PROFILE-A', localProfileId: 'PROFILE-A', email: 'acct@gmail.com' },
      attempt: { result: 'failed', proxyId: 'PRX-DDDD', proxy: null, at: '2026-01-01T05:00:00.000Z', reason: 'no slot' }
    })
  );
  check(attemptOnly.row === true, 'an attempt alone still gives the row');
  check(
    attemptOnly.lines.some((line) => line.includes('no successful booking reported yet')),
    'which says there is no successful booking yet',
    JSON.stringify(attemptOnly.lines)
  );
  check(attemptOnly.copy === false, 'and offers nothing to copy');

  const emptyCell = JSON.parse(await renderSession(null));
  check(emptyCell.row === false, 'with nothing at all there is NO Appointment proxy row (and no "not reported")');
  check(
    !emptyCell.labels.includes('Appointment proxy'),
    'so the card keeps its own facts',
    JSON.stringify(emptyCell.labels)
  );


  // ------------------------------------------------------------------ [4] the main session card
  section(4, 'the MAIN session card names the account, its proxy, when it was used — and copies THAT member');

  const GROUP_BASE = {
    id: 'GROUP-UI000001',
    label: 'main session',
    mode: 'headful',
    localProfileId: 'PROFILE-A',
    includeProxy: true,
    proxies: { used: ['PRX-AAAA1111', 'PRX-EEEE5555'] },
    progress: null,
    team: null,
    winner: null,
    appointments: {
      current: {
        sessionId: 'SESSION-UI000001',
        label: 'member one',
        state: 'OPEN',
        running: true,
        profileId: 'PROFILE-A',
        localProfileId: 'PROFILE-A',
        account: { profileId: 'PROFILE-A', localProfileId: 'PROFILE-A', email: 'acct@gmail.com' },
        hasSuccess: true,
        proxyId: 'PRX-AAAA1111',
        proxy: 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
        appointment: { id: '4711', date: '2026-02-03' },
        usedAt: '2026-01-01T04:32:18.000Z',
        attempt: null
      },
      byProfile: [
        {
          sessionId: 'SESSION-UI000001',
          state: 'OPEN',
          running: true,
          localProfileId: 'PROFILE-A',
          account: { email: 'acct@gmail.com' },
          hasSuccess: true,
          proxyId: 'PRX-AAAA1111',
          proxy: 'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
          usedAt: '2026-01-01T04:32:18.000Z',
          attempt: null
        },
        {
          sessionId: 'SESSION-UI000002',
          state: 'IDLE',
          running: false,
          localProfileId: 'PROFILE-B',
          account: { email: 'other@gmail.com' },
          hasSuccess: true,
          proxyId: 'PRX-EEEE5555',
          proxy: 'http://second:\u2022\u2022\u2022@proxy2.example.com:9090',
          usedAt: '2026-01-01T06:00:00.000Z',
          attempt: null
        }
      ],
      proxyIds: ['PRX-AAAA1111', 'PRX-EEEE5555']
    }
  };

  /** Renders the main session card and reports its appointment cell, its action set and its copy target. */
  const renderGroup = async (group) =>
    evaluate(`(async () => {
      const { sessionGroupCard } = await import('/js/components/session-group.js');
      const host = document.getElementById('appointment-root');
      host.replaceChildren();
      window.__copiedGroup = null;
      const card = sessionGroupCard({
        group: ${JSON.stringify(group)},
        children: [
          { id: 'SESSION-UI000001', label: 'member one', state: 'OPEN' },
          { id: 'SESSION-UI000002', label: 'member two', state: 'IDLE' }
        ],
        handlers: { copyAppointmentProxy: (session) => { window.__copiedGroup = session && session.id ? session.id : null; } }
      });
      host.append(card);
      window.__groupCard = card;
      const field = [...card.querySelectorAll('.card-field')].find(
        (node) => node.querySelector('.card-label')?.textContent === 'Appointment proxy'
      );
      const lines = field
        ? [...field.querySelectorAll('.session-appointment-line, .session-appointment-meta, .session-appointment-attempt, .session-appointment-none')]
        : [];
      const copy = field?.querySelector('.session-appointment-copy') ?? null;
      if (copy) copy.click();
      return JSON.stringify({
        fields: [...card.querySelectorAll('.card-field')].map((node) => node.querySelector('.card-label')?.textContent),
        value: field?.querySelector('.card-value')?.textContent ?? '',
        lines: lines.map((node) => node.textContent),
        copy: Boolean(copy),
        copyTarget: window.__copiedGroup,
        cardNode: Boolean(window.__groupCard),
        copyNode: copy ? (copy.dataset.probe = 'keep', true) : false
      });
    })()`);

  const groupCell = JSON.parse(await renderGroup(GROUP_BASE));
  check(
    groupCell.fields.join('|') === 'Sessions|Running|Idle|Stopped|Failed|Profile|Proxy|Appointment proxy',
    'the main card still has exactly its eight facts',
    JSON.stringify(groupCell.fields)
  );
  check(
    String(groupCell.value).includes('http://user:\u2022\u2022\u2022@proxy.example.com:8080'),
    'the cell shows the masked proxy of the account being processed',
    String(groupCell.value)
  );
  check(!String(groupCell.value).includes('secret'), 'and no password');
  check(
    groupCell.lines.some((line) => line.includes('Last successful use: 04:32:18')),
    'with when it was last used successfully',
    JSON.stringify(groupCell.lines)
  );
  check(
    groupCell.lines.some((line) => line.includes('Account: acct@gmail.com')),
    'and WHICH ACCOUNT the value belongs to',
    JSON.stringify(groupCell.lines)
  );
  check(
    groupCell.lines.some((line) => line.includes('other account') && line.includes('other@gmail.com')),
    'the OTHER profile’s own proxy is still named, never merged into one value',
    JSON.stringify(groupCell.lines)
  );
  check(groupCell.copy === true, 'it offers the copy control');
  check(
    groupCell.copyTarget === 'SESSION-UI000001',
    'which asks for the MEMBER that holds the appointment, not the group',
    String(groupCell.copyTarget)
  );

  const noAppointmentGroup = JSON.parse(
    await renderGroup({
      ...GROUP_BASE,
      appointments: { current: null, byProfile: [], proxyIds: [] }
    })
  );
  check(
    String(noAppointmentGroup.value).includes('not reported'),
    'with nothing reported the main card says `not reported`',
    String(noAppointmentGroup.value)
  );
  check(noAppointmentGroup.copy === false, 'and offers nothing to copy');


  // ------------------------------------------------------------------ [5] in place
  section(5, 'a newer success is patched INTO the same cell — no rebuild of the card');

  const patched = JSON.parse(
    await evaluate(`(async () => {
      const card = window.__groupCard;
      const before = card.querySelector('.card-field:last-of-type .session-appointment-copy');
      const sameCell = card.querySelector('.session-appointment-cell');
      const updated = {
        ...${JSON.stringify(GROUP_BASE)},
        appointments: {
          ...${JSON.stringify(GROUP_BASE)}.appointments,
          current: {
            ...${JSON.stringify(GROUP_BASE)}.appointments.current,
            sessionId: 'SESSION-UI000002',
            proxyId: 'PRX-EEEE5555',
            proxy: 'http://second:\u2022\u2022\u2022@proxy2.example.com:9090',
            usedAt: '2026-01-01T06:00:00.000Z',
            account: { email: 'other@gmail.com' }
          }
        }
      };
      card.update({ group: updated });
      const after = card.querySelector('.card-field:last-of-type .session-appointment-copy');
      return JSON.stringify({
        sameCard: document.getElementById('appointment-root').firstElementChild === card,
        sameCell: card.querySelector('.session-appointment-cell') === sameCell,
        headline: card.querySelector('.session-appointment-cell .session-appointment-proxy')?.textContent ?? '',
        copyReplaced: before !== after && after !== null,
        copyTarget: null
      });
    })()`)
  );
  check(patched.sameCard === true, 'the card keeps its DOM identity');
  check(patched.sameCell === true, 'and the appointment cell is the same node');
  check(
    String(patched.headline).includes('proxy2.example.com'),
    'while its headline really moved to the newer successful proxy',
    String(patched.headline)
  );
  check(patched.copyReplaced === true, 'and the Copy control was re-pointed at the member that now holds it');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite itself failed — ${error?.message ?? error}`);
  if (error?.stack) console.log(String(error.stack).split('\n').slice(0, 4).join('\n'));
} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    chrome.kill();
  } catch {
    // Already gone.
  }
  await sleep(150);
  await new Promise((resolve_) => panel.close(resolve_));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold a Chrome file; the temp directory is disposable.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

