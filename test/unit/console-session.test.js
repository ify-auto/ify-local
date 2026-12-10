/**
 * Unit test: THE GOOGLE CONSOLE SESSION — the state machine, without a browser.
 *
 * The browser is a FAKE (it never launches Chrome): the session's own rules are what is tested — the
 * landing is classified correctly, `connect` leaves the operator to sign in, a sign-in page after a
 * confirmed sign-in is an EXPIRY, `disconnect` closes (and `clear` forgets), and the only door to the page
 * is SHUT unless the session is authenticated. Real Chrome is exercised in
 * `test/integration/console-browser.test.js`.
 *
 * Run with: node test/unit/console-session.test.js
 */

import { classifyLanding, createConsoleSession, SESSION_STATES, SESSION_MESSAGES } from '../../src/gmail/console-session.js';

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

const quiet = { info() {}, warn() {}, problem() {} };

/** A fake browser manager: `run(task)`, the two phases, and close/reset/sign-in counters. */
function fakeBrowser({ probe }) {
  const page = {
    // The console origin, so `pageOnConsole()` sees a real page (the request runs there).
    url: () => 'https://console.cloud.google.com/',
    async goto() {
      return null;
    },
    async evaluate() {
      return typeof probe === 'function' ? probe() : probe;
    }
  };
  const context = { pages: () => [page], newPage: async () => page };
  const calls = { closes: 0, resets: 0, signIns: 0, closeSignIns: 0 };
  return {
    calls,
    run: (task) => Promise.resolve(task(context)),
    close: async () => {
      calls.closes += 1;
      return { ok: true, closed: true };
    },
    reset: async () => {
      calls.resets += 1;
      return { ok: true, reset: true };
    },
    // PHASE 1: the PLAIN sign-in window (no Playwright). A fake only records that it was asked for.
    signIn: async () => {
      calls.signIns += 1;
      return { ok: true, signIn: true, reused: false };
    },
    closeSignIn: async () => {
      calls.closeSignIns += 1;
      return { ok: true, closed: true };
    },
    signInRunning: () => false,
    status: () => ({ running: true, launches: 1, signInRunning: false })
  };
}

const CONSOLE_PROBE = { href: 'https://console.cloud.google.com/', host: 'console.cloud.google.com', path: '/', email: 'admin@example.test' };
const SIGNIN_PROBE = { href: 'https://accounts.google.com/v3/signin', host: 'accounts.google.com', path: '/v3/signin', email: null };

// ------------------------------------------------------------------ [1] the landing classifier
section(1, 'where the console LANDED decides whether IFY is signed in');

check(classifyLanding(CONSOLE_PROBE) === SESSION_STATES.authenticated, 'the console host is authenticated');
check(classifyLanding(SIGNIN_PROBE) === SESSION_STATES.none, 'the sign-in host is not');
check(classifyLanding({ host: 'example.test', path: '/signin' }) === SESSION_STATES.none, 'a sign-in PATH is not either');
check(classifyLanding({ host: 'example.test', path: '/' }) === SESSION_STATES.none, 'nor is any other host (IFY never assumes)');

// ------------------------------------------------------------------ [2] connect
section(2, 'connect opens the console and reads where it landed');

const signedInBrowser = fakeBrowser({ probe: CONSOLE_PROBE });
const signedIn = createConsoleSession({ browser: signedInBrowser, log: quiet });
const connected = await signedIn.connect();
check(connected.ok === true && connected.state === SESSION_STATES.authenticated, 'an already-signed-in profile is authenticated at once', connected.state);
check(connected.account === 'admin@example.test', 'and the account email is taken from the page');
check(signedIn.status().authenticated === true, 'and the status agrees');
check(signedInBrowser.calls.signIns === 0, 'and NO plain sign-in window is opened (the probe is enough)');

const needBrowser = fakeBrowser({ probe: SIGNIN_PROBE });
const needSignIn = createConsoleSession({ browser: needBrowser, log: quiet });
const started = await needSignIn.connect();
check(started.state === SESSION_STATES.authenticating, 'a signed-out profile opens the PLAIN window and waits', started.state);
check(started.signIn === true, 'and says a sign-in window was opened (not Playwright)');
check(started.account === null, 'with no account claimed');
check(needBrowser.calls.signIns === 1, 'exactly ONE plain sign-in window was requested');
check(needSignIn.status().message === SESSION_MESSAGES.authenticating, 'and the instruction sentence is the authenticating one');

// ------------------------------------------------------------------ [3] expiry
section(3, 'a sign-in page AFTER a confirmed sign-in is an expiry');

let landing = CONSOLE_PROBE;
const flaky = createConsoleSession({ browser: fakeBrowser({ probe: () => landing }), log: quiet });
await flaky.connect();
check(flaky.status().state === SESSION_STATES.authenticated, 'signed in');
landing = SIGNIN_PROBE;
const expired = await flaky.verify();
check(expired.state === SESSION_STATES.expired, 'and a later sign-in page is an EXPIRY, not a first use', expired.state);
check(flaky.status().message === SESSION_MESSAGES.expired, 'with the expired sentence');

// ------------------------------------------------------------------ [4] the door to the page
section(4, 'the only door to the page is shut unless the session is authenticated');

const closed = createConsoleSession({ browser: fakeBrowser({ probe: SIGNIN_PROBE }), log: quiet });
const refused = await closed.evaluateInPage(async () => ({ ok: true }), {});
check(refused.ok === false && refused.error === 'console_not_authenticated', 'an unauthenticated request is refused', JSON.stringify(refused.error));
await closed.connect();
const stillRefused = await closed.evaluateInPage(async () => ({ ok: true }), {});
check(stillRefused.ok === false, 'a page that is still awaiting sign-in is refused too');

const open = createConsoleSession({ browser: fakeBrowser({ probe: CONSOLE_PROBE }), log: quiet });
await open.connect();
const allowed = await open.evaluateInPage(async () => ({ ok: true, result: 42 }), {});
check(allowed.ok === true, 'an authenticated request is allowed');
check((await open.ensureAuthenticated()).ok === true, 'and ensureAuthenticated confirms it without re-navigating');

// ------------------------------------------------------------------ [5] disconnect + full sign-out
section(5, 'disconnect closes the browser; clear is the full sign-out');

const browser = fakeBrowser({ probe: CONSOLE_PROBE });
const disposable = createConsoleSession({ browser, log: quiet });
await disposable.connect();
const disconnected = await disposable.disconnect();
check(disconnected.ok === true && disconnected.state === SESSION_STATES.none, 'disconnect returns to none');
check(browser.calls.closes === 1 && browser.calls.resets === 0, 'and CLOSES without clearing the profile');

const browser2 = fakeBrowser({ probe: CONSOLE_PROBE });
const signer = createConsoleSession({ browser: browser2, log: quiet });
await signer.connect();
await signer.disconnect({ clear: true });
check(browser2.calls.resets === 1, 'clear RESETS the profile (the sign-in is forgotten)');

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
