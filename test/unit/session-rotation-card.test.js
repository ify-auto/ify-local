/**
 * Unit test: THE SESSION CARD'S PROXY, and what a rotation may claim about it.
 *
 * WHAT THIS PINS, and why it is its own suite:
 *
 *   - `session.status().proxy` describes the egress IN FORCE — the one the relay is really dialling — and
 *     `selectedProxy` describes one that is waiting (recorded but not applied). A card can therefore never
 *     show a new proxy as active before the relay took it;
 *   - a rotation that the relay REFUSES rolls the selection back: the session keeps the proxy it is out
 *     through, the reservation it needs is still its own, and the refusal names the proxy that failed;
 *   - a rotation that SUCCEEDS updates the snapshot immediately and announces `proxy.changed`, so the card
 *     repaints with the new egress and no restart is implied.
 *
 * NO CHROME: the browser manager's launcher THROWS, so every passing check is also proof that nothing was
 * started. The relay's own answer is the seam (`session.applyProxy`), which is exactly the boundary the
 * manager depends on.
 *
 * Run with: node test/unit/session-rotation-card.test.js
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const scratch = mkdtempSync(join(tmpdir(), 'ify-rotation-card-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'rotation-card.db'));

const { SessionManager } = await import('../../src/session/manager.js');
const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');
const { createProxyController } = await import('../../src/proxy/index.js');

const browser = createBrowserManager({
  root: join(scratch, 'chrome-profiles'),
  launcher: async () => {
    throw new Error('this suite never launches a browser');
  },
  log: quiet
});

const proxy = createProxyController({ log: quiet });
const alpha = (await proxy.add({ url: 'http://127.0.0.1:9501', label: 'Alpha' })).proxy;
const beta = (await proxy.add({ url: 'http://127.0.0.1:9502', label: 'Beta' })).proxy;

const active = {
  ok: true,
  id: 'blsify',
  version: '0.0.0-card',
  record: {
    manifest: {
      id: 'blsify',
      pages: [{ id: 'IFY-PAGE', target: 'https://example.test/app', match: ['example.test'], script: ['MAIN'] }]
    },
    scripts: { MAIN: 'window.__ran = true;' }
  }
};
const payloads = {
  active: () => active,
  gate: () => ({ ready: true }),
  status: () => ({ ready: true, payloadId: active.id, version: active.version }),
  id: active.id
};

const frames = [];
const manager = new SessionManager({
  payloads,
  auth: { status: () => ({ state: 'signed_in', profileId: 'PROF-CARD' }), hasCredentials: () => true },
  proxy,
  browser,
  bridge: (input) =>
    createSessionBridge({
      ...input,
      dataScope: { forSession: () => ({ ok: false, error: 'profile_required', message: 'no profile in this suite' }) },
      mail: null,
      events: { dispatch: async () => ({ ok: true, delivery: 'local' }) },
      sessions: manager,
      payloads,
      ops: input.ops,
      log: quiet
    }),
  localProfileExists: () => true,
  settings: () => ({ defaultMode: 'headless', runOnNavigation: true }),
  defaultTarget: () => 'https://example.test/app',
  manifestTargets: () => [{ pageId: 'IFY-PAGE', target: 'https://example.test/app' }],
  browserSettings: () => ({ payloadTimeoutMs: 15000, navigationTimeoutMs: 15000 }),
  schedule: () => null,
  log: quiet
});
manager.subscribe((event) => frames.push(event));

/** One session on its own profile, holding ONE explicit proxy — a manual choice, never a random draw. */
let profile = 0;
const make = (proxyId) => {
  profile += 1;
  const created = manager.create({ localProfileId: `PROF-CARD-${profile}`, proxyId, mode: 'headless' });
  if (created.ok !== true) throw new Error(`the session could not be created: ${JSON.stringify(created)}`);
  return manager.get(created.session.id);
};
const proxyFrames = (sessionId) => frames.filter((one) => one.type === 'proxy.changed' && one.sessionId === sessionId);

section(1, 'the card shows the egress IN FORCE, and names the one that is waiting');

{
  const session = make(alpha.id);
  /** The REAL apply: a session with no browser records the choice, and its next start dials it. */
  const applied = await session.applyProxy({ force: true });
  check(applied.ok === true, 'the first egress is applied', JSON.stringify(applied));

  const started = session.status();
  check(started.proxy?.id === alpha.id, 'the card shows the proxy that is in force', JSON.stringify(started.proxy));
  check(started.selectedProxy === null, 'and nothing else is waiting');

  const moved = session.selectProxy(beta.id);
  check(moved.ok === true, 'a new proxy can be selected');
  const pending = session.status();
  check(
    pending.proxy?.id === alpha.id,
    'the card STILL shows the egress in force — not the selection',
    JSON.stringify(pending.proxy)
  );
  check(
    pending.selectedProxy?.id === beta.id,
    'and names the one waiting to be applied',
    JSON.stringify(pending.selectedProxy)
  );
  check(pending.proxyId === beta.id, 'while the selection is the new proxy', String(pending.proxyId));
  check(pending.appliedProxyId === alpha.id, 'and the applied id is still the old one');

  await manager.remove(session.id, { reason: 'suite' });
}

section(2, 'a rotation the relay REFUSES is rolled back, and the card keeps the truth');

{
  const session = make(alpha.id);
  await session.applyProxy({ force: true });
  frames.length = 0;

  /** The relay refuses the NEW upstream; the browser is still out through the old one. */
  session.applyProxy = async () => ({
    ok: false,
    error: 'proxy_unavailable',
    message: 'the relay refused the new upstream'
  });

  const answer = await manager.rotateProxy(session.id, { reason: 'suite' });
  check(answer.ok === false, 'the rotation is refused', JSON.stringify(answer).slice(0, 180));
  check(answer.error === 'proxy_unavailable', 'with the relay`s own code');
  check(
    typeof answer.failedProxyId === 'string' && answer.failedProxyId !== alpha.id,
    'naming the proxy that failed',
    String(answer.failedProxyId)
  );
  check(answer.previous === alpha.id, 'and the egress it came from');
  check(answer.applied === alpha.id, 'and the egress that is really in force');
  check(answer.restored === true, 'saying the selection was put back');
  check(answer.restart === 'none', 'with no restart implied');

  const after = session.status();
  check(after.proxy?.id === alpha.id, 'the card still shows the proxy in force', JSON.stringify(after.proxy));
  check(after.proxyId === alpha.id, 'the selection is back on it too', String(after.proxyId));
  check(after.selectedProxy === null, 'so nothing is left claimed as pending');
  check(after.appliedProxyId === alpha.id, 'and the applied id never moved');

  const owner = proxy.ownerOf(answer.failedProxyId);
  check(owner === null, 'the refused proxy is not held by this session', JSON.stringify(owner));
  const held = proxy.ownerOf(alpha.id);
  check(held && held.ownerKey === session.localProfileId, 'while the one in force is still reserved for it', JSON.stringify(held));

  const told = proxyFrames(session.id);
  check(told.length === 1, 'the panel was told once', String(told.length));
  const frame = told.at(-1);
  check(frame.proxyId === alpha.id, 'the frame carries the egress in force', String(frame.proxyId));
  check(frame.applied === false && frame.live === false, 'and says the move did not happen');
  check(frame.failed === answer.failedProxyId, 'and which proxy failed', String(frame.failed));

  await manager.remove(session.id, { reason: 'suite' });
}

section(3, 'a rotation that SUCCEEDS shows the new egress at once — no pending, no restart');

{
  const session = make(alpha.id);
  await session.applyProxy({ force: true });
  frames.length = 0;

  /**
   * THE REAL PATH, with no browser: the relay-side application of a session that is not running records the
   * choice for its next start, and the session's snapshot says so. (The LIVE move — a running browser whose
   * relay takes the new upstream without a restart — needs a real Chrome and is pinned by
   * `test/integration/proxy-rotation.test.js`; this suite must not pretend to have one.)
   */
  const answer = await manager.rotateProxy(session.id, { reason: 'suite' });
  check(answer.ok === true, 'the rotation succeeds', JSON.stringify(answer).slice(0, 180));
  check(answer.restart === 'not_running', 'a session with no browser applies it at its next start');
  check(answer.appliesTo === 'next_start', 'and says exactly that');

  const after = session.status();
  check(after.proxy?.id === answer.proxyId, 'the card shows the NEW proxy immediately', JSON.stringify(after.proxy));
  check(after.selectedProxy === null, 'with nothing left pending');
  check(after.appliedProxyId === answer.proxyId, 'because the launch option is recorded', String(after.appliedProxyId));
  check(after.proxyId === answer.proxyId, 'and the selection agrees with it');

  const told = proxyFrames(session.id);
  check(told.length === 1, 'the panel is told once', String(told.length));
  check(told.at(-1).proxyId === answer.proxyId, 'with the new proxy');
  check(told.at(-1).previous === alpha.id, 'and what it replaced');

  await manager.remove(session.id, { reason: 'suite' });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
