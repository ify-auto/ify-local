/**
 * Unit test: the session LIFECYCLE — three states, a real stream, and the observer that announces it.
 *
 * WHAT IS REAL: the session object, the store, migration 12 and the SQLite file.
 * WHAT IS A SEAM: the runtime (what the extension would do) and the run coordinator. Both are fakes
 * here, because this suite is about what the session does with them — not about Chrome.
 *
 * Run with: node test/unit/session-lifecycle.test.js
 */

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

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { AutomationSession, SESSION_ERRORS } = await import('../../src/session/session.js');
const store = await import('../../src/session/store.js');
const { createSessionObserver, OBSERVED } = await import('../../src/session/observer.js');
const { createProxyController } = await import('../../src/proxy/index.js');
const { normalizeProgress } = await import('../../src/session/progress.js');

/** A runtime that records what it was asked to do. */
function fakeRuntime({ applyFails = false, clearFails = false } = {}) {
  return {
    sets: 0,
    unsets: 0,
    closes: 0,
    async applyProxy() {
      this.sets += 1;
      return applyFails
        ? { ok: false, error: 'proxy_unavailable', message: 'Chrome refused the configuration' }
        : { ok: true, applied: 'PRX-1', scope: 'chrome-profile' };
    },
    async clearProxy() {
      this.unsets += 1;
      return clearFails ? { ok: false, error: 'proxy_unavailable', message: 'Chrome refused the removal' } : { ok: true };
    },
    async close() {
      this.closes += 1;
      return { ok: true };
    },
    async navigate(url) {
      return { ok: true, url };
    }
  };
}

/** A run coordinator that starts when told to, or refuses. */
function fakeControls({ startFails = false } = {}) {
  return {
    starts: 0,
    stops: 0,
    async start({ url }) {
      this.starts += 1;
      return startFails
        ? { ok: false, error: 'payload_blocked', message: 'the payload is not ready' }
        : { ok: true, url, state: 'completed', skipped: false };
    },
    stop() {
      this.stops += 1;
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
const first = await proxy.add({ url: 'http://127.0.0.1:9101', label: 'one' });
const secondProxy = await proxy.add({ url: 'http://127.0.0.1:9102', label: 'two' });

const events = [];
const observer = createSessionObserver({ onError: () => {} });
observer.subscribe((event) => events.push(event.type));

const make = ({ id = 'SESSION-TEST0001', runtime = fakeRuntime(), controls = fakeControls(), ...rest } = {}) =>
  new AutomationSession({
    id,
    tabId: 1,
    mode: 'headless',
    browser: runtime,
    controls,
    proxy,
    observer,
    defaultTarget: () => 'https://example.com/',
    log: quiet,
    ...rest
  });

// ------------------------------------------------------------------ [1] a new session is IDLE
section(1, 'a new session is IDLE, and it is persisted that way');

const a = make();
check(a.state === 'IDLE', 'a created session is IDLE', a.state);
check(store.get(a.id)?.state === 'IDLE', 'and its stored row says IDLE', store.get(a.id)?.state);
check(a.isOpen === false, 'it does not claim to be open');
check(a.status().state === 'IDLE', 'its snapshot reports IDLE');
check(a.status().busy === false, 'and no transition in flight');
check(Object.keys(store.SESSION_STATES).join(',') === 'idle,open,stop', 'there are exactly three states', Object.keys(store.SESSION_STATES).join(','));

// ------------------------------------------------------- [2] the three states are the only ones
section(2, 'the only persisted states are IDLE, OPEN and STOP');

check(store.STATE_VALUES.join(',') === 'IDLE,OPEN,STOP', 'the store declares exactly IDLE, OPEN, STOP', store.STATE_VALUES.join(','));
check(store.normalizeState('closed') === 'STOP', 'a legacy `closed` row reads as STOP');
check(store.normalizeState('failed') === 'IDLE', 'a legacy `failed` row reads as IDLE (its error is separate)');
check(store.normalizeState('starting') === 'IDLE', 'a legacy `starting` row reads as IDLE');
check(store.normalizeState('open') === 'OPEN', 'and `open` stays OPEN');
check(store.normalizeState(undefined) === 'IDLE', 'anything else is IDLE');

// ------------------------------------------------------------------ [3] START opens a real stream
section(3, 'a start opens the stream, and only then is the session OPEN');

const runtimeA = fakeRuntime();
const controlsA = fakeControls();
const b = make({ id: 'SESSION-TEST0002', runtime: runtimeA, controls: controlsA });
const startedA = await b.start();
check(startedA.ok === true, 'the start succeeded', startedA.error ?? '');
check(b.state === 'OPEN', 'the session is OPEN', b.state);
check(store.get(b.id)?.state === 'OPEN', 'and the stored row agrees', store.get(b.id)?.state);
check(controlsA.starts === 1, 'the run coordinator was asked exactly once', String(controlsA.starts));
check(typeof b.status().startedAt === 'string', 'a start time was recorded');
check(b.status().stoppedAt === null, 'and no stop time');

// The state change was ANNOUNCED, not polled for.
check(events.includes(OBSERVED.state), 'the state change was published to the observer');
check(events.includes(OBSERVED.updated), 'and the update was published too');

const again = await b.start();
check(again.ok === true && again.alreadyOpen === true, 'starting an OPEN session is a no-op', JSON.stringify(again));
check(controlsA.starts === 1, 'and does not open a second stream', String(controlsA.starts));

// ------------------------------------------------------------------ [4] STOP closes it and keeps it
section(4, 'a stop closes the stream, becomes STOP, and keeps everything');

const stopped = await b.stop();
check(stopped.ok === true, 'the stop succeeded', stopped.error ?? '');
check(b.state === 'STOP', 'the session is STOP', b.state);
check(store.get(b.id)?.state === 'STOP', 'and the stored row agrees', store.get(b.id)?.state);
check(store.get(b.id) !== null, 'the record still exists');
check(controlsA.stops === 1, 'the coordinator was stopped', String(controlsA.stops));
check(runtimeA.closes === 1, 'the runtime was closed (the extension was told)', String(runtimeA.closes));
check(typeof b.status().stoppedAt === 'string', 'a stop time was recorded');

const stoppedTwice = await b.stop();
check(stoppedTwice.ok === true && stoppedTwice.alreadyStopped === true, 'stopping twice is a no-op', JSON.stringify(stoppedTwice));
check(controlsA.stops === 1 && runtimeA.closes === 1, 'and closes nothing twice');

// ------------------------------------------------------------------ [5] START after STOP reopens it
section(5, 'starting a STOP session reopens its stream');

const reopened = await b.start();
check(reopened.ok === true, 'the restart of a stopped session succeeded', reopened.error ?? '');
check(b.state === 'OPEN', 'it is OPEN again', b.state);
check(controlsA.starts === 2, 'a second stream was opened', String(controlsA.starts));
check(b.status().stoppedAt === null, 'the stop time was cleared');

// ------------------------------------------------------------------ [5.5] progress survives
section(5.5, 'progress is persisted with the session, restored, and never erased by start or stop');

const p = make({ id: 'SESSION-PROGRESS01' });
await p.start();

const firstStep = normalizeProgress({ status: 'success', message: 'S01 sign-in', current: 1, total: 3 });
p.setProgress(firstStep.progress);
check(p.status().progress?.steps?.[0]?.status === 'success', 'a step outcome is stored on the session');
check(store.get(p.id)?.progress?.steps?.[0]?.status === 'success', 'and written to the session row');

p.setProgress(normalizeProgress({ status: 'fail', message: 'S02 consent', current: 2, total: 3 }).progress);
check(
  p.status().progress?.steps?.map((step) => step.status).join(',') === 'success,fail',
  'a second outcome accumulates beside the first'
);
check(store.get(p.id)?.progress?.steps?.length === 2, 'and the stored row follows');

await p.stop();
check(p.status().progress?.steps?.length === 2, 'STOPPING keeps the progress on the card');
check(store.get(p.id)?.progress?.steps?.length === 2, 'and in the session row');

await p.start();
check(p.status().progress?.steps?.length === 2, 'STARTING does not reset the progress');
check(store.get(p.id)?.progress?.steps?.length === 2, 'and the row still carries it');

// THE PAYLOAD REPORTS THE STOP: the remainder is skipped and the display finishes.
p.setProgress(normalizeProgress({ status: 'stop', current: 2, total: 3 }).progress);
check(
  p.status().progress?.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
  'a payload stop marks the remaining step as skip',
  JSON.stringify(p.status().progress?.steps)
);
check(p.status().progress?.finished === true && p.status().progress?.current === 3, 'and finishes the display at its total');

const late = p.setProgress(normalizeProgress({ status: 'success', message: 'too late', current: 3, total: 3 }).progress);
check(late.ignored === true, 'a report after the finish is ignored');
check(
  p.status().progress?.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
  'so no step is appended after the stop'
);

await p.stop();
await p.start();
check(
  p.status().progress?.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
  'stop and start still keep the finished step list'
);

// THE ROW IS THE RESTORE PATH: a session built from it renders the same progress.
const restored = make({ id: 'SESSION-RESTORED01', progress: store.get(p.id).progress });
const restoredProgress = restored.status().progress;
check(
  restoredProgress?.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
  'a session rebuilt from its record restores the saved steps',
  JSON.stringify(restoredProgress?.steps)
);
check(
  restoredProgress?.steps?.[1]?.status === 'fail' && restoredProgress?.steps?.[2]?.status === 'skip',
  'with each outcome intact'
);

restored.clearProgress();
check(restored.status().progress === null && store.get(restored.id)?.progress === null, 'an explicit clear removes it');


section(6, 'a failure never leaves a session OPEN');

const failingControls = fakeControls({ startFails: true });
const c = make({ id: 'SESSION-TEST0003', controls: failingControls });
const refused = await c.start();
check(refused.ok !== true, 'the start was refused', JSON.stringify(refused));
check(c.state === 'IDLE', 'the session is IDLE, not OPEN', c.state);
check(store.get(c.id)?.state === 'IDLE', 'and so is its stored row', store.get(c.id)?.state);
check(c.status().error?.code === 'payload_blocked', 'the reason is recorded beside the state', JSON.stringify(c.status().error));

const failingProxy = fakeRuntime({ applyFails: true });
const d = make({ id: 'SESSION-TEST0004', runtime: failingProxy, localProfileId: null });
d.selectProxy(first.proxy.id);
const noProxy = await d.start();
check(noProxy.ok !== true, 'a proxy that Chrome refuses fails the start', JSON.stringify(noProxy));
// THE EGRESS FAILED, SO THE SESSION LOOKED FOR ANOTHER ONE — and there was none left to try (this client has
// two proxies and both refused), which is a structured `no_available_proxy` rather than a bare proxy name.
check(noProxy.error === 'no_available_proxy', 'and says no other egress could be used', noProxy.error ?? '');
check(noProxy.original?.error === SESSION_ERRORS.proxy_unavailable, 'with the original reason preserved beside it', JSON.stringify(noProxy.original));
check(d.state === 'IDLE', 'and the session stays IDLE', d.state);

const beforeNoTarget = events.length;
const untargeted = make({ id: 'SESSION-TEST0005', defaultTarget: () => null });
const noTarget = await untargeted.start();
check(noTarget.ok !== true && noTarget.error === SESSION_ERRORS.no_target, 'a session with no target is refused by name', noTarget.error ?? '');
check(untargeted.state === 'IDLE', 'and stays IDLE', untargeted.state);
/**
 * AND THE REFUSAL IS RECORDED AND ANNOUNCED — the "a group start does nothing" regression.
 *
 * A refusal that leaves the session looking untouched is invisible: the card stays IDLE with no reason, its parent
 * keeps counting it as idle, and a Start click looks like a button that does nothing at all. The reason has to be on
 * the session (so the card can show it) and on the wire (so a group's per-child result and the panel both see it).
 */
const noTargetEvents = events.slice(beforeNoTarget);
check(
  untargeted.status().error?.code === SESSION_ERRORS.no_target,
  'the reason is RECORDED on the session (the card can show it)',
  JSON.stringify(untargeted.status().error)
);
check(
  noTargetEvents.some((type) => type === 'session.updated' || type === 'session.state'),
  'and it is ANNOUNCED, so the card is repainted instead of frozen',
  noTargetEvents.join(',')
);
check(untargeted.status().open === false, 'while the session is still not open', String(untargeted.status().open));

// ------------------------------------------------------------------ [7] duplicate clicks
section(7, 'a duplicate action cannot open a second stream');

const e = make({ id: 'SESSION-TEST0006' });
const firstStart = e.start();
const secondStart = await e.start();
check(secondStart.error === SESSION_ERRORS.session_busy, 'a start while a start is in flight is refused', secondStart.error ?? '');
await firstStart;
check(e.state === 'OPEN', 'and the first start still opened the stream', e.state);
check(e.controls.starts === 1, 'exactly one stream was opened', String(e.controls.starts));

// ------------------------------------------------------------------ [8] restart on a proxy change
section(8, 'a proxy change restarts the stream instead of changing it underneath a run');

const runtimeG = fakeRuntime();
const g = make({ id: 'SESSION-TEST0007', runtime: runtimeG });
g.selectProxy(first.proxy.id);
await g.start();
check(runtimeG.sets === 1, 'the proxy was applied when the stream opened (SET)', String(runtimeG.sets));
check(runtimeG.unsets === 0, 'and not removed yet', String(runtimeG.unsets));

const restarted = await g.restart({ reason: 'proxy_changed' });
check(restarted.ok === true && restarted.restarted === true, 'the restart succeeded', JSON.stringify(restarted).slice(0, 120));
check(g.state === 'OPEN', 'and the session is OPEN again afterwards', g.state);
/**
 * A PROXY SESSION IS NEVER UNSET — not even on the way to a restart.
 *
 * The egress is the session's relay, and the relay is closed with the browser it belongs to; unsetting it first
 * would move a live browser to DIRECT for no gain, which is exactly the "silently direct" state this client
 * must never produce. What makes the new stream dial the new proxy is the APPLY that follows the stop.
 */
check(runtimeG.unsets === 0, 'the egress was NOT unset: a proxy session is never turned direct', String(runtimeG.unsets));
check(runtimeG.sets === 2, 'and the proxy was applied again (SET)', String(runtimeG.sets));
check(runtimeG.closes === 1, 'the old stream was closed exactly once', String(runtimeG.closes));

// ------------------------------------------------------------------ [9] SET / UNSET
section(9, 'a stop never turns a proxy session direct, and a clear that would fail cannot fail it');

const before = runtimeG.unsets;
await g.stop();
check(runtimeG.unsets === before, 'the stop sent NO UNSET: the session still has its proxy', String(runtimeG.unsets));
check(runtimeG.closes === 2, 'and closed the stream', String(runtimeG.closes));

const stubborn = fakeRuntime({ clearFails: true });
const h = make({ id: 'SESSION-TEST0008', runtime: stubborn });
h.selectProxy(first.proxy.id);
await h.start();
const stoppedAnyway = await h.stop();
check(stoppedAnyway.ok === true, 'a stop succeeds even where a clear would have failed', JSON.stringify(stoppedAnyway));
check(h.state === 'STOP', 'and the session is STOP regardless', h.state);
check(stubborn.unsets === 0, 'because no clear is attempted for a session that still has a proxy', String(stubborn.unsets));

// ------------------------------------------------------------------ [10] the observer
section(10, 'the observer announces, forgets, and survives a broken listener');

const seen = [];
const local = createSessionObserver({ onError: () => {} });
const unsubscribe = local.subscribe((event) => seen.push(event.type));
local.subscribe(() => {
  throw new Error('a surface that cannot render');
});
check(local.size === 2, 'two subscribers are attached', String(local.size));

const i = make({ id: 'SESSION-TEST0009', observer: local });
await i.start();
check(seen.includes(OBSERVED.state) || seen.includes(OBSERVED.updated), 'the transition reached the listener', seen.join(','));
check(local.size === 1, 'the listener that threw was dropped, the good one stayed', String(local.size));

unsubscribe();
check(local.size === 0, 'unsubscribing the last listener leaves none attached', String(local.size));
await i.stop();
check(local.size === 0, 'and a transition with no listener is harmless', String(local.size));

/** A listener needs a type; a malformed event is refused rather than half-delivered. */
let refusedEvent = false;
try {
  local.publish({ sessionId: 'x' });
} catch {
  refusedEvent = true;
}
check(refusedEvent === true, 'an event without a type is refused');

// ------------------------------------------------------------------ [11] boot and leftovers
section(11, 'a restart never leaves a session OPEN, and nothing obsolete is left behind');

const j = make({ id: 'SESSION-TEST0010' });
await j.start();
check(store.get(j.id)?.state === 'OPEN', 'the row is OPEN before the restart', store.get(j.id)?.state);

const swept = store.closeAbandoned({ reason: 'process_restarted' });
check(swept.ok === true && swept.closed >= 1, 'the boot sweep corrected the abandoned rows', JSON.stringify(swept));
check(store.get(j.id)?.state === 'IDLE', 'an OPEN row is IDLE after a restart, never OPEN', store.get(j.id)?.state);
check(store.get(j.id) !== null, 'and the record was kept, not deleted');
check(store.get(h.id)?.state === 'STOP', 'a STOP row is left alone by the sweep', store.get(h.id)?.state);

check(typeof j.rotateProxy === 'undefined', 'a session cannot rotate a proxy any more');
check(typeof j.setRetention === 'undefined', 'and has no data policy to change');
check(store.RETENTION === undefined, 'the retention vocabulary is gone from the store');
check(store.normalizeRetention === undefined, 'and so is its normaliser');
check(store.TERMINAL_STATES === undefined, 'the terminal-state list is gone (STOP is not terminal)');

// ------------------------------------------------------- [12] a stop cancels a start
section(12, 'a stop WINS over a start that is still in flight');

/** A promise this suite resolves by hand, so a start can be held open. */
function deferred() {
  let resolve = null;
  let reject = null;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

{
  const gate = deferred();
  const entered = deferred();
  const runtime = fakeRuntime();
  const controls = {
    starts: 0,
    stops: 0,
    async start() {
      controls.starts += 1;
      entered.resolve();
      // THE LAUNCH THAT NEVER FINISHES ON ITS OWN — the case the operator has to be able to cancel.
      return gate.promise;
    },
    stop() {
      controls.stops += 1;
      return { ok: true, stopped: 1 };
    },
    status: () => ({ counts: {}, sessions: [], skips: [] }),
    hasActive: () => false,
    isStarting: () => false
  };

  const s = make({ id: 'SESSION-TEST0011', runtime, controls });
  const starting = s.start();
  await entered.promise;

  check(s.transition === 'starting', 'the start is in flight', String(s.transition));
  check(s.isBusy === true, 'so the session reports itself busy');

  // A PLAIN STOP STILL REFUSES: without `force`, a stop is not a cancel.
  const plain = await s.stop();
  check(plain.ok === false && plain.error === SESSION_ERRORS.session_busy, 'a plain stop still refuses while a start runs', JSON.stringify(plain));

  // THE FORCED STOP: it answers, it closes the browser, and it settles the lifecycle at STOP.
  const forced = await s.stop({ reason: 'operator', force: true });
  check(forced.ok === true, 'a forced stop is accepted during a start', JSON.stringify(forced).slice(0, 200));
  check(forced.cancelledStart === true, 'and it says it cancelled the start');
  check(s.state === 'STOP', 'the session is STOP', s.state);
  check(store.get(s.id)?.state === 'STOP', 'and its row is STOP', store.get(s.id)?.state);
  check(runtime.closes >= 1, 'the browser that start had opened was closed', String(runtime.closes));
  check(controls.stops >= 1, 'and the run coordinator was told', String(controls.stops));

  // THE START ENDS ITSELF AS CANCELLED, and it puts nothing back.
  gate.resolve({ ok: true, url: 'https://example.com/', state: 'completed' });
  const cancelled = await starting;
  check(cancelled.ok === false, 'the start it cancelled does not report success', JSON.stringify(cancelled).slice(0, 200));
  check(cancelled.cancelled === true, 'it reports itself cancelled');
  check(cancelled.error === SESSION_ERRORS.session_stopped, 'by name (`session_stopped`)', String(cancelled.error));
  check(s.state === 'STOP', 'and the session stays STOP — a cancelled start never restores IDLE', s.state);
  check(s.transition === null, 'no transition is left behind', String(s.transition));
  check(s.isBusy === false, 'and the card is no longer busy');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
