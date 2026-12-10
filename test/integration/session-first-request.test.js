/**
 * INTEGRATION: the payload's FIRST request, at document-start, belongs to its run.
 *
 * THE FAILURE THIS PINS (reported from a real session, on the shipped payload):
 *
 *   the request does not name the run it belongs to      (code: unauthorized, reason: execution_required)
 *
 * …and the run failed with it, because the payload's own first line is `await IFY.event.send(...)` and an
 * uncaught refusal is a script failure.
 *
 * WHY IT HAPPENED. The payload starts at document-start — that is the whole point of the Playwright lane
 * — but the run's execution id was minted in `inject()`, i.e. AFTER the document had already started the
 * payload. So the payload's first request reached the shared authorization rule with no run to name, and
 * the rule (correctly) refused it. The run, the frame claim and the name all have to exist BEFORE the
 * document that runs the payload, which is what `start()` now does.
 *
 * ALSO PINNED, because it was the second wall behind the first: the bridge now puts the SENDER's frame
 * (`tabId`/`frameId`) into the event dispatch context. Without it every FORWARDED event (`server`/`both`)
 * was refused with "the request has no tab context" before the main server was ever asked.
 *
 * REAL PIECES: the real session controller, the real Playwright runtime and browser manager, the real
 * bridge, the real event dispatcher and the real authorizer. A local HTTP server stands in for the site.
 *
 * Run with: node test/integration/session-first-request.test.js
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-first-request-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'first-request.db'));

const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createBrowserRuntime } = await import('../../src/browser/runtime.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');
const { createSessionController } = await import('../../src/session/controller.js');
const { createEventController } = await import('../../src/events.js');
const { EventDispatcher, DELIVERY } = await import('../../src/events/dispatcher.js');
const { createAuthorizer, SESSION_LIFECYCLE } = await import('../../src/authorize.js');

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

// THE SITE. Its inline script is the site's own JavaScript; the payload must have started before it runs.
// The blocking subresource is deliberate: `domcontentloaded` — and therefore `inject()` — waits for it,
// while the document-start script runs immediately. That is what makes "the payload's first request
// arrives BEFORE the server calls inject()" a fact of this suite instead of a race it might win.
const PAGE =
  '<!doctype html><html><head><title>first request</title>' +
  '<script src="/slow.js"></script></head><body><h1>ok</h1>' +
  '<script>window.__siteScriptRan = true;</script></body></html>';

const server = createServer((req, res) => {
  const path = String(req.url ?? '/').split('?')[0];
  if (path === '/favicon.ico') return res.writeHead(204).end();
  if (path === '/slow.js') {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('window.__slowLoaded = true;');
    }, 400);
    return undefined;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  return res.end(PAGE);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// THE PAYLOAD, as the shipped one is written: the first thing it does is report.
const active = {
  ok: true,
  id: 'blsify',
  version: '0.0.0-first-request',
  record: {
    manifest: {
      id: 'blsify',
      schema: { events: [{ type: 'progress', delivery: 'server' }] },
      pages: [{ id: 'IFY-PAGE', target: `${base}/ok`, match: ['127.0.0.1'], script: ['REPORT'] }]
    },
    scripts: {
      REPORT:
        "window.__payloadStarted = 'document-start';" +
        'window.__siteHadNotRun = typeof window.__siteScriptRan;' +
        "window.__payloadReported = await IFY.event.send('progress', { step: 'one' });" +
        // THE STAMP IS WRITTEN BY `inject()`. Reading it here, in the same tick the answer arrives,
        // records whether the answer came BEFORE the server ever called `inject()`. Stored as TEXT so a
        // `null` stamp is a value the assertion can see, not an absence it has to guess at.
        'window.__stampWhenAnswered = window.__ifyDocument ? String(window.__ifyDocument.executionId) : "no-record";'
    }
  }
};

const payloads = {
  active: () => active,
  gate: () => ({ ready: true }),
  status: () => ({ ready: true, payloadId: 'blsify', version: active.version })
};
const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-FIRST-1' }), hasCredentials: () => true };

const accepted = [];
const manager = createBrowserManager({ root: join(scratch, 'chrome-profiles'), log: quiet });

// THE PRODUCTION WIRING, with the two cycles broken by late-bound delegations (as `app.js` does).
let controller = null;
const coordinator = {
  activeFor: (input) => controller.activeFor(input),
  ownerFor: (input) => controller.ownerFor(input),
  localSessionFor: (input) => controller.localSessionFor(input)
};

const events = createEventController({
  payloads,
  sessions: coordinator,
  auth,
  api: {
    event: async (input) => {
      accepted.push(input);
      return { ok: true, event: { id: `EV-${accepted.length}` } };
    }
  },
  log: quiet
});

// ONE dispatcher, forwarding every declared type to the main-server lane — the path that needs the frame.
const dispatcher = new EventDispatcher({
  forward: (event, context) => events.send({ event, context }),
  declared: () => DELIVERY.SERVER,
  log: quiet
});

const runtime = createBrowserRuntime({
  payloads,
  browser: manager,
  mode: 'headless',
  startingTabId: 7,
  sessionId: () => 'SESSION-FIRST1',
  settings: () => ({ navigationTimeoutMs: 25000, payloadTimeoutMs: 25000 }),
  targets: () => [{ pageId: 'IFY-PAGE', target: `${base}/ok` }],
  bridge: (input) =>
    createSessionBridge({
      ...input,
      dataScope: {
        forSession: () => ({ ok: false, error: 'profile_required', message: 'no profile in this suite' })
      },
      mail: null,
      events: { dispatch: (event, context) => dispatcher.dispatch(event, context) },
      sessions: { get: () => null, pageNavigation: async () => ({ ok: true, skipped: true, reason: 'duplicate' }) },
      payloads,
      ops: input.ops,
      log: quiet
    }),
  log: quiet
});

controller = createSessionController({
  payloads,
  runtime,
  auth,
  supported: () => true,
  startingTabId: 7,
  log: quiet
});

try {
  // ------------------------------------------------------------------ [1] the first request
  section(1, "the payload's FIRST request is authorized as its run");
  const started = await controller.start({ url: `${base}/ok` });
  check(started.ok === true, 'the session started', JSON.stringify(started));

  const page = manager.contextOf('SESSION-FIRST1')?.pages()?.[0] ?? null;
  check(page !== null, 'the session has its page');

  const early = await page.evaluate(() => ({
    started: window.__payloadStarted ?? null,
    siteHadNotRun: window.__siteHadNotRun ?? null,
    reported: window.__payloadReported ?? null,
    siteSaw: window.__siteScriptRan === true,
    stampWhenAnswered: window.__stampWhenAnswered ?? 'missing'
  }));
  equal(early.started, 'document-start', 'the payload ran at document-start');
  equal(early.siteHadNotRun, 'undefined', "and before the site's own inline script");
  equal(early.siteSaw, true, 'which the site ran afterwards');
  equal(
    early.stampWhenAnswered,
    'null',
    'and the request was answered BEFORE the run was stamped into the document (i.e. before inject())'
  );
  check(
    early.reported !== null && typeof early.reported === 'object',
    "the first event was answered with the server's own reply",
    JSON.stringify(early.reported)
  );
  check(
    early.reported !== null && early.reported.ok !== false,
    'and was NOT refused for naming no run',
    JSON.stringify(early.reported)
  );
  equal(accepted.length, 1, 'the main-server lane received exactly one event');
  check(
    typeof accepted[0]?.session === 'string' && accepted[0].session.startsWith('SESS-'),
    'under the session the frame belongs to',
    JSON.stringify(accepted[0]?.session)
  );

  // ------------------------------------------------------------------ [2] one run, named once
  section(2, "one run, named once — the injection adopts the launch's id");
  const runId = controller.status().sessions[0]?.executionId ?? null;
  check(
    /^EXEC-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(String(runId)),
    'the recorded run has an EXEC-* id',
    String(runId)
  );
  const live = await runtime.inspect({ tabId: 7, frameId: 0 });
  equal(live.installed?.executionId, runId, 'and the document is stamped with that same id (no rename)');
  equal(controller.ownerFor({ tabId: 7, frameId: 0 })?.executionId, runId, 'the frame owner answers with it');

  // ------------------------------------------------------------------ [3] the duplicate rule survived
  section(3, 'the duplicate rule is unchanged: the same document does not run twice');
  const rowsBefore = controller.status().sessions.length;
  const again = await controller.start({ url: `${base}/ok` });
  check(again.ok !== true && again.skipped === true, 'a second start is skipped', JSON.stringify(again));
  equal(again.reason, 'duplicate', 'with the duplicate reason');
  equal(controller.status().sessions.length, rowsBefore, 'and it recorded no second session');

  // ------------------------------------------------------------------ [4] the refusal this fixes
  section(4, 'the refusal this ordering removes is still reachable — and still says what happened');
  const owningWithoutRun = {
    ownerFor: () => ({
      sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD',
      executionId: null,
      profileId: null,
      url: `${base}/ok`,
      tabId: 7,
      frameId: 0
    })
  };
  const { authorize } = createAuthorizer({
    sessions: owningWithoutRun,
    now: () => new Date(),
    lifecycle: SESSION_LIFECYCLE.any
  });
  const unnamed = await authorize({ tabId: 7, frameId: 0, executionId: null, url: `${base}/ok` });
  equal(unnamed.ok, false, 'a request with no run is refused');
  equal(unnamed.reason, 'execution_required', 'with the reason that names the cause');
  equal(unnamed.message, 'the request does not name the run it belongs to', 'and the message the operator saw');
} finally {
  try {
    await runtime.close();
  } catch {
    // A context that is already gone needs no closing.
  }
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows keeps a handle to the scratch directory for a moment; the run's verdict is already decided.
  }
}

console.log(`\n${pass} checks passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

