/**
 * INTEGRATION: `actions / proxy / rotation` from a REAL payload, in a REAL Chrome — and NO RELAUNCH.
 *
 * THE PROPERTY THAT CANNOT BE FAKED. A rotation used to destroy the very document that asked for it: the
 * session was stopped (Chrome exited) and started again on the new proxy, so the answer had to be written
 * before the page died. That is over. Every launch is now pointed at the session's own egress RELAY, and a
 * rotation moves the relay's upstream — so the asking document KEEPS RUNNING, in a headless session and in
 * one with a window alike.
 *
 * So this suite proves the harder thing:
 *
 *   1. the launch carried the session's RELAY as its `proxy` option — one loopback address, not the proxy;
 *   2. `await IFY.events.emit('actions', { lan: 'proxy', action: 'rotation' })` resolved, in the SAME
 *      document, saying `restart: 'live'`, `resume: 'none'`, the proxy it moved to and the one it replaced;
 *   3. the document was STILL ALIVE after the rotation — it reported itself 400 ms later (a stop→start would
 *      have destroyed it), and NO second browser was ever launched;
 *   4. the relay really moved — AND THE WIRE AGREES: the browser manager reports the NEW proxy as the upstream
 *      of the SAME relay port the browser was launched at, and the next request the SAME document makes is
 *      carried by the NEW forwarding proxy (the site stamps which egress carried it, so this is measured, not
 *      inferred);
 *   5. the session is still OPEN, on the new proxy, with nothing pending.
 *
 * A tiny forwarding proxy stands on each port, and a real site answers on a third — so the request from the
 * browser, through the relay, is a real one. Chrome does NOT bypass loopback here: measured, a page load at
 * this site through a dead proxy fails with `ERR_PROXY_CONNECTION_FAILED`, so a load that arrives at the site
 * has been through the egress. Exit code 78 means SKIPPED (Playwright is not installed here) — never a pass.
 *
 * Run with: node test/integration/proxy-rotation.test.js
 */

import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}

/** A real HTTP forwarder: what a proxy actually is, on a port this suite owns. */
function forwardingProxy(label = 'unknown') {
  return createServer((incoming, outgoing) => {
    let target = null;
    try {
      target = new URL(incoming.url);
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: incoming.method,
        // THE STAMP: the site can say which egress carried a request, so "the next request left through the NEW
        // proxy" is an assertion about the wire rather than about what the relay reports about itself.
        headers: { ...incoming.headers, 'x-egress': label }
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      }
    );
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
}

/** Waits for a predicate, so the suite asserts an outcome instead of racing a timer. */
async function waitFor(predicate, { timeout = 90000, every = 100 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  return false;
}

async function main() {
  if ((await playwrightAvailable()) !== true) {
    console.log('  SKIP  Playwright is not installed (npm install in local/, then re-run)');
    process.exit(SKIP);
  }

  const scratch = mkdtempSync(join(tmpdir(), 'ify-proxy-rotation-live-'));
  process.env.LOCAL_DATA_DIR = scratch;

  const db = await import('../../src/sqlite/index.js');
  db.open(join(scratch, 'rotation-live.db'));

  const { chromium } = await import('playwright');
  const { createBrowserManager } = await import('../../src/browser/manager.js');
  const { createSessionBridge } = await import('../../src/browser/bridge.js');
  const { SessionManager } = await import('../../src/session/manager.js');
  const { createProxyController } = await import('../../src/proxy/index.js');
  const { EventDispatcher, normalizeDeclarations } = await import('../../src/events/dispatcher.js');
  const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');

  // THE SITE: a page that stays open long enough to be automated, and a record of WHICH EGRESS carried each
  // request — the stamp a forwarding proxy adds, echoed back for the suite to read.
  const carriedBy = [];
  const site = createServer((req, res) => {
    if (String(req.url ?? '').startsWith('/favicon.ico')) return res.writeHead(204).end();
    const egress = String(req.headers['x-egress'] ?? 'direct');
    carriedBy.push({ path: String(req.url ?? ''), egress });
    if (String(req.url ?? '') === '/who') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(egress);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html><head><title>rotation</title></head><body><h1>ready</h1></body></html>');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}`;

  const egressOne = forwardingProxy('one');
  const egressTwo = forwardingProxy('two');
  await new Promise((resolve) => egressOne.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => egressTwo.listen(0, '127.0.0.1', resolve));

  const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });
  const firstUrl = `http://127.0.0.1:${egressOne.address().port}`;
  const secondUrl = `http://127.0.0.1:${egressTwo.address().port}`;
  const first = (await proxy.add({ url: firstUrl, label: 'Egress one' })).proxy;
  const second = (await proxy.add({ url: secondUrl, label: 'Egress two' })).proxy;

  /** EVERY launch, with the options it was launched with — the proof of what the browser ran through. */
  const launches = [];
  const browser = createBrowserManager({
    root: join(scratch, 'chrome-profiles'),
    launcher: async (dir, options) => {
      launches.push({ dir, options });
      return chromium.launchPersistentContext(dir, options);
    },
    log: quiet
  });

  /**
   * THE PAYLOAD, as a real one is written: on the first document it rotates, reports the answer, and then
   * KEEPS RUNNING — the second report 400 ms later is the proof that nothing stopped the browser.
   */
  const active = {
    ok: true,
    id: 'blsify',
    version: '0.0.0-rotation-live',
    record: {
      manifest: {
        id: 'blsify',
        schema: {
          events: [
            { type: 'probe', delivery: 'local' },
            // THE DECLARATION IS THE PERMISSION: without this line the `actions` event is refused before
            // any handler is reached, which is exactly the manifest contract.
            { type: 'actions', delivery: 'local' }
          ]
        },
        pages: [{ id: 'IFY-PAGE', target: `${base}/app`, match: ['127.0.0.1'], script: ['MAIN'] }]
      },
      scripts: {
        MAIN:
          'const round = Number(localStorage.getItem("ify.rotation.round") || "0") + 1;' +
          'localStorage.setItem("ify.rotation.round", String(round));' +
          'if (round === 1) {' +
          // THE SUITE RELEASES THIS ASK once it has read the egress the launch installed. Waiting for a flag
          // (rather than sleeping) is what makes "what the browser started on" an assertion instead of a race.
          '  for (let wait = 0; wait < 2400 && localStorage.getItem("ify.suite.rotate") !== "go"; wait += 1) {' +
          '    await new Promise((resolve) => setTimeout(resolve, 50));' +
          '  }' +
          '  const answer = await IFY.events.emit("actions", { lan: "proxy", action: "rotation", data: { reason: "suite" } });' +
          '  const stored = JSON.stringify(answer);' +
          '  localStorage.setItem("ify.rotation.answer", stored);' +
          '  await IFY.event.send("probe", { round: round, phase: "answered", answer: stored, href: location.href });' +
          // THE DOCUMENT MUST SURVIVE: a stop→start would end this promise, and the report below with it.
          '  await new Promise((resolve) => setTimeout(resolve, 400));' +
          '  await IFY.event.send("probe", { round: round, phase: "still-here", href: location.href });' +
          '}'
      }
    }
  };
  const payloads = {
    active: () => active,
    gate: () => ({ ready: true }),
    status: () => ({ ready: true, payloadId: active.id, version: active.version }),
    id: active.id
  };
  const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ROT-LIVE' }), hasCredentials: () => true };

  /** Every event the payload sent, in order — where the payload's own words arrive. */
  const sent = [];
  /** The ONE dispatcher, wired after the manager (it needs it); the bridge reads it at CALL time. */
  let events = null;

  /** Assigned below; the bridge factory reads it at CALL time, which is what breaks the cycle. */
  let manager = null;
  const bridge = (input) =>
    createSessionBridge({
      ...input,
      dataScope: { forSession: () => ({ ok: false, error: 'profile_required', message: 'no profile in this suite' }) },
      mail: null,
      events,
      sessions: manager,
      payloads,
      ops: input.ops,
      log: quiet
    });

  manager = new SessionManager({
    payloads,
    auth,
    proxy,
    browser,
    bridge,
    localProfileExists: () => true,
    settings: () => ({ defaultMode: 'headless', runOnNavigation: false }),
    defaultTarget: () => `${base}/app`,
    manifestTargets: () => [{ pageId: 'IFY-PAGE', target: `${base}/app` }],
    browserSettings: () => ({ payloadTimeoutMs: 25000, navigationTimeoutMs: 25000 }),
    log: quiet
  });

  // THE ONE EVENT DISPATCHER, exactly as `app.js` composes it. The manifest's own declaration decides
  // delivery; the ActionsHandler routes `lan`/`action`; nothing is wired specially for `actions`.
  const declarations = () => {
    const normalized = normalizeDeclarations(active.record.manifest.schema.events);
    return normalized.ok === true ? normalized.declarations : [];
  };
  const dispatcher = new EventDispatcher({
    handlers: [
      new ActionsHandler({ sessions: manager }),
      // THE PAYLOAD'S OWN REPORT, delivered locally like any other declared type.
      {
        type: 'probe',
        async handle(event) {
          sent.push(event);
          return { ok: true, type: 'probe' };
        }
      }
    ],
    declared: (type) => declarations().find((entry) => entry.type === type)?.delivery ?? null,
    log: quiet
  });
  events = {
    dispatch(event, context) {
      return dispatcher.dispatch(event, context);
    }
  };

  let sessionId = null;
  try {
    // ------------------------------------------------------------------ [1] a session on the first egress
    section(1, 'the session starts on its own proxy, as a launch option');

    const created = manager.create({ localProfileId: 'PROF-ROT-LIVE', proxyId: first.id, mode: 'headless' });
    check(created.ok === true, 'the session is created', JSON.stringify(created).slice(0, 200));
    sessionId = manager.list()[0]?.id ?? null;
    check(Boolean(sessionId), 'and registered', String(sessionId));

    const started = await manager.start(sessionId);
    check(
      started.ok === true,
      'it starts',
      JSON.stringify({ error: started.error, message: started.message, run: started.session?.error ?? null })
    );
    equal(launches.length, 1, 'exactly one browser was launched');

    // THE LAUNCH IS POINTED AT THE SESSION'S RELAY, not at the proxy: one loopback address Chrome keeps for
    // the whole life of the process, which is what makes a rotation a swap instead of a relaunch.
    const relayServer = String(launches[0]?.options?.proxy?.server ?? '');
    check(
      /^http:\/\/127\.0\.0\.1:\d+$/.test(relayServer) && relayServer !== firstUrl,
      'and it was launched at its own loopback relay (never at the proxy itself)',
      relayServer
    );
    equal(launches[0]?.options?.proxy?.username, undefined, 'the browser is never handed a proxy credential');

    const egress = browser.egressOf(sessionId);
    equal(egress.relay?.upstreamId, first.id, 'the relay dials the session’s proxy, not a later choice');
    equal(egress.relay?.direct, false, 'and it is not the direct egress');

    // THE PAYLOAD IS RELEASED NOW: with its first ask held back, the egress asserted above is the one the
    // LAUNCH installed, and not a rotation that happened to run before the assertion.
    const page = browser.contextOf(sessionId)?.pages()[0] ?? null;
    check(Boolean(page), 'the launched page is reachable, so the ask can be released');
    await page?.evaluate(() => window.localStorage.setItem('ify.suite.rotate', 'go'));

    // THE PAGE LOAD ITSELF LEFT THROUGH THE FIRST EGRESS: the relay is really in the path, so what follows is a
    // measurement of the browser's traffic and not of the relay's own bookkeeping.
    const arrival = await waitFor(() => carriedBy.some((entry) => entry.path === '/app'));
    check(arrival, 'the target document was fetched from the site', JSON.stringify(carriedBy));
    equal(
      carriedBy.find((entry) => entry.path === '/app')?.egress,
      'one',
      'and it came through the FIRST egress — the proxy the launch installed'
    );

    // ------------------------------------------------------------------ [2] the rotation, from the payload
    section(2, 'the payload rotates and is answered — and NOTHING is stopped, restarted or relaunched');

    const rotated = await waitFor(
      () => sent.some((event) => String(event?.data?.phase) === 'still-here') && manager.rotationOf(sessionId) === null
    );
    check(
      rotated,
      'the rotation ran to completion with nothing left pending',
      JSON.stringify({ phases: sent.map((event) => event?.data?.phase), pending: manager.rotationOf(sessionId) })
    );

    equal(launches.length, 1, 'the browser was launched exactly once — no second process, no window closed');
    const session = manager.get(sessionId);
    equal(session?.state, 'OPEN', 'the session is still open');
    equal(session?.proxyId, second.id, 'and it is on the new proxy');

    // THE SAME RELAY PORT, A DIFFERENT UPSTREAM: that IS the rotation.
    const moved = browser.egressOf(sessionId);
    equal(moved.relay?.port, egress.relay?.port, 'the browser still talks to the same relay port');
    equal(moved.relay?.upstreamId, second.id, 'and the relay now dials the NEW proxy');
    equal(session?.browserInfo?.proxy, second.id, 'the browser snapshot reports the egress in use');

    /**
     * THE NEXT REQUEST FROM THE SAME DOCUMENT LEAVES THROUGH THE NEW PROXY — asked of the BROWSER's stack and
     * answered by the site, which stamps the egress that carried it. This is the assertion the rotation exists
     * for: a swap that only changed what the relay reports about itself would pass every check above and still
     * send the site the address it had just refused. (The long-lived tunnel case — Chrome reusing a CONNECT made
     * on the old egress, which is what the relay's drain closes — is pinned by
     * `test/unit/browser-relay.test.js`, where a real client socket holds a tunnel across a swap.)
     */
    const who = await page?.evaluate(() => fetch('/who').then((answer) => answer.text())).catch(() => null);
    equal(String(who ?? '').trim(), 'two', 'the next request from the SAME document left through the NEW egress');
    equal(launches.length, 1, 'and it was made by the browser that was already running');

    // ------------------------------------------------------------------ [3] the payload's own words
    section(3, 'the payload was answered IN THE SAME DOCUMENT, and kept running after it');

    const answeredReport = sent.find((event) => String(event?.data?.phase) === 'answered')?.data ?? {};
    let answer = null;
    try {
      answer = JSON.parse(answeredReport.answer ?? 'null');
    } catch {
      answer = null;
    }
    check(answer !== null, 'the payload received an answer', String(answeredReport.answer).slice(0, 240));
    equal(answer?.restart, 'live', 'it said the rotation took effect immediately');
    equal(answer?.resume, 'none', 'and that there is nothing to resume — its document is the one running');
    equal(answer?.previous, first.id, 'it named the proxy it came from');
    equal(answer?.proxyId, second.id, 'and the one it moved to');
    equal(answer?.requestedBy, 'payload', 'and that a payload asked for it');
    equal(answeredReport.href, `${base}/app`, 'the report came from the manifest target');

    // THE PROOF THAT NOTHING WAS CLOSED: a stop→start would have destroyed the document, so the promise this
    // second report waits on would never have settled and the event would not exist.
    check(
      sent.some((event) => String(event?.data?.phase) === 'still-here'),
      'the document was STILL ALIVE 400 ms after the rotation',
      JSON.stringify(sent.map((event) => event?.data?.phase))
    );
    equal(
      sent.filter((event) => Number(event?.data?.round) === 1).length,
      2,
      'both reports came from the SAME document (the payload never ran twice)'
    );
    check(!sent.some((event) => Number(event?.data?.round) === 2), 'and no second document ever existed');

    // ------------------------------------------------------------------ [4] a spent pool
    section(4, 'with every proxy spent the ask is REFUSED and the session KEEPS RUNNING');

    const spent = await manager.rotateProxy(sessionId, { reason: 'suite-exhausted' });
    equal(spent.ok, false, 'the ask is refused');
    equal(spent.error, 'proxy_exhausted', 'by name — the pool is spent, not merely unchanged');
    equal(spent.restart, 'none', 'and it does NOT stop the session');
    equal(spent.used, 2, 'both proxies count as spent by this session');

    equal(manager.rotationOf(sessionId), null, 'and nothing is left pending — the lock is released');
    equal(manager.get(sessionId)?.state, 'OPEN', 'the session is still OPEN');
    equal(launches.length, 1, 'and no second browser was launched: a rotation never restarts');
    equal(browser.isRunning(sessionId), true, 'the same browser is still up — the rotation never closed it');

    // A second ask is answered the same way, not refused as in-flight.
    const again = await manager.rotateProxy(sessionId, { reason: 'suite-exhausted-2' });
    equal(again.error, 'proxy_exhausted', 'a second ask is answered the same way');
    equal(browser.isRunning(sessionId), true, 'and the browser is still the one it was');
  } finally {
    try {
      if (sessionId) await manager.remove(sessionId, { reason: 'suite' });
    } catch {
      // A suite that is already tearing down needs no second stop.
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
    await new Promise((resolve) => site.close(resolve));
    await new Promise((resolve) => egressOne.close(resolve));
    await new Promise((resolve) => egressTwo.close(resolve));
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Windows keeps a handle for a moment; the verdict is already decided.
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
