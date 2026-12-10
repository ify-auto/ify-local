/**
 * DIAGNOSTIC: why does the portal's guard (BLS-SEC-014) refuse the session's browser and not the
 * operator's own Chrome?
 *
 * WHAT IT DOES, and it is a MEASUREMENT, not a guess:
 *
 *   RUN A  the session's browser exactly as production launches it — `createBrowserManager()` with the
 *          real launch options, the real fingerprint script, the real document-start init script and the
 *          real `__ifyBridge` binding;
 *   RUN B  the same Chrome binary, started the way a person starts it: `spawn`, its own user-data
 *          directory, NO CDP client, nothing injected.
 *
 * Both load one local page that records what a bot guard can read — `navigator.webdriver` and whether its
 * getter is still NATIVE, the CDP console-getter leak, the globals a driver leaves behind, plugins,
 * `navigator.userAgentData`, WebGL, screen metrics, and the request headers the server actually received —
 * and post it back here. The tool then prints the DIFFERENCES only.
 *
 * A difference is a fingerprint. A signal that is identical in both is not your bug.
 *
 *   node tools/probe-guard.mjs            both runs, diff
 *   node tools/probe-guard.mjs --json     the raw reports as well
 *
 * It opens two real Chrome windows and closes them; nothing is written outside a temporary directory.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBrowserManager } from '../src/browser/manager.js';
import { launchOptions } from '../src/browser/chrome.js';
import { initScript, planFor } from '../src/browser/inject.js';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

/** The page: everything a guard reads, in one object, plus the CDP leak armed before any output. */
const PROBE = `<!doctype html><html><head><meta charset="utf-8"><title>probe</title>
<script>
window.__probe = () => {
  const out = {};
  const native = (fn) => {
    try { return /\\[native code\\]/.test(Function.prototype.toString.call(fn)); } catch (e) { return null; }
  };
  const descriptorNative = (object, key) => {
    try {
      const d = Object.getOwnPropertyDescriptor(object, key);
      return d && d.get ? native(d.get) : null;
    } catch (e) { return null; }
  };

  // 1. THE MARKER, and whether the value was faked.
  out.webdriver = navigator.webdriver;
  out.webdriverGetterNative = descriptorNative(Navigator.prototype, 'webdriver');
  out.uaGetterNative = descriptorNative(Navigator.prototype, 'userAgent');
  out.appVersionGetterNative = descriptorNative(Navigator.prototype, 'appVersion');
  out.toStringIsNative = native(Function.prototype.toString);

  // 2. THE CDP LEAK: a getter on a console argument only fires when a debugger is reading it.
  out.consoleGetterLeak = window.__consoleLeak === true;

  // 3. WHAT A DRIVER LEFT IN THE PAGE.
  const suspicious = [];
  for (const key of Object.getOwnPropertyNames(window)) {
    if (/^(__ify|__playwright|__pw|__puppeteer|cdc_|_\\$cdc|_\\$wdc|__driver|__webdriver|__selenium|_Selenium|callPhantom|__nightmare|__phantomas|domAutomation|spawn|emit|Buffer|IFY)/.test(key)) suspicious.push(key);
  }
  out.suspiciousGlobals = suspicious.sort();
  out.ifyBridge = typeof window.__ifyBridge;
  out.ifyBridgeNative = typeof window.__ifyBridge === 'function' ? native(window.__ifyBridge) : null;
  out.ify = typeof window.IFY;
  out.payloadRan = window.__payloadRan === true;

  // 4. THE BROWSER'S OWN SHAPE.
  out.userAgent = navigator.userAgent;
  out.appVersion = navigator.appVersion;
  out.platform = navigator.platform;
  out.vendor = navigator.vendor;
  out.languages = navigator.languages;
  out.language = navigator.language;
  out.hardwareConcurrency = navigator.hardwareConcurrency;
  out.deviceMemory = navigator.deviceMemory;
  out.maxTouchPoints = navigator.maxTouchPoints;
  out.plugins = navigator.plugins.length;
  out.mimeTypes = navigator.mimeTypes.length;
  out.pdfViewerEnabled = navigator.pdfViewerEnabled;
  out.chrome = typeof window.chrome;
  out.chromeKeys = window.chrome ? Object.keys(window.chrome).sort() : [];
  out.chromeRuntime = window.chrome ? typeof window.chrome.runtime : null;
  out.connection = navigator.connection ? navigator.connection.effectiveType : null;
  out.userAgentData = navigator.userAgentData
    ? { brands: navigator.userAgentData.brands, mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform }
    : null;

  // 5. WHAT THE PAGE CAN MEASURE ABOUT ITS OWN WINDOW.
  out.outerWidth = window.outerWidth;
  out.outerHeight = window.outerHeight;
  out.innerWidth = window.innerWidth;
  out.innerHeight = window.innerHeight;
  out.screen = [screen.width, screen.height, screen.availWidth, screen.availHeight];
  out.devicePixelRatio = window.devicePixelRatio;
  out.hasFocus = document.hasFocus();
  out.visibility = document.visibilityState;

  // 6. GPU AND CLOCK: the two a virtualised browser gets wrong.
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
    out.webglVendor = info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : null;
    out.webglRenderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
  } catch (e) { out.webglVendor = 'error'; }
  out.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  out.offsetMinutes = new Date().getTimezoneOffset();
  out.locale = Intl.DateTimeFormat().resolvedOptions().locale;

  return out;
};

// THE LEAK MUST BE ARMED BEFORE ANY CONSOLE OUTPUT, and read after it has had a chance to fire.
try {
  const error = new Error('probe');
  Object.defineProperty(error, 'stack', { configurable: true, get() { window.__consoleLeak = true; return 'stack'; } });
  console.debug('probe', error);
} catch (e) {}

window.__send = () => fetch('/report?run=' + (new URL(location.href).searchParams.get('run') || 'A'), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ probe: window.__probe() })
}).catch(() => {});
window.addEventListener('load', () => setTimeout(() => window.__send(), 500));
<\/script></head><body><h1>probe</h1></body></html>`;

/** The Chrome a person runs, for the control run. */
function chromePath() {
  const configured = String(process.env.CHROME_EXECUTABLE_PATH ?? '').trim();
  if (configured && existsSync(configured)) return configured;
  const candidates = [
    join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['LOCALAPPDATA'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

/** Waits for one report, or gives up. */
function waitFor(store, run, ms) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (store[run]) return resolve(store[run]);
      if (Date.now() - started >= ms) return resolve(null);
      setTimeout(tick, 100);
    };
    tick();
  });
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-guard-probe-'));
const reports = {};
const headers = {};

const server = createServer((req, res) => {
  const run = new URL(req.url ?? '/', 'http://x').searchParams.get('run') ?? 'unknown';
  if (req.url?.startsWith('/report') && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        reports[run] = JSON.parse(body);
      } catch {
        reports[run] = { probe: { error: 'unparsable' } };
      }
      res.writeHead(204).end();
    });
    return;
  }
  headers[run] = req.headers;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(PROBE);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const binary = chromePath();
if (!binary) {
  console.log('  SKIP  no Chrome found (set CHROME_EXECUTABLE_PATH to its absolute path)');
  process.exit(0);
}

let context = null;
let child = null;
const contexts = [];

/** One Playwright run with exactly the pieces its kind asks for. */
async function playwrightRun(kind, run) {
  const { chromium } = await import('playwright');
  const context = await chromium.launchPersistentContext(join(scratch, `profile-${run}`), launchOptions({ settings: {} }));
  contexts.push(context);
  if (kind !== 'launch') {
    // The SAME binding production exposes, under the SAME name.
    await context.exposeBinding('__ifyBridge', async () => ({ ok: true, data: null }));
  }
  if (kind === 'production') {
    // THE REAL PATH: the manager, with the page channel, the launch options and the document-start init
    // script the runtime builds. Whatever this reports is what the portal sees.
    const manager = createBrowserManager({ root: join(scratch, 'profiles'), log: quiet });
    const opened = await manager.open({
      sessionId: 'SESSION-PROBE001',
      headless: false,
      initScripts: [initScript({ plan: planFor(active), sessionId: 'SESSION-PROBE001', token: 'probe-token' })],
      token: 'probe-token',
      bridge: async () => ({ ok: true, data: null })
    });
    if (opened.ok !== true) return null;
    contexts.push(opened.context);
    const page = opened.context.pages()[0] ?? (await opened.context.newPage());
    await page.goto(`${origin}/page?run=${run}`, { waitUntil: 'domcontentloaded' });
    return waitFor(reports, run, 25000);
  }
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(`${origin}/page?run=${run}`, { waitUntil: 'domcontentloaded' });
  return waitFor(reports, run, 25000);
}

const active = {
  ok: true,
  id: 'probe',
  version: '0.0.0-probe',
  record: {
    manifest: {
      id: 'probe',
      schema: { events: [] },
      pages: [{ id: 'PROBE', target: `${origin}/page`, match: ['127.0.0.1'], script: ['MAIN'] }]
    },
    scripts: { MAIN: 'window.__payloadRan = true;' }
  }
};

try {
  // P = Playwright's LAUNCH OPTIONS alone · Q = + the binding · A = + our injection (production) · B = plain Chrome
  const P = await playwrightRun('launch', 'P');
  const Q = await playwrightRun('binding', 'Q');
  const A = await playwrightRun('production', 'A');

  child = spawn(
    binary,
    [
      `--user-data-dir=${join(scratch, 'control-profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      `${origin}/page?run=B`
    ],
    { stdio: 'ignore', detached: false }
  );
  const B = await waitFor(reports, 'B', 60000);

  const runs = { P, Q, A, B };
  const missing = Object.entries(runs).filter(([, value]) => !value).map(([key]) => key);
  if (missing.length > 0) {
    console.log(`  FAIL  these runs did not report: ${missing.join(', ')}`);
    process.exit(1);
  }

  // ---- THE MATRIX: what each layer adds, measured against the plain browser ------------------
  const flat = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  const keys = [...new Set(Object.values(runs).flatMap((value) => Object.keys(value.probe)))].sort();

  const header = '  signal'.padEnd(30) + 'plain (B)'.padEnd(26) + 'overrides'.padEnd(14) + 'binding'.padEnd(14) + 'injection';
  console.log('\n  WHAT EACH LAYER ADDS — "plain" is the browser a person runs');
  console.log('  ' + '-'.repeat(104));
  console.log(header);
  console.log('  ' + '-'.repeat(104));

  let leaks = 0;
  for (const key of keys) {
    const cols = ['B', 'P', 'Q', 'A'].map((run) => flat(runs[run].probe[key]));
    if (new Set(cols).size === 1) continue;
    leaks += 1;
    const [b, p, q, a] = cols;
    const mark = (value) => (value === b ? '·' : value);
    console.log(
      `  ${key.padEnd(28)}${b.slice(0, 24).padEnd(26)}${String(mark(p)).slice(0, 12).padEnd(14)}${String(mark(q)).slice(0, 12).padEnd(14)}${String(mark(a)).slice(0, 30)}`
    );
  }
  if (leaks === 0) console.log('  none: every signal is identical to the plain browser');

  const headerKeys = ['user-agent', 'accept-language', 'sec-ch-ua', 'sec-ch-ua-platform', 'sec-ch-ua-mobile'];
  console.log('\n  REQUEST HEADERS');
  console.log('  ' + '-'.repeat(104));
  for (const key of headerKeys) {
    const cols = ['B', 'P', 'Q', 'A'].map((run) => flat(headers[run]?.[key] ?? null));
    if (new Set(cols).size === 1) continue;
    console.log(`  ${key}: plain=${cols[0]} overrides=${cols[1]} binding=${cols[2]} injection=${cols[3]}`);
  }

  console.log(`\n  ${leaks} page signals differ somewhere (· = identical to the plain browser)`);

  if (process.argv.includes('--json')) {
    console.log('\n  RAW REPORTS');
    console.log(JSON.stringify(Object.fromEntries(Object.entries(runs).map(([key, value]) => [key, value.probe])), null, 2));
  }
} catch (error) {
  console.log(`  FAIL  the probe threw: ${error?.stack ?? error}`);
} finally {
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {
    // Already gone.
  }
  for (const open of contexts) {
    try {
      await open.close();
    } catch {
      // Already closed.
    }
  }
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows keeps a handle for a moment; the report is already printed.
  }
}
