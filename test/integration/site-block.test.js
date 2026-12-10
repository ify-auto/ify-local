/**
 * Integration: a site that REFUSES the browser is reported as a refusal, and the client backs off.
 *
 * THE LIVE FAILURE THIS PINS (reproduced against the real portal):
 *
 *   HTTP 403
 *   BLS International — "Unusual activity detected. We noticed something unusual on your account.
 *   Status: Requires verification. Reference: BLS-SEC-014"
 *   …reached through https://spainfraudcheck.blsinternational.com/BLS_Alert.html
 *
 * `goto()` resolves for that page exactly as it does for a good one, so before this suite the session
 * settled `completed` and the operator pressed start again — each press another request to a site that was
 * already counting them. Now the navigation is REFUSED with the site's own code, the payload's run is not
 * reported, and `session/session.js` holds the session for a cooldown.
 *
 * REAL CHROME, LOCAL SERVER: the pages are served here, with the portal's own wording copied verbatim, so
 * no third-party site is driven by the test suite.
 *
 * Run with: node test/integration/site-block.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createBrowserRuntime } = await import('../../src/browser/runtime.js');
const { SITE_CODES } = await import('../../src/browser/signals.js');

const FRAUD_PAGE =
  '<!doctype html><html><head><title>BLS International</title></head><body>' +
  '<h1>BLS International</h1><p><strong>Unusual activity detected</strong> - We noticed something unusual on ' +
  'your account.</p><p>Status: Requires verification</p><p>Reference: BLS-SEC-014</p></body></html>';
const REGION_PAGE =
  '<!doctype html><html><body><h1>BLS International</h1>' +
  "<p>We're unable to initialize the application for your region</p></body></html>";
const GOOD_PAGE =
  '<!doctype html><html><head><title>Morocco BLS Spain Visa</title></head><body>' +
  '<h1>Welcome to the Official Website Spain Visa Application Centre in Morocco</h1>' +
  '<script>window.__payloadSawTheApp = window.__payloadRan === true;</script></body></html>';

let clearanceIssued = false;
/** How many times each path was requested — the "did the client hammer it" question, as a number. */
const hits = {};

const server = createServer((req, res) => {
  const path = String(req.url ?? '/').split('?')[0];
  hits[path] = (hits[path] ?? 0) + 1;

  if (path === '/favicon.ico') return res.writeHead(204).end();

  if (path === '/fraud') {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(FRAUD_PAGE);
  }
  if (path === '/region') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(REGION_PAGE);
  }
  if (path === '/rate') {
    res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Too many requests');
  }
  if (path === '/clearance') {
    // A STALE CLEARANCE COOKIE: the CDN refuses while it is presented, and serves the page once it is gone.
    // That is exactly what a re-fingerprinted browser meets, and the client must recover from it ONCE.
    const cookie = String(req.headers.cookie ?? '');
    if (cookie.includes('cf_clearance=')) {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><h2>Request blocked</h2></body></html>');
    }
    clearanceIssued = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(GOOD_PAGE);
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  return res.end(GOOD_PAGE);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const scratch = mkdtempSync(join(tmpdir(), 'ify-site-block-'));
const root = join(scratch, 'chrome-profiles');

/** The active payload, with a script that leaves a mark only an actually-run payload leaves. */
const active = {
  ok: true,
  id: 'blsify',
  version: '0.0.0-block',
  record: {
    manifest: {
      id: 'blsify',
      schema: { events: [{ type: 'progress' }] },
      pages: [{ id: 'IFY-PAGE', target: `${base}/ok`, match: ['127.0.0.1'], script: ['MARK'] }]
    },
    scripts: { MARK: 'window.__payloadRan = true;' }
  }
};

const payloads = {
  active: () => active,
  gate: () => ({ ready: true }),
  status: () => ({ ready: true, payloadId: 'blsify', version: active.version })
};

const manager = createBrowserManager({ root, log: { info() {}, warn() {}, problem() {} } });
const logs = [];

try {
  const runtime = createBrowserRuntime({
    payloads,
    browser: manager,
    mode: 'headless',
    sessionId: () => 'SESSION-BLOCK001',
    settings: () => ({ navigationTimeoutMs: 20000, payloadTimeoutMs: 20000 }),
    targets: () => [{ pageId: 'IFY-PAGE', target: `${base}/ok` }],
    bridge: () => ({ request: async () => ({ ok: true, data: { ok: true } }) }),
    log: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), problem: (...args) => logs.push(args) }
  });

  // ------------------------------------------------------------------ [1] the launch itself
  section(1, 'the session opens on a page the site served');
  const opened = await runtime.open();
  check(opened.ok === true, 'the session opened its target', JSON.stringify(opened));
  equal(await runtime.inspect().then((state) => state.url), `${base}/ok`, 'and the page is the target');

  // ------------------------------------------------------------------ [2] the fraud page
  section(2, 'the portal’s fraud page is REFUSED, not reported as a completed run');
  const fraud = await runtime.navigate(`${base}/fraud`);
  equal(fraud.ok, false, 'the navigation is refused');
  equal(fraud.error, SITE_CODES.blocked, 'with the block code, so the session can hold itself back');
  equal(fraud.status, 403, 'carrying the status the site answered');
  check(/unusual activity/i.test(fraud.message), 'and the site’s own wording is in the message', fraud.message);
  const afterFraud = await runtime.inject();
  equal(afterFraud.ok, false, 'and the payload is NOT run in that document');
  equal(afterFraud.error, SITE_CODES.blocked, 'for the same reason');
  check(
    logs.some((entry) => entry[1]?.step === 'payload-refused'),
    'which the log records as a refusal of the payload, not as a run'
  );

  // ------------------------------------------------------------------ [3] the region refusal
  section(3, 'the region refusal keeps its own name, because it is fixed by the launch options');
  const region = await runtime.navigate(`${base}/region`);
  equal(region.error, SITE_CODES.region, 'a 200 that says "unable to initialize … for your region" is refused');
  check(/region/.test(region.message), 'and the message says what to fix', region.message);

  // ------------------------------------------------------------------ [4] the rate limit
  section(4, 'a rate limit is told apart from a block');
  const rate = await runtime.navigate(`${base}/rate`);
  equal(rate.error, SITE_CODES.rate, 'HTTP 429 is reported as a rate limit');

  // ------------------------------------------------------------------ [5] the one recovery
  section(5, 'a stale clearance cookie is dropped ONCE, and the page then loads');
  await runtime.open();
  const context = manager.contextOf('SESSION-BLOCK001');
  await context.addCookies([
    { name: 'cf_clearance', value: 'stale', url: base },
    { name: 'sessionid', value: 'keep-me', url: base }
  ]);
  const before = hits['/clearance'] ?? 0;
  const recovered = await runtime.navigate(`${base}/clearance`);
  equal(recovered.ok, true, 'the page loads after the clearance cookie is dropped', JSON.stringify(recovered));
  equal(hits['/clearance'] - before, 2, 'with exactly ONE retry — not a loop');

  const cookies = await context.cookies();
  check(!cookies.some((cookie) => cookie.name === 'cf_clearance'), 'the clearance cookie is gone');
  check(
    cookies.some((cookie) => cookie.name === 'sessionid'),
    'and the site’s own session cookie was NOT touched: only clearance is disposable'
  );
  check(
    logs.some((entry) => entry[1]?.step === 'clearance-cleared'),
    'the recovery is logged, so it is visible rather than silent'
  );
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
} finally {
  try {
    await manager.closeAll({ reason: 'test' });
  } catch {
    // Already closed.
  }
  server.close();
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold the profile directory.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
