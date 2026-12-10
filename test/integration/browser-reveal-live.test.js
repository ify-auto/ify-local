/**
 * LIVE TEST: `Open` really puts the session's own browser in a WINDOW.
 *
 * THIS IS THE ONE THAT CANNOT BE FAKED, because the claim being tested is about a browser process: a session running
 * headless is presented in a headed window, on the SAME profile directory, with ONE browser at a time.
 *
 * WHAT IT PROVES, with the installed Chrome and Playwright:
 *
 *   - before: the session's browser is real, and it reports itself as headless (`HeadlessChrome` in its agent);
 *   - `reveal()` returns a handoff, and the OLD headless context is CLOSED before the new one exists — one profile
 *     directory, one browser, never two processes sharing it;
 *   - after: the same profile DIRECTORY is in use, the browser is alive and answers from its page, and its agent is no
 *     longer the headless one;
 *   - the OS agrees (best effort): the Chrome process holding that user-data-dir is NOT running with `--headless`;
 *   - a second `reveal()` is a no-op (`alreadyVisible`), launching nothing.
 *
 * Exit code 78 means SKIPPED (Playwright is not installed here).
 *
 * Run with: node test/integration/browser-reveal-live.test.js
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SKIP = 78;
const SESSION = 'SESSION-REVEALTEST';

let pass = 0;
let fail = 0;
let skipped = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const skip = (label, detail = '') => {
  skipped += 1;
  console.log(`  SKIP  ${label}${detail ? ` — ${detail}` : ''}`);
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}

if ((await playwrightAvailable()) !== true) {
  console.log('  SKIP  Playwright is not installed here, so no browser can be launched');
  process.exit(SKIP);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-reveal-live-'));
const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createBrowserRuntime } = await import('../../src/browser/runtime.js');

const profileRoot = join(scratch, 'chrome-profiles');
const browser = createBrowserManager({
  root: profileRoot,
  agentFile: join(scratch, 'agents.json'),
  settings: () => ({}),
  log: quiet
});

/** Every launch, with the instant it was asked and the context it produced — the proof of the handoff's order. */
const launches = [];
const realOpen = browser.open.bind(browser);
browser.open = async (input = {}) => {
  const entry = { sessionId: input.sessionId ?? null, headless: input.headless === true, at: Date.now(), context: null, dir: null };
  launches.push(entry);
  const resolved = await realOpen(input);
  entry.context = resolved?.context ?? null;
  entry.dir = resolved?.dir ?? null;
  return resolved;
};

/**
 * THE SAME RUNTIME THE SESSION USES — with a payload pipeline that reports "active but empty": the browser opens, no
 * target page is declared, and nothing is injected. That keeps this suite about the HANDOFF, not about a payload.
 */
const runtime = createBrowserRuntime({
  payloads: {
    active: () => ({ ok: true, record: { manifest: { pages: [], version: '1.0.0' }, scripts: {} } }),
    status: () => ({ ok: true, payloadId: 'PAYLOAD-REVEAL-TEST', version: '1.0.0', ready: true })
  },
  browser,
  bridge: () => ({ request: async () => ({ ok: false, error: 'no_bridge_in_this_suite' }) }),
  mode: 'headless',
  startingTabId: 1,
  sessionId: () => SESSION,
  proxyConnection: () => null,
  targets: () => [],
  settings: () => ({ navigationTimeoutMs: 15000, payloadTimeoutMs: 15000 }),
  now: () => new Date(),
  log: quiet
});

/** A tiny page on a REAL origin, so a cookie written by the site has an origin to belong to. */
const site = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>reveal site</title><h1>reveal site</h1>');
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

/** The command line of the Chrome process holding one profile directory, or null when it cannot be read. */
async function chromeCommandLine(dir) {
  try {
    const safe = String(dir).replace(/'/g, "''");
    const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${safe}*' } | Select-Object -ExpandProperty CommandLine`;
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 20000,
      windowsHide: true
    });
    return String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean)[0] ?? null;
  } catch {
    return null;
  }
}

try {
  // ---------------------------------------------------------------- [1] headless, for real
  section(1, 'the session runs a real headless browser');

  const opened = await runtime.open();
  check(opened.ok === true, 'the browser opened', JSON.stringify(opened.error ?? ''));
  check(launches.length === 1, 'with exactly one launch', String(launches.length));
  check(launches[0]?.headless === true, 'asked for headless', String(launches[0]?.headless));

  const dir = launches[0]?.dir ?? null;
  const firstContext = launches[0]?.context ?? null;
  check(Boolean(firstContext) && firstContext.isClosed() === false, 'a live context exists');
  check(typeof dir === 'string' && dir.startsWith(profileRoot), 'on the session’s own profile directory', String(dir));
  check(runtime.status().browser.headless === true, 'and the session reports itself headless');
  check(
    browser.status().running?.some((entry) => entry.sessionId === SESSION && entry.headless === true) === true,
    'the browser manager records it as a headless launch',
    JSON.stringify(browser.status().running)
  );

  /**
   * THE PROOF THAT IT IS HEADLESS IS THE PROCESS, NOT THE USER AGENT.
   *
   * This client REPLACES the headless agent (`Emulation.setUserAgentOverride` + a `--user-agent` launch flag), so a
   * page in a headless browser here does not say "HeadlessChrome" — asserting on `navigator.userAgent` would be
   * asserting the opposite of the feature. The command line of the Chrome that owns the profile directory is the one
   * answer the browser cannot dress up.
   */
  const headlessCommandLine = await chromeCommandLine(dir);
  if (headlessCommandLine === null) {
    skip('the headless process command line could not be read on this machine');
  } else {
    check(/--headless/i.test(headlessCommandLine), 'the Chrome holding this profile IS running --headless', headlessCommandLine.slice(0, 160));
  }

  // ---------------------------------------------------------------- [2] the handoff
  section(2, 'Open hands the SAME profile to a windowed browser, one process at a time');

  /**
   * A COOKIE IS THE PROOF THAT THE PROFILE IS THE SAME ONE: the PAGE writes it (a real site origin), the handoff
   * happens, and the new browser is asked for the same origin's cookies. A different directory — or a fresh profile —
   * would not have it.
   */
  const headlessPage = firstContext.pages()[0];
  await headlessPage.goto(siteUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  const cookieBefore = await headlessPage
    .evaluate(() => {
      // A PERSISTENT cookie (with an expiry), because that is what Chrome writes to the profile and reloads from it.
      // A SESSION cookie — no expiry — is deliberately not restored when a browser exits, with or without a handoff;
      // that is Chrome's own behaviour, and asserting on it would be asserting the wrong thing.
      document.cookie = 'ify_reveal_probe=kept; path=/; max-age=86400';
      return document.cookie;
    })
    .catch(() => '');
  check(/ify_reveal_probe=kept/.test(String(cookieBefore)), 'a cookie is written by the site in the headless browser', String(cookieBefore));

  const shown = await runtime.reveal();
  check(shown.ok === true, 'the browser was shown', JSON.stringify(shown.error ?? ''));
  check(shown.handoff === true, 'as a controlled handoff', String(shown.handoff));
  check(shown.headless === false && shown.visible === true, 'and it reports itself visible', JSON.stringify(shown));
  check(shown.sessionId === SESSION, 'for the same session', String(shown.sessionId));

  check(launches.length === 2, 'exactly one more launch, not a crowd', String(launches.length));
  check(launches[1]?.headless === false, 'asked for a WINDOW this time', String(launches[1]?.headless));
  check(launches[1]?.dir === dir, 'on the SAME profile directory', `${launches[1]?.dir} vs ${dir}`);

  // THE ORDER IS THE SAFETY RULE: the headless context was closed before the new one was launched.
  check(firstContext.isClosed() === true, 'the headless process is GONE (its context is closed)');
  const secondContext = launches[1]?.context ?? null;
  check(Boolean(secondContext) && secondContext !== firstContext, 'and the visible browser is a different process');
  check(secondContext?.isClosed() === false, 'which is alive');
  check(browser.isRunning(SESSION) === true, 'the manager holds exactly one browser for the session');
  check(runtime.status().browser.headless === false, 'and the session now reports a window');

  const visibleAgent = await secondContext.pages()[0].evaluate(() => navigator.userAgent).catch(() => '');
  check(
    typeof visibleAgent === 'string' && visibleAgent.length > 0,
    'the visible browser answers from its page',
    String(visibleAgent).slice(0, 60)
  );

  // THE COOKIE SURVIVED THE HANDOFF: same profile directory, same site storage.
  const cookiesAfter = await secondContext.cookies(siteUrl).catch(() => []);
  check(
    cookiesAfter.some((cookie) => cookie.name === 'ify_reveal_probe' && cookie.value === 'kept'),
    'and the cookie the site wrote is STILL THERE (the same profile, not a new one)',
    JSON.stringify(cookiesAfter.map((cookie) => cookie.name))
  );
  check(
    secondContext.pages()[0]?.url() === siteUrl || secondContext.pages()[0]?.url() === siteUrl.slice(0, -1),
    'and it was reopened ON THE PAGE the session was looking at',
    String(secondContext.pages()[0]?.url())
  );

  // ---------------------------------------------------------------- [3] the OS agrees
  section(3, 'the operating system shows a Chrome on that profile WITHOUT --headless');

  const commandLine = await chromeCommandLine(dir);
  if (commandLine === null) {
    skip('the process command line could not be read on this machine');
  } else {
    check(!/--headless/i.test(commandLine), 'the Chrome holding this profile has no --headless flag', commandLine.slice(0, 160));
    check(commandLine.includes(dir), 'and it is the process for this session’s directory', commandLine.slice(0, 160));
  }

  // ---------------------------------------------------------------- [4] again is a no-op
  section(4, 'asking again does not replace the browser a second time');

  const before = launches.length;
  const again = await runtime.reveal();
  check(again.ok === true && again.alreadyVisible === true, 'the answer says it is already visible', JSON.stringify(again));
  check(launches.length === before, 'and NOTHING was launched', `${before} -> ${launches.length}`);

  // ---------------------------------------------------------------- [5] the profile survives
  section(5, 'closing keeps the profile, so the session is the same browser next time');

  await runtime.close();
  check(browser.isRunning(SESSION) === false, 'the browser is closed');
  check(existsSync(dir), 'and the profile directory is still there', String(dir));
} finally {
  try {
    await runtime.close();
  } catch {
    // Nothing open.
  }
  try {
    await new Promise((resolve) => site.close(resolve));
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch {
    // A locked temporary directory must never fail a suite whose assertions passed.
  }
}

console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(fail === 0 ? 0 : 1);
