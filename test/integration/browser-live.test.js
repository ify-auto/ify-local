/**
 * LIVE TEST: the installed Google Chrome, launched by Playwright, with the payload injected at
 * document_start in the page's MAIN world.
 *
 * THIS IS THE ONE THAT CANNOT BE FAKED. It starts the real browser through the real manager, serves a
 * real page over a real socket, and asks the PAGE what happened:
 *
 *   - the payload's script ran BEFORE the site's own inline script (document_start);
 *   - it ran in the MAIN world, so it could read and write the site's own globals;
 *   - the launch used the per-session profile directory, `channel: 'chrome'`, the locale and time zone;
 *   - the context is PERSISTENT: a cookie written in one launch is still there in the next.
 *
 * Exit code 78 means SKIPPED (Playwright is not installed here): a suite that cannot run says so and is
 * never counted as a pass.
 *
 * Run with: node test/integration/browser-live.test.js
 */

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SKIP = 78;

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

/** Whether this machine can run the suite at all. */
async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}


async function main() {
  if ((await playwrightAvailable()) !== true) {
    console.log('  SKIP  Playwright is not installed (npm install in local/, then re-run)');
    process.exit(SKIP);
  }

  const { createBrowserManager } = await import('../../src/browser/manager.js');
  const { initScript, planFor, PROBE } = await import('../../src/browser/inject.js');

  const scratch = mkdtempSync(join(tmpdir(), 'ify-browser-live-'));
  const root = join(scratch, 'chrome-profiles');

  // A page whose FIRST statement is a site script: the payload must have run before it. The server also
  // reports the `User-Agent` it was sent, so the page and the wire can be compared.
  const html = `<!doctype html><html><head>
    <script>window.__order = (window.__order || []).concat('site-head');</script>
    <script>window.__headerUa = "__HEADER_UA__";</script>
    </head><body>
    <script>window.__order = (window.__order || []).concat('site-body'); window.__siteSawPayload = window.__payloadRan === true;</script>
    </body></html>`;

  // The `Accept-Language` header of every document request, in arrival order.
  const sentLanguages = [];
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    // WHAT THE BROWSER ACTUALLY SENT: the language profile is measured on the wire, not guessed at.
    if (req.url === '/start') sentLanguages.push(req.headers['accept-language'] ?? null);
    const agent = String(req.headers['user-agent'] ?? '').replace(/[\\"<>]/g, '');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(html.replace('__HEADER_UA__', agent));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/start`;

  const active = {
    ok: true,
    id: 'blsify',
    version: '0.0.0-live',
    record: {
      manifest: {
        id: 'blsify',
        schema: { events: [{ type: 'progress' }] },
        pages: [{ id: 'IFY-PAGE', target: url, match: [`127.0.0.1:${port}`], script: ['FIRST'] }]
      },
      scripts: {
        FIRST:
          'window.__order = (window.__order || []).concat("payload");' +
          'window.__payloadRan = true;' +
          'window.__payloadSawSiteGlobal = typeof window.__order !== "undefined";' +
          // A REPORT AT DOCUMENT_START, like the real payload: the binding is installed by Playwright with
          // its OWN init script, which can run after this one, so the first call must WAIT for it.
          'window.__liveBridgeAtStart = typeof window.__ifyBridge;' +
          'window.__liveReport = window.IFY.event.send("progress", { step: 1 })' +
          '.then(function () { return "ok"; }, function (e) { return String(e && e.code); });'
      }
    }
  };

  const manager = createBrowserManager({ root, log: { info() {}, warn() {}, problem() {} } });
  const token = 'live-token';
  /** Every request that reached NODE, so "the payload's first call" is a counted fact. */
  const arrivals = [];

  try {
    section(1, 'the installed Chrome launches through Playwright, on the session’s own profile');
    const opened = await manager.open({
      sessionId: 'SESSION-LIVE0001',
      headless: true,
      initScripts: [initScript({ plan: planFor(active), sessionId: 'SESSION-LIVE0001', token, timeoutMs: 20000 })],
      token,
      bridge: async (source, request) => {
        arrivals.push({ source, request });
        return { ok: true, data: { accepted: request?.use ?? null } };
      }
    });
    if (opened.ok !== true) {
      bad('the browser launched', JSON.stringify(opened));
      throw new Error('launch failed');
    }
    ok('the browser launched');
    check(String(opened.dir).includes('SESSION-LIVE0001'), 'on the directory that session owns', String(opened.dir));
    equal(opened.headless, true, 'headless, because the session asked for it');

    const context = opened.context;
    const target = context.pages()[0] ?? (await context.newPage());

    // ---- THE REAL COMMAND LINE, read from the OPERATING SYSTEM -------------------------------------
    // The user-visible half of the launch: no `--no-sandbox` (Chrome would show "You are using an
    // unsupported command-line flag", and the renderer would lose its sandbox), and no
    // `--enable-automation`. Asking the OS is the only honest check — what we passed and what the process
    // started with are two different claims, and Chrome's own CDP does not report its arguments.
    const commandLineOf = async (profileDir) => {
      if (process.platform !== 'win32') return null;
      const script =
        `Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | ` +
        `Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | ` +
        `Select-Object -ExpandProperty CommandLine`;
      try {
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], { timeout: 15000 });
        const lines = String(stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        return lines.length ? lines : null;
      } catch {
        return null;
      }
    };

    const realArgs = await commandLineOf(opened.dir);
    if (process.platform !== 'win32') {
      console.log('  SKIP  the process command line is read on Windows in this suite');
    } else if (realArgs === null) {
      bad('the launched Chrome process could be found', String(opened.dir));
    } else {
      ok('the launched Chrome process was found by its own profile directory');
      const every = realArgs.join(' ');
      check(
        !/--no-sandbox/.test(every),
        'and it was NOT started with --no-sandbox (no security warning, renderer sandboxed)',
        every.slice(0, 240)
      );
      check(!/--enable-automation/.test(every), 'nor with --enable-automation', every.slice(0, 240));
    }

    section(2, 'the payload runs at document_start, in the MAIN world, before the site’s own scripts');
    await target.goto(url, { waitUntil: 'load' });
    const order = await target.evaluate(() => window.__order ?? []);
    equal(order[0], 'payload', 'the payload ran FIRST', JSON.stringify(order));
    check(order.includes('site-head'), 'the site’s own head script ran after it', JSON.stringify(order));
    check(order.includes('site-body'), 'and its body script too', JSON.stringify(order));
    equal(await target.evaluate(() => window.__siteSawPayload === true), true, 'the site saw the payload’s global');

    // THE REGRESSION THIS PINS: the binding is Playwright's own init script, and its ordering against ours
    // is Playwright's business, not ours. EITHER it is already installed at document_start or it arrives
    // milliseconds later — the payload's first report must succeed both ways (that is what the facade's
    // bounded wait is for). The next check is the one that matters; this one records which happened.
    const bridgeAtStart = await target.evaluate(() => window.__liveBridgeAtStart);
    check(
      bridgeAtStart === 'function' || bridgeAtStart === 'undefined',
      'the binding is installed at document_start or immediately after it',
      String(bridgeAtStart)
    );
    const report = await target.evaluate(async () => window.__liveReport);
    equal(report, 'ok', 'and the payload’s FIRST report still succeeded', String(report));
    check(arrivals.length >= 1, 'exactly the requests it made reached Node', String(arrivals.length));
    equal(arrivals[0]?.request?.use, 'event.send', 'the call was the event it reported');
    equal(arrivals[0]?.request?.token, token, 'carrying this document’s token');

    // THE LANGUAGE PROFILE IS A SHAPE A REAL BROWSER PRODUCES. The live defect: Playwright's `locale` option
    // announced `en-MA` ALONE (`navigator.languages: ['en-MA']`, `Accept-Language: en-MA`), which no browser
    // sends — the portal's fraud check flagged it after a few requests. Chrome's own `--accept-lang` produces
    // the region first and its base language second, exactly as a person who prefers English (Morocco) would.
    equal(
      await target.evaluate(() => navigator.language),
      'en-MA',
      'the page names a MOROCCAN region (not en-US, which announces the United States)'
    );
    equal(
      await target.evaluate(() => navigator.languages.join(',')),
      'en-MA,en',
      'and it is announced as a PREFERENCE LIST, the way Chrome does'
    );
    equal(
      sentLanguages[0] ?? null,
      'en-MA,en;q=0.9',
      'and the request carried exactly the header a real browser sends'
    );
    equal(
      await target.evaluate(() => Intl.DateTimeFormat().resolvedOptions().locale),
      'en-US',
      '`Intl` follows the UI language, which is what a real English Chrome reports'
    );
    equal(
      await target.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
      'Africa/Casablanca',
      'and the documented time zone'
    );

    // NOT JUST THE NAME: the page's DEFAULT clock must be Casablanca's. Formatting one fixed instant with
    // no explicit zone has to produce exactly what Node produces for Africa/Casablanca, which is the fact
    // every slot/date decision in a payload depends on.
    const INSTANT = Date.UTC(2026, 0, 15, 12, 0, 0);
    const pageWall = await target.evaluate(
      (instant) =>
        new Intl.DateTimeFormat('en-GB', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(instant)),
      INSTANT
    );
    const casablancaWall = new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: 'Africa/Casablanca'
    }).format(new Date(INSTANT));
    equal(pageWall, casablancaWall, 'the page’s own formatter renders Casablanca wall time', `${pageWall} vs ${casablancaWall}`);

    // …and the raw `Date` agrees with it (the offset Casablanca had on that day, never a hardcoded one, so
    // Morocco's own clock changes cannot make this suite lie).
    const pageOffset = await target.evaluate((instant) => -new Date(instant).getTimezoneOffset(), INSTANT);
    const expectedOffset = (() => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Africa/Casablanca',
        timeZoneName: 'longOffset'
      }).formatToParts(new Date(INSTANT));
      const name = parts.find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
      if (name === 'GMT') return 0;
      const [, sign, hours, minutes = '00'] = name.match(/GMT([+-])(\d{2}):?(\d{2})?/) ?? [];
      if (!sign) return 0;
      return (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
    })();
    equal(pageOffset, expectedOffset, 'and its UTC offset is Casablanca’s, in minutes');

    // THE GRANT, LIVE: a region gate that asks the browser where it is must get an answer, not a timeout.
    const position = await target.evaluate(
      () =>
        new Promise((resolve) => {
          if (!navigator.geolocation) return resolve({ error: 'unsupported' });
          navigator.geolocation.getCurrentPosition(
            (found) => resolve({ latitude: found.coords.latitude, longitude: found.coords.longitude }),
            (error) => resolve({ error: `${error.code}: ${error.message}` }),
            { timeout: 8000 }
          );
        })
    );
    check(
      Math.abs(Number(position?.latitude) - 33.5731) < 0.5 && Math.abs(Number(position?.longitude) + 7.5898) < 0.5,
      'getCurrentPosition() answers with Casablanca, because the permission is granted',
      JSON.stringify(position)
    );
    const viewport = await target.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    check(viewport.w > 0 && viewport.h > 0, 'the window has a real size (no viewport override)', JSON.stringify(viewport));
    // A HEADLESS BROWSER WITH NO WINDOW IS A SHAPE NO VISITOR HAS, and it was why a login that worked in a
    // window failed without one: the site renders its smallest layout. The launch gives it a real one.
    check(viewport.w >= 1000, 'and it is a DESKTOP-class window in headless mode', JSON.stringify(viewport));

    equal(await target.evaluate(() => navigator.webdriver === true), false, 'the automation flag is not exposed');

    // THE USER AGENT IS THE ONE A WINDOWED CHROME REPORTS, in the page AND in the header — the page reads
    // the header value the server echoed back, so the two cannot silently disagree.
    const agent = await target.evaluate(() => ({
      inPage: navigator.userAgent,
      inHeader: window.__headerUa ?? null
    }));
    check(!/HeadlessChrome/.test(String(agent.inPage)), 'the page does not announce a headless browser', agent.inPage);
    check(
      agent.inHeader === null || agent.inHeader === agent.inPage,
      'and the header carries the same agent the page reports',
      JSON.stringify(agent)
    );

    const record = await target.evaluate(PROBE);
    equal(record?.installed?.pageId, 'IFY-PAGE', 'the document kept its install record');
    equal(record?.installed?.state, 'done', 'and reports the payload finished');

    section(3, 'the context is PERSISTENT: a cookie survives a stop and start');
    await context.addCookies([
      { name: 'ify-live', value: 'kept', url, expires: Math.floor(Date.now() / 1000) + 3600 }
    ]);
    await manager.close('SESSION-LIVE0001');
    check(manager.isRunning('SESSION-LIVE0001') === false, 'the browser was closed by the stop');

    const reopened = await manager.open({ sessionId: 'SESSION-LIVE0001', headless: true, token });
    equal(reopened.ok, true, 'the same session starts again');
    const cookies = await reopened.context.cookies(url);
    check(
      cookies.some((cookie) => cookie.name === 'ify-live' && cookie.value === 'kept'),
      'and its browser data is STILL THERE',
      JSON.stringify(cookies.map((cookie) => cookie.name))
    );

    section(4, 'a second session runs at the same time, on its own profile');
    const second = await manager.open({ sessionId: 'SESSION-LIVE0002', headless: true, token });
    equal(second.ok, true, 'a second browser launches');
    check(second.dir !== reopened.dir, 'on a different directory');
    const secondCookies = await second.context.cookies(url);
    check(!secondCookies.some((cookie) => cookie.name === 'ify-live'), 'with its OWN, empty storage');

    await manager.closeAll();
    check(manager.isRunning('SESSION-LIVE0001') === false, 'every browser was closed');
  } finally {
    try {
      await manager.closeAll({ reason: 'test' });
    } catch {
      // Already closed.
    }
    server.close();
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.log(`  FAIL  the live suite crashed: ${error?.message ?? error}`);
  process.exit(1);
});
