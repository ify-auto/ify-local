/**
 * INTEGRATION, WITH A REAL INSTALLED CHROME: the console browser manager and the Google console session.
 *
 * WHAT IS REAL: Chrome itself (the installed browser, headed, on a DISPOSABLE profile), the Playwright
 * persistent context, the manager's one-launch/mutex/closure logic, and the session's navigate-and-classify
 * probe. WHAT IS NOT GOOGLE: the session navigates to a LOCAL server, so this suite never touches Google's
 * network and never needs a sign-in. The classifier is pointed at that server's host.
 *
 * WHAT IT PROVES: Chrome is discovered; the persistent profile is created; a launch is REUSED (no duplicate
 * browser launches, even under concurrent callers); operations are SERIALISED; an externally-closed browser
 * is detected and re-opened on the SAME profile; `close` keeps the profile and `reset` removes it; and the
 * session reports authenticated / not-authenticated / expired correctly. No cookie, token or password ever
 * leaves the browser, and no log line carries one.
 *
 * Run with: node test/integration/console-browser.test.js
 * (Set CHROME_EXECUTABLE_PATH to point at the browser if it is not in the usual place.)
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createConsoleBrowserManager } from '../../src/gmail/console-browser.js';
import { createConsoleSession, SESSION_STATES } from '../../src/gmail/console-session.js';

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

/** The installed Google Chrome, or null. */
function findChrome() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

const chromePath = findChrome();

// A LOG that records everything, so "no secret in a log line" can actually be asserted.
const logged = [];
const log = { info: (s, d) => logged.push([s, d]), warn: (s, d) => logged.push([s, d]), problem: (s, d) => logged.push([s, d]) };

const scratch = mkdtempSync(join(tmpdir(), 'ify-console-'));
const profileDir = join(scratch, 'profile');

/** A tiny console stand-in: `/console` (the app), `/signin` (who is there), and an expiring `/console`. */
let expired = false;
const CONSOLE_HTML = '<!doctype html><html><body><div id="app" data-email="admin@example.test">console</div></body></html>';
const SIGNIN_HTML = '<!doctype html><html><body><form id="signin">Sign in</form></body></html>';
const server = createHttpServer((req, res) => {
  const path = String(req.url ?? '/').split('?')[0];
  if (path === '/signin') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(SIGNIN_HTML);
    return;
  }
  if (path === '/console') {
    if (expired) {
      res.writeHead(302, { location: '/signin' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(CONSOLE_HTML);
    return;
  }
  res.writeHead(404).end('not found');
});

let browser = null;

try {
  if (!chromePath) {
    console.log('  FAIL  Chrome was not found: set CHROME_EXECUTABLE_PATH to its executable');
    process.exit(1);
  }

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // ------------------------------------------------------------------ [1] discovery + launch
  section(1, 'Chrome is discovered, and ONE browser launches on a dedicated profile');

  browser = createConsoleBrowserManager({ profileDir, executable: chromePath, log });

  const first = await browser.open();
  check(first.ok === true, 'the browser opens', JSON.stringify(first).slice(0, 200));
  check(browser.status().running === true, 'and reports as running');
  check(browser.status().launches === 1, 'with exactly one launch', String(browser.status().launches));
  check(existsSync(profileDir), 'and the persistent profile directory now exists');
  check(
    !profileDir.toLowerCase().includes(`${process.env.LOCALAPPDATA?.toLowerCase() ?? '\u0000'}\\google\\chrome\\user data`),
    'and it is NOT the operator’s own Chrome profile'
  );

  // ------------------------------------------------------------------ [2] reuse + no duplicates
  section(2, 'a second caller REUSES the browser — never a duplicate launch');

  const second = await browser.open();
  check(second.ok === true && second.reused === true, 'the second open reuses it');
  check(browser.status().launches === 1, 'and no second Chrome started', String(browser.status().launches));

  // Three concurrent operations: one launch, all serialised.
  let active = 0;
  let peak = 0;
  const order = [];
  await Promise.all(
    [1, 2, 3].map((n) =>
      browser.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(n);
        await sleep(60);
        active -= 1;
      })
    )
  );
  check(browser.status().launches === 1, 'concurrent callers still share ONE browser', String(browser.status().launches));
  check(peak === 1, 'and their operations never overlap (the mutex holds)', String(peak));

  // ------------------------------------------------------------------ [3] an external close
  section(3, 'a browser the OPERATOR closes is detected, and the next open recovers');

  const live = await browser.open();
  await live.context.close();
  await sleep(200);
  check(browser.status().running === false, 'the closure is detected');
  check(browser.status().closedReason === 'external', 'and reported as external', String(browser.status().closedReason));

  const recovered = await browser.open();
  check(recovered.ok === true && recovered.reused === false, 'the next open starts a fresh browser');
  check(browser.status().launches === 2, 'a second launch, on the SAME profile directory', String(browser.status().launches));

  // ------------------------------------------------------------------ [4] close keeps, reset removes
  section(4, 'close KEEPS the profile; reset (sign-out) removes it');

  await browser.close({ reason: 'test' });
  check(browser.status().running === false, 'close stops the browser');
  check(existsSync(profileDir), 'and KEEPS the profile, so the sign-in survives');

  const reopened = await browser.open();
  check(reopened.ok === true, 'and it reopens on the same profile');
  check(existsSync(profileDir), 'the profile is still on disk');

  await browser.reset({ reason: 'sign-out' });
  check(browser.status().running === false, 'reset stops the browser');
  check(!existsSync(profileDir), 'and REMOVES the profile — the sign-out is forgotten');

  // ------------------------------------------------------------------ [5] the session states
  section(5, 'the session reports none / authenticating / authenticated / expired');

  const session = createConsoleSession({ browser, consoleUrl: `${base}/console`, consoleHost: '127.0.0.1', log });
  check(session.status().state === SESSION_STATES.none, 'a fresh session is not authenticated');

  const connected = await session.connect();
  check(connected.state === SESSION_STATES.authenticated, 'connect on the console page authenticates', connected.state);
  check(connected.account === 'admin@example.test', 'and reads the account email the page exposes', String(connected.account));

  expired = true;
  const expiry = await session.verify();
  check(expiry.state === SESSION_STATES.expired, 'a redirect to sign-in is an EXPIRY, not a first use', expiry.state);

  expired = false;
  await session.verify();
  check(session.status().state === SESSION_STATES.authenticated, 'and signing in again clears it');

  const off = await session.disconnect();
  check(off.state === SESSION_STATES.none, 'disconnect closes the browser and returns to none');

  // ------------------------------------------------------------------ [6] no secret leaves the browser
  section(6, 'no cookie, token or header is logged, and none is in the session status');

  const loggedText = JSON.stringify(logged).toLowerCase();
  check(!loggedText.includes('sapisid'), 'no log line names a SAPISID');
  check(!loggedText.includes('cookie'), 'no log line names a cookie');
  check(!loggedText.includes('authorization'), 'no log line names an authorization header');
  const statusText = JSON.stringify(session.status()).toLowerCase();
  check(
    !statusText.includes('cookie') && !statusText.includes('sapisid') && !statusText.includes('token'),
    'the session status carries no credential'
  );

  // ------------------------------------------------------------------ [7] the plain sign-in window
  section(7, 'the PLAIN sign-in window is a real, uncontrolled Chrome that frees the profile');

  const signedIn = await browser.signIn({ url: base });
  check(signedIn.ok === true && signedIn.signIn === true, 'the plain sign-in window starts', JSON.stringify(signedIn));
  check(browser.signInRunning() === true, 'and is reported as running');
  const blockedOpen = await browser.open();
  check(blockedOpen.ok === false && blockedOpen.error === 'console_profile_busy', 'Playwright refuses while it holds the profile', JSON.stringify(blockedOpen));

  await sleep(1200);
  const closedSignIn = await browser.closeSignIn();
  check(closedSignIn.ok === true, 'closing it succeeds');
  await sleep(1800);
  check(browser.signInRunning() === false, 'and the profile is free');

  // The operations phase must open the SAME profile afterwards (retry once for Chrome's own shutdown).
  let after = await browser.open();
  if (after.ok !== true) {
    await sleep(2000);
    after = await browser.open();
  }
  check(after.ok === true, 'the operations phase opens on the same profile afterwards', JSON.stringify(after).slice(0, 160));
} finally {
  try {
    await browser?.reset({ reason: 'test-cleanup' });
  } catch {
    // Nothing open.
  }
  await new Promise((r) => server.close(r));
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
