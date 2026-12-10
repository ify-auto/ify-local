/**
 * Unit tests: a session that the SITE refused must not try again.
 *
 * THE LIVE FAILURE THESE TESTS PIN. The portal answers "unusual activity detected" after some requests, and
 * the client used to keep going: it reported the run as if it had worked, and the operator's next click
 * reloaded the app immediately. Every one of those clicks is another request to a site that is already
 * counting them — which is how a soft block becomes permanent.
 *
 * WHAT IS CHECKED
 *   - a site refusal records a cooldown, and the session says so instead of reporting success;
 *   - the next start is REFUSED with `site_cooldown` and never reaches the browser (no request is made);
 *   - the cooldown is PERSISTED, so a process restart does not turn the wait into a fresh attempt;
 *   - it expires on its own, and a successful start clears it;
 *   - a failure that is NOT the site speaking (a missing Chrome, a refused proxy) sets no cooldown at all.
 *
 * NO REAL CHROME, NO REAL SITE: the runtime and the run coordinator are fakes, and the clock is injected.
 * What is under test is this client's pacing, not Playwright.
 *
 * Run with: node test/unit/session-cooldown.test.js
 */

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

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { AutomationSession, SESSION_ERRORS } = await import('../../src/session/session.js');
const store = await import('../../src/session/store.js');
const { createSessionObserver } = await import('../../src/session/observer.js');
const { createProxyController } = await import('../../src/proxy/index.js');
const { SITE_CODES, SITE_COOLDOWN_MS } = await import('../../src/browser/signals.js');

const START = Date.parse('2026-12-02T12:00:00.000Z');
const clock = { now: START };
const now = () => new Date(clock.now);

/** A runtime that does nothing but answer. */
const fakeRuntime = () => ({
  async applyProxy() {
    return { ok: true, applied: 'PRX-SITE-01', scope: 'chrome-profile' };
  },
  async clearProxy() {
    return { ok: true };
  },
  async close() {
    return { ok: true };
  },
  async navigate(url) {
    return { ok: true, url };
  }
});

/** A run coordinator whose answer the test decides — this is where a site refusal arrives from. */
function fakeControls(answer = { ok: true, url: 'https://example.com/' }) {
  return {
    starts: 0,
    async start({ url }) {
      this.starts += 1;
      return { ...answer, url: answer.url ?? url };
    },
    stop() {
      return { ok: true, stopped: 0 };
    },
    status() {
      return { counts: {}, sessions: [], skips: [] };
    },
    hasActive: () => false,
    isStarting: () => false
  };
}

const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });
await proxy.add({ url: 'http://127.0.0.1:9101', label: 'egress' });
const observer = createSessionObserver({ onError: () => {} });

const make = ({ id, controls, ...rest } = {}) =>
  new AutomationSession({
    id,
    tabId: 3,
    mode: 'headless',
    browser: fakeRuntime(),
    controls: controls ?? fakeControls(),
    proxy,
    observer,
    defaultTarget: () => 'https://example.com/',
    now,
    log: quiet,
    ...rest
  });

try {
  // ------------------------------------------------------------------ [1] a site refusal is recorded
  section(1, 'a refusal by the site records a cooldown, and does not look like success');

  const blocked = make({
    id: 'SESSION-COOL0001',
    controls: fakeControls({ ok: false, error: SITE_CODES.blocked, message: 'the portal says it detected unusual activity' })
  });
  const refused = await blocked.start();
  check(refused.ok === false, 'the start is refused, not reported as completed');
  equal(refused.error, SITE_CODES.blocked, 'with the site’s own code');
  equal(blocked.state, 'IDLE', 'the session stays IDLE rather than pretending to be OPEN');
  equal(
    blocked.blockedUntil,
    new Date(START + SITE_COOLDOWN_MS[SITE_CODES.blocked]).toISOString(),
    'and the cooldown it recorded is the one that code carries'
  );
  equal(store.get(blocked.id)?.blockedUntil, blocked.blockedUntil, 'the cooldown is PERSISTED with the session');
  check(blocked.status().blockedUntil === blocked.blockedUntil, 'the snapshot shows it, so a surface can say when');

  // ------------------------------------------------------------------ [2] the next click never reaches Chrome
  section(2, 'a second start is refused WITHOUT touching the browser');

  const controls = fakeControls({ ok: false, error: SITE_CODES.blocked, message: 'blocked' });
  const held = make({ id: 'SESSION-COOL0002', controls });
  await held.start();
  const before = controls.starts;
  const second = await held.start();
  equal(second.ok, false, 'the second start is refused');
  equal(second.error, SESSION_ERRORS.site_cooldown, 'with site_cooldown, so a caller can tell why');
  equal(controls.starts, before, 'and the run coordinator was NOT asked to start again');
  check(second.retryAfterMs > 0 && second.retryAfterMs <= SITE_COOLDOWN_MS[SITE_CODES.blocked], 'the wait is reported in ms', String(second.retryAfterMs));
  check(/until/.test(second.message), 'and the message names when it ends', second.message);

  // ------------------------------------------------------------------ [3] it survives a restart
  section(3, 'the cooldown is durable: a restart does not become a fresh attempt');

  const restarted = make({ id: held.id, controls: fakeControls(), blockedUntil: store.get(held.id)?.blockedUntil });
  const afterRestart = await restarted.start();
  equal(afterRestart.error, SESSION_ERRORS.site_cooldown, 'a session rebuilt from its row still refuses');
  equal(restarted.status().state, 'IDLE', 'and stays IDLE');

  // ------------------------------------------------------------------ [4] it expires on its own
  section(4, 'the cooldown expires, and a good run clears it');

  clock.now = START + SITE_COOLDOWN_MS[SITE_CODES.blocked] + 1000;
  const controls4 = fakeControls();
  const recovered = make({ id: held.id, controls: controls4, blockedUntil: store.get(held.id)?.blockedUntil });
  const released = await recovered.start();
  equal(released.ok, true, 'once the wait is over the session starts');
  equal(recovered.blockedUntil, null, 'and the cooldown is gone');
  equal(store.get(held.id)?.blockedUntil ?? null, null, 'the stored row no longer claims a wait');
  equal(controls4.starts, 1, 'the browser was asked exactly once');

  // ------------------------------------------------------------------ [5] not every failure is a refusal
  section(5, 'a failure that is not the site speaking carries NO cooldown');

  for (const [code, label] of [
    ['browser_unavailable', 'a browser that could not start'],
    ['proxy_unavailable', 'a proxy that could not be applied'],
    [SITE_CODES.unavailable, 'an outage (the site did not refuse the browser)']
  ]) {
    const other = make({ id: `SESSION-NOCOOL-${code.slice(-4)}`, controls: fakeControls({ ok: false, error: code, message: 'failed' }) });
    await other.start();
    equal(other.blockedUntil, null, `${label} sets no cooldown`, String(other.blockedUntil));
    const again = await make({ id: other.id, controls: fakeControls(), blockedUntil: store.get(other.id)?.blockedUntil }).start();
    check(again.ok === true, `${label} does not keep the session from starting again`);
  }

  // ------------------------------------------------------------------ [6] each refusal has its own window
  section(6, 'each refusal carries its own window');

  for (const code of [SITE_CODES.rate, SITE_CODES.region]) {
    clock.now = START;
    const one = make({ id: `SESSION-WINDOW-${code.slice(-6)}`, controls: fakeControls({ ok: false, error: code, message: 'refused' }) });
    await one.start();
    equal(
      one.blockedUntil,
      new Date(START + SITE_COOLDOWN_MS[code]).toISOString(),
      `${code} holds the session for its own window`
    );
  }
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
