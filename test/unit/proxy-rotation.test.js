/**
 * Unit tests: `actions / proxy / rotation` — the session rotates to the NEXT available proxy, then stops
 * and starts itself so the new egress is real.
 *
 * THE ENTRY POINT CHANGED, THE LIFECYCLE DID NOT. A rotation used to have a dedicated request
 * (`proxy.rotate`); it is now ONE `actions` event, dispatched exactly like `progress` or `slots`:
 *
 *     { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: { reason } } }
 *
 * The manifest declares `actions`, the dispatcher applies that declaration, the ActionsHandler routes the
 * `lan`, and this suite pins both halves: the CONTRACT (a type that is not declared, a class that does
 * not exist, an action that does not exist, a session the event tries to name) and the ROTATION itself
 * (who chooses, what a refusal is, one at a time, what the answer says).
 *
 * WHY THE ROTATION IS ITS OWN SUITE. A proxy is a LAUNCH option: Playwright applies it when the browser
 * starts, and a live Chrome cannot be handed another one. So "rotate" is not a setting change, it is a new
 * browser on a new egress — and everything that can go wrong there is a decision, not a Playwright
 * behaviour:
 *
 *   - WHO chooses: the proxy component (`nextFor`), never the caller and never the session;
 *   - WHAT a refusal is: a client with one proxy is refused rather than "rotated" onto the proxy it is
 *     already using, and a client with none says so in its own words;
 *   - A PROFILE IS NOT A SESSION: two sessions of one profile share a pool, so a rotation SKIPS the egress a
 *     peer is out through — falling back to it only when nothing else is left, which is logged;
 *   - ONE AT A TIME: a second rotation while one is in flight is refused by name;
 *   - a session that is NOT running is rotated but never STARTED — a rotation changes an egress, it does
 *     not schedule a run (`appliesTo: 'next_start'`).
 *
 * NO CHROME, AND NO LAUNCH: the browser manager takes a `launcher` seam, and this suite's launcher THROWS —
 * so every passing test is also proof that nothing was started. The stop→start of a RUNNING session is the
 * one thing that needs a browser, and `test/integration/proxy-rotation.test.js` pins it with real Chrome.
 *
 * Run with: node test/unit/proxy-rotation.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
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

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const scratch = mkdtempSync(join(tmpdir(), 'ify-proxy-rotation-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'rotation.db'));

const { SessionManager, ROTATION_GRACE_MS } = await import('../../src/session/manager.js');
const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');
const { createProxyController, credentialLine } = await import('../../src/proxy/index.js');
const { EventDispatcher } = await import('../../src/events/dispatcher.js');
const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');

/** Every launch this suite would perform — and a launch THROWS, so "none" is proven, not assumed. */
const launches = [];
const browser = createBrowserManager({
  root: join(scratch, 'chrome-profiles'),
  launcher: async (dir, options) => {
    launches.push({ dir, options });
    throw new Error('this suite never launches a browser');
  },
  log: quiet
});

const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });
const first = (await proxy.add({ url: 'http://127.0.0.1:9401', label: 'Egress one' })).proxy;
const second = (await proxy.add({ url: 'http://127.0.0.1:9402', label: 'Egress two' })).proxy;
const third = (await proxy.add({ url: 'http://127.0.0.1:9403', label: 'Egress three' })).proxy;

/** The active payload, exactly as a session reads it: one page with a target. */
const active = {
  ok: true,
  id: 'blsify',
  version: '0.0.0-rotation',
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

/** How a rotation restart is scheduled here: recorded, never run — the ordering IS the assertion. */
const scheduled = [];

const manager = new SessionManager({
  payloads,
  auth: { status: () => ({ state: 'signed_in', profileId: 'PROF-ROTATION' }), hasCredentials: () => true },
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
  schedule: (run, ms) => {
    scheduled.push({ run, ms });
    return null;
  },
  rotationGraceMs: ROTATION_GRACE_MS,
  log: quiet
});

/** One session of its own profile, so each block's proxy reservations are its own. */
const make = (profileId, proxyId = null) => {
  const created = manager.create({ localProfileId: profileId, proxyId, mode: 'headless' });
  if (created.ok !== true) throw new Error(`the session could not be created: ${JSON.stringify(created)}`);
  return manager.get(created.session.id);
};

/**
 * THE ONE DISPATCHER, as the application composes it: the ActionsHandler is registered for the `actions`
 * type, and the DECLARATION decides delivery — exactly what a manifest's `schema.events` does.
 */
const declares = (type) => (type === 'actions' ? 'local' : null);

const dispatcher = new EventDispatcher({
  handlers: [new ActionsHandler({ sessions: manager })],
  declared: declares,
  log: quiet
});

/** `IFY.events.emit('actions', { lan: 'proxy', action: 'rotation', data })`, from one session's document. */
const rotate = (sessionId, data = {}, context = {}) =>
  dispatcher.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'rotation', data } },
    { sessionId, requestedBy: 'payload', ...context }
  );

try {
  // ------------------------------------------------------------------ [1] who chooses
  section(1, 'the proxy COMPONENT chooses, and it chooses a proxy this session has NOT used');

  const one = make('PROF-ROTATION-1');
  const began = await rotate(one.id, { reason: 'suite' });
  check(began.ok === true, 'a direct session can rotate onto the first available proxy', JSON.stringify(began).slice(0, 200));
  equal(began.previous, null, 'and it says what it came from (no proxy)');
  check(began.proxyId === first.id, 'the proxy component’s own first choice', `${began.proxyId} vs ${first.id}`);
  equal(one.proxyId, first.id, 'the session now runs through it');
  equal(began.restart, 'not_running', 'a session that is not open is not restarted');
  equal(began.appliesTo, 'next_start', 'its next start applies the new egress');
  equal(scheduled.length, 0, 'and nothing was scheduled to restart');
  equal(launches.length, 0, 'no browser was launched');
  equal(manager.rotationOf(one.id), null, 'the rotation is over, so nothing is left pending');

  const ahead = await rotate(one.id);
  check(ahead.proxyId === second.id, 'a second rotation moves FORWARD, not back', `${ahead.proxyId} vs ${second.id}`);
  equal(ahead.previous, first.id, 'and reports the proxy it replaced');
  check(
    one.consumedProxyIds.includes(first.id) && one.consumedProxyIds.includes(second.id),
    'and BOTH count as spent by this session',
    JSON.stringify(one.consumedProxyIds)
  );

  // THE POOL IS WALKED ONCE. The third proxy is the last one this session has not used, and after it there is
  // nothing left: the ask is REFUSED, and the session KEEPS RUNNING on the egress it has — a rotation never
  // stops the session.
  const last = await rotate(one.id);
  check(last.ok === true && last.proxyId === third.id, 'the walk reaches the last unused proxy', JSON.stringify(last).slice(0, 200));

  const spent = await rotate(one.id);
  equal(spent.ok, false, 'a spent pool cannot rotate again');
  equal(spent.error, 'proxy_exhausted', 'and says the pool is spent rather than that nothing changed');
  equal(spent.restart, 'none', 'and says the session is NOT being stopped');
  equal(spent.stopping, false, 'with no stop implied');
  equal(spent.used, 3, 'the answer reports how much of the pool was spent');
  equal(one.proxyId, third.id, 'the session keeps the egress it had');
  check(/stays on its current proxy/.test(spent.message ?? ''), 'the message says the session keeps running', spent.message);

  // ------------------------------------------------------------------ [2] a spent pool never stops the session
  section(2, 'a spent pool is REFUSED — a rotation never stops the session');

  equal(scheduled.length, 0, 'NOTHING was scheduled: no stop, no restart');
  equal(manager.rotationOf(one.id), null, 'and the rotation lock is released at once');
  const again = await rotate(one.id);
  equal(again.error, 'proxy_exhausted', 'a second ask is answered the same way, not refused as in-flight');
  equal(one.proxyId, third.id, 'and the session still holds its egress');
  equal(launches.length, 0, 'no browser was launched');

  const solo = make('PROF-ROTATION-2', first.id);
  // Everything this profile could otherwise move to is taken out of the eligible set: a one-proxy client.
  await proxy.update(second.id, { enabled: false });
  await proxy.update(third.id, { enabled: false });
  const nowhere = await rotate(solo.id);
  equal(nowhere.ok, false, 'a client with one proxy cannot rotate');
  equal(nowhere.error, 'proxy_exhausted', 'and says the pool is spent');
  equal(nowhere.restart, 'none', 'and it does NOT stop the session');
  equal(solo.proxyId, first.id, 'the session keeps the egress it had');
  check(/stays on its current proxy/.test(nowhere.message ?? ''), 'the message explains why it is refused', nowhere.message);
  equal(scheduled.length, 0, 'still nothing scheduled');

  await proxy.update(first.id, { enabled: false });
  const nothing = await rotate(solo.id);
  equal(nothing.error, 'proxy_unavailable', 'with every proxy disabled the refusal is `proxy_unavailable`');
  equal(nothing.stopping, false, 'and a session that is not running has nothing to stop');
  equal(scheduled.length, 0, 'and nothing is scheduled');
  await proxy.update(first.id, { enabled: true });
  await proxy.update(second.id, { enabled: true });
  await proxy.update(third.id, { enabled: true });

  // ------------------------------------------------------------------ [3] one at a time
  section(3, 'ONE rotation per session at a time');

  const racing = make('PROF-ROTATION-3');
  const [a, b] = await Promise.all([rotate(racing.id), rotate(racing.id)]);
  const winners = [a, b].filter((answer) => answer.ok === true);
  const losers = [a, b].filter((answer) => answer.ok !== true);
  equal(winners.length, 1, 'exactly one of two simultaneous rotations is served');
  equal(losers.length, 1, 'and the other is refused');
  equal(losers[0]?.error, 'rotation_in_progress', 'by name, so it is not confused with `proxy_exhausted`');
  equal(manager.rotationOf(racing.id), null, 'and the lock is released once the served one is done');

  // ------------------------------------------------------------------ [4] the answer
  section(4, 'the answer says who asked, and the change is ANNOUNCED');

  // OWN PROXIES: one proxy belongs to one profile, and the earlier sessions are still holding theirs.
  const fourth = (await proxy.add({ url: 'http://127.0.0.1:9404', label: 'Egress four' })).proxy;
  const fifth = (await proxy.add({ url: 'http://127.0.0.1:9405', label: 'Egress five' })).proxy;
  const asked = make('PROF-ROTATION-4', fourth.id);
  const announced = [];
  const stop = manager.subscribe((event) => announced.push(event));
  const answered = await rotate(asked.id, { reason: 'portal_blocked' });
  stop();

  equal(answered.ok, true, 'the rotation is served');
  equal(answered.requestedBy, 'payload', 'the caller is named');
  equal(answered.sessionId, asked.id, 'the answer is about the session that asked');
  equal(answered.previous, fourth.id, 'it names the proxy it came from');
  equal(answered.proxyId, fifth.id, 'and the one it moved to');
  equal(answered.applied, 'session-profile', 'and the scope it was recorded at is stated');
  check(announced.length > 0, 'the rotation is ANNOUNCED, so a card is told rather than re-reading');
  check(
    announced.some((event) => event.type === 'proxy.changed' && event.session?.proxyId === asked.proxyId),
    'with the session snapshot that already carries the new proxy',
    JSON.stringify(announced.at(-1)?.session?.proxyId)
  );

  const unknown = await rotate('SESSION-NOT-HERE');
  equal(unknown.error, 'unknown_session', 'an unknown session is refused before anything is chosen');

  // ------------------------------------------------------------------ [5] the actions contract
  section(5, 'the event type is the manifest’s, and a class or an action it does not know is refused by name');

  const undeclared = new EventDispatcher({
    handlers: [new ActionsHandler({ sessions: manager })],
    declared: () => null,
    log: quiet
  });
  const refusedType = await undeclared.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: {} } },
    { sessionId: one.id }
  );
  equal(refusedType.error, 'invalid_delivery', 'an `actions` event that the manifest does NOT declare is refused');
  check(/declaration|delivery/.test(refusedType.message ?? ''), 'and the refusal says what is missing', refusedType.message);

  const noClass = await dispatcher.dispatch({ type: 'actions', data: { action: 'rotation', data: {} } }, { sessionId: one.id });
  equal(noClass.error, 'action_class_required', 'an event without a `lan` is refused');
  const badClass = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'browser', action: 'rotation', data: {} } },
    { sessionId: one.id }
  );
  equal(badClass.error, 'unknown_action_class', 'an unknown `lan` is refused by name');
  check(/proxy, ui/.test(badClass.message ?? ''), 'and the refusal lists the classes that DO exist', badClass.message);

  const badAction = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'reload', data: {} } },
    { sessionId: one.id }
  );
  equal(badAction.error, 'unknown_action', 'an unknown `action` under a known class is refused');
  check(/proxy\.rotation/.test(badAction.message ?? ''), 'and the refusal lists the actions under it', badAction.message);

  const noSession = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: {} } },
    {}
  );
  equal(noSession.error, 'unauthorized', 'an event with no trusted session is refused before a proxy is chosen');

  // THE SESSION IS THE CONTEXT'S. A payload that writes a session id into its own data is ignored: the
  // trusted context decides which session rotates, so one document cannot rotate another's egress.
  const decoy = make('PROF-ROTATION-5');
  const before = decoy.proxyId;
  const attempt = await rotate(decoy.id, { sessionId: one.id, reason: 'decoy' });
  check(attempt.ok === true && decoy.proxyId !== before, 'the TRUSTED session rotates', JSON.stringify(attempt).slice(0, 160));
  check(attempt.sessionId === decoy.id, 'and the id inside the payload’s data changed nothing', String(attempt.sessionId));

  // ------------------------------------------------------------------ [6] the copyable row
  section(6, 'the egress ROW is one narrow read: host:port:user:pass, and no snapshot carries it');

  const secret = (await proxy.add({ url: 'http://user-1:p%40ss@127.0.0.1:9406', label: 'Egress six' })).proxy;
  const holder = make('PROF-ROTATION-6', secret.id);

  const row = manager.proxyRow(holder.id);
  equal(row.ok, true, 'the row is served for a session that has a proxy');
  equal(row.proxyId, secret.id, 'it names the proxy the session runs through');
  equal(row.line, '127.0.0.1:9406:user-1:p@ss', 'and it is host:port:user:pass, credentials decoded');
  equal(row.applied, false, 'a session that is not open has recorded the egress but not applied it');

  const snapshot = holder.status();
  check(!JSON.stringify(snapshot).includes('p@ss'), 'the session SNAPSHOT carries no password', JSON.stringify(snapshot.proxy));
  check(!JSON.stringify(snapshot.proxy ?? {}).includes('9406:p@ss'), 'and no row either — only a label, a scheme, a host and a port');
  check(
    Array.isArray(snapshot.proxiesUsed) && snapshot.proxiesUsed.includes(secret.id),
    'the snapshot does say how much of the pool the session has spent',
    JSON.stringify(snapshot.proxiesUsed)
  );

  const direct = make('PROF-ROTATION-7');
  equal(manager.proxyRow(direct.id).line, null, 'a session that runs direct has no row to copy');
  equal(manager.proxyRow('SESSION-NOT-HERE').error, 'unknown_session', 'and an unknown session is refused by name');
  equal(credentialLine({ host: '10.0.0.1', port: 8080 }), '10.0.0.1:8080', 'a credential-free proxy stays host:port');

  // ------------------------------------------------------------------ [7] the facade's surface
  section(7, 'a payload writes `IFY.events.emit`, and `IFY.proxy.rotation` no longer exists');

  const { bootstrap } = await import('../../src/browser/facade.js');
  globalThis.window = {};
  globalThis.location = { href: 'https://example.test/app' };
  const installed = bootstrap({ events: [], variables: [], token: 'token-suite', sessionId: 'SESSION-FACADE' });
  check(installed?.ok === true, 'the facade installs in a document', JSON.stringify(installed));

  const facade = globalThis.window.IFY;
  check(typeof facade?.events?.emit === 'function', 'IFY.events.emit is a function');
  check(typeof facade?.events?.on === 'function', 'IFY.events.on is a function (the trigger arrives through it)');
  check(facade?.events?.emit === facade?.event?.send, 'emit IS event.send: one path, not two');
  check(facade?.proxy?.rotation === undefined, 'IFY.proxy.rotation is GONE');
  check(facade?.proxy?.rotate === undefined, 'and so is its older spelling');
  check(
    typeof facade?.proxy?.set === 'function' && typeof facade?.proxy?.clear === 'function',
    'set/clear still exist, so an older payload gets a refusal it can read'
  );

  const listener = facade.events.on('actions', () => ({ ok: true }));
  check(listener?.type === 'actions' && typeof listener.off === 'function', 'events.on returns a handle with off()');
  check(listener.off() === true, 'and off() removes the handler');
  let threw = null;
  try {
    facade.events.on('', () => {});
  } catch (error) {
    threw = error;
  }
  check(threw?.code === 'invalid_request', 'a handler with no type is refused by name', String(threw?.code));

  // ------------------------------------------------------------------ [8] a peer session's egress
  section(8, 'a rotation SKIPS the egress a PEER session of the same profile is out through');

  // A PROFILE IS NOT A SESSION. These two share every proxy above them, which is what makes the collision
  // possible — and the reservation already records WHICH session claimed a proxy, so the pool can refuse it.
  const shared1 = (await proxy.add({ url: 'http://127.0.0.1:9407', label: 'Shared one' })).proxy;
  const shared2 = (await proxy.add({ url: 'http://127.0.0.1:9408', label: 'Shared two' })).proxy;
  const shared3 = (await proxy.add({ url: 'http://127.0.0.1:9409', label: 'Shared three' })).proxy;

  const peer = make('PROF-ROTATION-8', shared1.id);
  const mover = make('PROF-ROTATION-8', shared2.id);
  equal(peer.localProfileId, mover.localProfileId, 'the two sessions belong to ONE profile');

  const skipped = await rotate(mover.id, { reason: 'peer' });
  equal(skipped.ok, true, 'the rotation is served', JSON.stringify(skipped).slice(0, 160));
  equal(skipped.proxyId, shared3.id, 'and it steps over the egress its PEER is holding');
  equal(peer.proxyId, shared1.id, 'the peer keeps the egress it had');
  check(skipped.proxyId !== peer.proxyId, 'so two sessions are never out through one address');

  // THE SKIP IS A PREFERENCE, NOT A BARRIER. When every remaining proxy belongs to a peer, the session takes
  // one anyway — a shared address is a worse outcome than a session that cannot run at all — and the manager
  // logs it as `proxy-shared` instead of leaving it silent. The premise is made exact here: every other proxy
  // is disabled for the length of this block, so the ONLY thing left is the egress its peer is holding.
  const soloA = (await proxy.add({ url: 'http://127.0.0.1:9410', label: 'Solo one' })).proxy;
  const soloB = (await proxy.add({ url: 'http://127.0.0.1:9411', label: 'Solo two' })).proxy;
  const peerOnSolo = make('PROF-ROTATION-9', soloA.id);
  const crowded = make('PROF-ROTATION-9', soloB.id);
  const elsewhere = [first, second, third, fourth, fifth, secret, shared1, shared2, shared3];
  for (const record of elsewhere) await proxy.update(record.id, { enabled: false });
  const stopsBefore = scheduled.length;
  const sharedAnswer = await rotate(crowded.id, { reason: 'crowded' });
  for (const record of elsewhere) await proxy.update(record.id, { enabled: true });
  equal(
    sharedAnswer.ok,
    true,
    'a session whose only remaining egress is a peer’s still rotates',
    JSON.stringify(sharedAnswer).slice(0, 160)
  );
  equal(sharedAnswer.proxyId, soloA.id, 'onto that egress, rather than being stopped for want of one');
  equal(scheduled.length, stopsBefore, 'and nothing was scheduled to stop it');
  equal(peerOnSolo.proxyId, soloA.id, 'the peer is untouched: a rotation never changes another session');

  // ------------------------------------------------------------------ [9] live rotation
  section(9, 'a RUNNING session rotates LIVE — no stop, no start, no relaunch');

  /**
   * THE RUNNING SESSION. The browser is what makes a rotation live (`session.applyProxy` reports the move as
   * already in effect, because the launch is pointed at a relay whose upstream it can swap), so what this
   * block pins is the DECISION: with that answer, the manager must never schedule a stop→start — in a headless
   * session and in a headful one alike, because neither the mode nor the browser is touched at all.
   */
  const live = make('PROF-ROTATION-10');
  Object.defineProperty(live, 'isOpen', { value: true, configurable: true });
  live.applyProxy = async () => ({
    ok: true,
    applied: live.proxyId,
    scope: 'session-relay',
    live: true,
    relayPort: 51234
  });

  const scheduledBefore = scheduled.length;
  const launchesBefore = launches.length;
  const liveAnswer = await rotate(live.id, { reason: 'live-rotation' });

  equal(liveAnswer.ok, true, 'the rotation is served', JSON.stringify(liveAnswer).slice(0, 200));
  equal(liveAnswer.restart, 'live', 'and it says the egress moved immediately');
  equal(liveAnswer.live, true, 'the answer carries the live flag a payload can read');
  equal(liveAnswer.resume, 'none', 'and that there is nothing to resume — the document is still running');
  equal(liveAnswer.appliesTo, 'current', 'the session applies it now, not at a next start');
  equal(liveAnswer.applied, 'session-relay', 'and the scope names what carried it');
  equal(liveAnswer.relayPort, 51234, 'the port the browser is pointed at is reported');
  check(liveAnswer.proxyId !== null, 'a proxy was chosen', String(liveAnswer.proxyId));
  equal(manager.rotationOf(live.id), null, 'the rotation lock is released with the answer');
  equal(scheduled.length, scheduledBefore, 'NOTHING was scheduled: no stop, no restart');
  equal(launches.length, launchesBefore, 'and no browser was launched, so no window was closed');

  // ------------------------------------------------------------------ [10] the fallback relaunch
  section(10, 'a RUNNING browser whose egress cannot move live is STOPPED and STARTED again on the same profile');

  /**
   * THE ONE CASE THE RELAY CANNOT COVER. A browser that is up but whose context cannot be given a new proxy
   * (`restartRequired`) has no way to change egress under itself — Playwright applies a proxy when the context is
   * created and never again. The rotation must then do what the operator asked for: STOP the browser and START it
   * again, on the SAME persistent profile (same directory, so cookies, storage and the proxy reservation
   * survive), with the new proxy as a launch option.
   */
  const stuck = make('PROF-ROTATION-11');
  Object.defineProperty(stuck, 'isOpen', { value: true, configurable: true });
  stuck.applyProxy = async () => ({
    ok: true,
    applied: null,
    scope: 'session-profile',
    live: false,
    restartRequired: true
  });

  const relaunches = [];
  stuck.restart = async (options = {}) => {
    relaunches.push({ reason: options?.reason ?? null });
    return { ok: true, sessionId: stuck.id, state: 'OPEN', restarted: true };
  };

  const scheduledBeforeFallback = scheduled.length;
  const launchesBeforeFallback = launches.length;
  const stuckAnswer = await rotate(stuck.id, { reason: 'egress-was-refused' });

  equal(stuckAnswer.ok, true, 'the rotation is served', JSON.stringify(stuckAnswer).slice(0, 200));
  equal(stuckAnswer.restart, 'scheduled', 'it says the browser is being relaunched — never that the egress moved live');
  equal(stuckAnswer.resume, 'document_start', 'and that the payload runs again once the browser is back');
  equal(stuckAnswer.restartRequired, true, 'honest: the new egress is NOT in effect yet');
  equal(stuckAnswer.appliesTo, 'current', 'the session adopts it now, through that relaunch');
  equal(scheduled.length, scheduledBeforeFallback + 1, 'exactly ONE relaunch is scheduled');
  equal(
    scheduled[scheduledBeforeFallback].ms,
    ROTATION_GRACE_MS,
    'after the documented grace, so the answer reaches the document before its browser is replaced'
  );
  equal(relaunches.length, 0, 'and it runs AFTER the answer — the caller is the document it destroys');
  equal(launches.length, launchesBeforeFallback, 'no browser was launched by the rotation itself');
  equal(
    manager.rotationOf(stuck.id)?.restart,
    'scheduled',
    'the lock is held while the relaunch runs, so nothing collides with it'
  );

  const duringRelaunch = await rotate(stuck.id);
  equal(duringRelaunch.ok, false, 'a second rotation in that window is refused');
  equal(duringRelaunch.error, 'rotation_in_progress', 'by name');

  // THE WORK THAT WAS SCHEDULED: it must actually stop and start the session — the same one, same profile.
  await scheduled[scheduledBeforeFallback].run();
  equal(relaunches.length, 1, 'the scheduled work restarts the session');
  equal(relaunches[0].reason, 'egress-was-refused', 'with the reason the payload gave');
  equal(manager.rotationOf(stuck.id), null, 'and the lock is released when it is done');
  check(manager.get(stuck.id) === stuck, 'the SAME session — same id, same persistent profile — is the one that came back');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
}

try {
  db.close();
} catch {
  // An in-memory database that is already closed needs nothing.
}
try {
  rmSync(scratch, { recursive: true, force: true });
} catch {
  // Windows keeps a handle for a moment; the verdict is already decided.
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
