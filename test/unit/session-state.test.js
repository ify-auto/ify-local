/**
 * Unit test: the session state layer — the ONE place a session's live state is kept.
 *
 * WHAT IS REAL HERE: the module the panel ships, imported as the browser imports it. No DOM, no network,
 * and no timer left running (a fake clock is injected), so every rule below is a fact about the code.
 *
 * WHAT IT PROVES, in the order the brief asks for it:
 *
 *   [1] one state source — an initial read, a creation, an update and a deletion land in the same place;
 *   [2] every progress frame updates the session it names, and only that one;
 *   [3] progress history is preserved (each frame carries the merged snapshot), and a DUPLICATE frame
 *       (same identity) is applied once — no duplicate step, no second sound;
 *   [4] a frame that arrives BEFORE the session is known is kept, and applied when the session appears;
 *   [5] start/stop loading states: immediate, token-guarded, released on success, refusal, transport
 *       failure and timeout — and never stuck;
 *   [6] newer wins: a stale snapshot never overwrites a newer one, and a read that started before a frame
 *       cannot undo it.
 *
 * Run with: node test/unit/session-state.test.js
 */

import { createSessionState, ACTIONS, PENDING_TIMEOUT_MS } from '../../public/js/core/session-state.js';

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

/** A state layer with a clock and timers the test drives. */
function harness() {
  const timers = new Map();
  let nextTimer = 1;
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');

  const state = createSessionState({
    now: () => nowMs,
    setTimeout: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id)
  });

  return {
    state,
    /** Fires every pending timer (the action timeouts). */
    tick() {
      nowMs += PENDING_TIMEOUT_MS + 1;
      const pending = [...timers.values()];
      timers.clear();
      for (const fn of pending) fn();
    },
    /** How many timers are still armed. */
    get armed() {
      return timers.size;
    }
  };
}

/** A session snapshot, as the route answers it. */
const snapshot = (id, overrides = {}) => ({
  id,
  label: `Session ${id}`,
  state: 'IDLE',
  busy: false,
  transition: null,
  localProfileId: null,
  proxy: null,
  proxyId: null,
  appliedProxyId: null,
  open: false,
  error: null,
  progress: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides
});

// ------------------------------------------------------------------ [1] one source
section(1, 'one state layer: the initial read, a creation, an update and a deletion');

{
  const { state } = harness();
  const changes = [];
  state.subscribe((event) => changes.push(event.change));

  const applied = state.applyDocument({ sessions: [snapshot('SESS-AAAA-0001'), snapshot('SESS-AAAA-0002')] });
  check(applied.added === 2, 'the initial read adds both sessions', JSON.stringify(applied));
  check(state.list().length === 2, 'and the collection holds them');
  check(changes.includes('init'), 'the read announces itself once', changes.join(','));

  state.applyEvent({
    type: 'session.created',
    sessionId: 'SESS-BBBB-0003',
    at: '2026-01-01T00:00:01.000Z',
    session: snapshot('SESS-BBBB-0003', { updatedAt: '2026-01-01T00:00:01.000Z' })
  });
  check(state.list().length === 3, 'a creation frame adds the session');
  check(state.get('SESS-BBBB-0003')?.id === 'SESS-BBBB-0003', 'and it is readable by id');

  state.applyEvent({
    type: 'session.state',
    sessionId: 'SESS-AAAA-0001',
    at: '2026-01-01T00:00:02.000Z',
    session: snapshot('SESS-AAAA-0001', { state: 'OPEN', open: true, updatedAt: '2026-01-01T00:00:02.000Z' })
  });
  check(state.get('SESS-AAAA-0001')?.state === 'OPEN', 'a state frame updates that session');

  state.applyEvent({ type: 'session.removed', sessionId: 'SESS-AAAA-0002', at: '2026-01-01T00:00:03.000Z' });
  check(state.has('SESS-AAAA-0002') === false, 'a removal frame drops it');
  check(state.list().length === 2, 'and the collection shrinks by one');
}

// ------------------------------------------------------------------ [2] progress
section(2, 'every progress frame updates the session it names, and only that one');

{
  const { state } = harness();
  state.applyDocument({ sessions: [snapshot('SESS-P-1'), snapshot('SESS-P-2')] });

  const seen = [];
  state.subscribe((event) => seen.push(event));

  state.applyEvent({
    type: 'session.progress',
    sessionId: 'SESS-P-1',
    at: '2026-01-01T00:00:10.000Z',
    progress: {
      status: 'Processing',
      message: 'step one',
      current: 1,
      total: 3,
      steps: [{ name: 'one', status: 'success' }]
    }
  });

  check(state.get('SESS-P-1')?.progress?.current === 1, 'the named session carries the progress');
  check(state.get('SESS-P-2')?.progress === null, 'the other session is untouched');
  check(
    seen.some((event) => event.change === 'progress' && event.sessionId === 'SESS-P-1'),
    'and the change is announced for that id'
  );

  // TWO FRAMES, TWO STATES: the second is applied on top, in arrival order.
  state.applyEvent({
    type: 'session.progress',
    sessionId: 'SESS-P-1',
    at: '2026-01-01T00:00:11.000Z',
    progress: {
      status: 'Processing',
      message: 'step two',
      current: 2,
      total: 3,
      steps: [
        { name: 'one', status: 'success' },
        { name: 'two', status: 'fail' }
      ]
    }
  });
  check(state.get('SESS-P-1')?.progress?.current === 2, 'a later frame moves the progress on');
  check(
    state.get('SESS-P-1')?.progress?.steps?.length === 2,
    'and the completed step is preserved beside the new one',
    JSON.stringify(state.get('SESS-P-1')?.progress?.steps)
  );
  check(state.get('SESS-P-1')?.progress?.steps?.[1]?.status === 'fail', 'a failed step stays failed');
}

// ------------------------------------------------------------------ [3] duplicates
section(3, 'a duplicate frame is not applied twice');

{
  const { state } = harness();
  state.applyDocument({ sessions: [snapshot('SESS-D-1')] });

  const frame = {
    type: 'session.progress',
    sessionId: 'SESS-D-1',
    at: '2026-01-01T00:00:20.000Z',
    progress: { status: 'Processing', current: 1, total: 2, steps: [{ name: 'one', status: 'success' }] }
  };

  let announcements = 0;
  state.subscribe((event) => {
    if (event.change === 'progress') announcements += 1;
  });

  const first = state.applyEvent(frame);
  // THE SAME EVENT, redelivered (a reconnect, a repeated frame): same identity, so it is dropped.
  const second = state.applyEvent({ ...frame });
  const third = state.applyEvent({ ...frame });

  check(first.applied === true, 'the first delivery is applied');
  check(second.applied === false && second.duplicate === true, 'the redelivery is recognised as a duplicate');
  check(third.change === 'duplicate', 'and so is the third');
  check(announcements === 1, 'the surfaces are told ONCE', String(announcements));
  check(
    state.get('SESS-D-1')?.progress?.steps?.length === 1,
    'the step list did not grow',
    JSON.stringify(state.get('SESS-D-1')?.progress?.steps)
  );

  // A frame at a DIFFERENT instant is a different event, so it is ACCEPTED — even when the progress it
  // carries is the value the session already had, in which case nothing needs to be written.
  const later = state.applyEvent({ ...frame, at: '2026-01-01T00:00:21.000Z' });
  check(later.duplicate !== true, 'a new frame with its own identity is not a duplicate');
  check(
    later.applied === true || later.change === 'unchanged',
    'and is accepted (applied, or accepted with nothing to change)',
    JSON.stringify(later)
  );
}

// ------------------------------------------------------------------ [4] before the card
section(4, 'a frame that arrives before the session is known is not lost');

{
  const { state } = harness();

  const early = state.applyEvent({
    type: 'session.progress',
    sessionId: 'SESS-E-9',
    at: '2026-01-01T00:00:30.000Z',
    progress: { status: 'Processing', message: 'early', current: 1, total: 4 }
  });
  check(early.change === 'buffered', 'the frame is buffered, not applied to nothing', JSON.stringify(early));
  check(state.has('SESS-E-9') === false, 'and no session is invented from it');

  state.applyDocument({ sessions: [snapshot('SESS-E-9', { updatedAt: '2026-01-01T00:00:31.000Z' })] });
  check(state.get('SESS-E-9')?.progress?.message === 'early', 'the buffered progress appears with the session');
  check(state.get('SESS-E-9')?.progress?.total === 4, 'with its numbers intact');
}

// ------------------------------------------------------------------ [5] the lifecycle
section(5, 'start/stop: immediate, token-guarded, and never stuck');

{
  const test = harness();
  const { state } = test;
  state.applyDocument({ sessions: [snapshot('SESS-L-1', { updatedAt: '2026-01-01T00:00:00.000Z' })] });

  check(state.pendingOf('SESS-L-1') === null, 'the session starts idle');

  const begun = state.begin('SESS-L-1', 'start');
  check(begun?.transition === ACTIONS.start.transition, 'beginning a start reports the transition at once');
  check(state.pendingOf('SESS-L-1') === 'starting', 'and the session is STARTING before any request');
  check(test.armed === 1, 'a safety timer is armed for the request');

  const second = state.begin('SESS-L-1', 'start');
  check(second === null, 'a second start is refused while one is in flight');

  /**
   * A STOP IS THE CANCEL, so it is NOT refused while a start is in flight — it takes the session over. A launch
   * can take seconds, and an operator pressing Stop on a session that is still starting must not be told to
   * wait for it.
   */
  const conflictingStop = state.begin('SESS-L-1', 'stop');
  check(conflictingStop !== null, 'a stop is accepted while a start is in flight');
  check(state.pendingOf('SESS-L-1') === 'stopping', 'and the card shows the stop it asked for');

  // THE START'S OWN ANSWER ARRIVES LATE AND SETTLES NOTHING: its token was replaced.
  const abandoned = state.settle('SESS-L-1', begun.token, {
    ok: true,
    session: snapshot('SESS-L-1', { state: 'OPEN', open: true, updatedAt: '2026-01-01T00:00:05.000Z' })
  });
  check(abandoned.settled === false, 'the cancelled start cannot settle the stop');
  check(state.pendingOf('SESS-L-1') === 'stopping', 'the loading state stays with the stop that owns it');

  // THE STOP'S ANSWER: the server closed the browser.
  const settled = state.settle('SESS-L-1', conflictingStop.token, {
    ok: true,
    session: snapshot('SESS-L-1', { state: 'STOP', updatedAt: '2026-01-01T00:00:06.000Z' })
  });
  check(settled.settled === true, 'the answer settles the action');
  check(state.pendingOf('SESS-L-1') === null, 'the loading state is cleared');
  check(state.get('SESS-L-1')?.state === 'STOP', 'and the authoritative state is written');
  check(test.armed === 0, 'the safety timer is released');

  // A LATE ANSWER FOR AN OLD TOKEN CANNOT TOUCH ANYTHING.
  const stale = state.settle('SESS-L-1', conflictingStop.token, {
    ok: true,
    session: snapshot('SESS-L-1', { state: 'IDLE', updatedAt: '2026-01-01T00:00:01.000Z' })
  });
  check(stale.settled === false, 'a settled token cannot settle again');
  check(state.get('SESS-L-1')?.state === 'STOP', 'and cannot overwrite the newer state', state.get('SESS-L-1')?.state);

  // A REFUSAL ENDS THE LOADING STATE AND IS REMEMBERED.
  const stopping = state.begin('SESS-L-1', 'start');
  check(state.pendingOf('SESS-L-1') === 'starting', 'a start shows its own transition');
  state.settle('SESS-L-1', stopping.token, {
    ok: false,
    message: 'the browser is already closing',
    session: snapshot('SESS-L-1', { state: 'STOP', updatedAt: '2026-01-01T00:00:07.000Z' })
  });
  check(state.pendingOf('SESS-L-1') === null, 'a refusal clears the loading state too');
  check(state.actionError('SESS-L-1')?.message === 'the browser is already closing', 'and keeps the reason');

  // A TRANSPORT FAILURE RELEASES THE TOKEN.
  const failing = state.begin('SESS-L-1', 'start');

// ------------------------------------------------------------------ [5b] the timeout
section('5b', 'a request that never answers is released, and the surfaces are told');

{
  const test = harness();
  const { state } = test;
  state.applyDocument({ sessions: [snapshot('SESS-T-1')] });

  const changes = [];
  state.subscribe((event) => changes.push(event.change));

  state.begin('SESS-T-1', 'start');
  check(state.pendingOf('SESS-T-1') === 'starting', 'the card is starting');

  test.tick();

  check(state.pendingOf('SESS-T-1') === null, 'the timeout releases the loading state');
  check(changes.includes('timeout'), 'and tells the page to re-read the session', changes.join(','));
  check(state.get('SESS-T-1')?.state === 'IDLE', 'without inventing an outcome', state.get('SESS-T-1')?.state);
  check(test.armed === 0, 'and without leaving a timer behind');
}

// ------------------------------------------------------------------ [5c] an event settles the action
section('5c', 'an event that reports the new state ends the pending action');

{
  const test = harness();
  const { state } = test;
  state.applyDocument({ sessions: [snapshot('SESS-S-1')] });

  state.begin('SESS-S-1', 'start');
  check(state.pendingOf('SESS-S-1') === 'starting', 'starting');

  // The FRAME says the browser is open (the request may still be in flight): the server is the authority.
  state.applyEvent({
    type: 'session.state',
    sessionId: 'SESS-S-1',
    at: '2026-01-01T00:00:40.000Z',
    session: snapshot('SESS-S-1', { state: 'OPEN', open: true, updatedAt: '2026-01-01T00:00:40.000Z' })
  });

  check(state.pendingOf('SESS-S-1') === null, 'the frame ends the loading state');
  check(test.armed === 0, 'and its safety timer is released');
  check(state.get('SESS-S-1')?.state === 'OPEN', 'with the state the server reported');
}

// ------------------------------------------------------------------ [6] newer wins
section(6, 'newer wins: a stale snapshot cannot undo a newer one');

{
  const { state } = harness();
  state.applyDocument({ sessions: [snapshot('SESS-N-1', { updatedAt: '2026-01-01T00:00:10.000Z' })] });

  const stale = state.upsert(snapshot('SESS-N-1', { state: 'OPEN', updatedAt: '2026-01-01T00:00:05.000Z' }));
  check(stale.applied === false, 'an older snapshot is ignored');
  check(state.get('SESS-N-1')?.state === 'IDLE', 'and the newer value stands', state.get('SESS-N-1')?.state);

  const newer = state.upsert(snapshot('SESS-N-1', { state: 'OPEN', updatedAt: '2026-01-01T00:00:20.000Z' }));
  check(newer.applied === true, 'a newer snapshot is applied');
  check(state.get('SESS-N-1')?.state === 'OPEN', 'and replaces the value');

  // A READ THAT STARTED BEFORE A FRAME CANNOT UNDO IT.
  const since = state.seq();
  state.applyEvent({
    type: 'session.state',
    sessionId: 'SESS-N-1',
    at: '2026-01-01T00:00:30.000Z',
    session: snapshot('SESS-N-1', { state: 'STOP', updatedAt: '2026-01-01T00:00:30.000Z' })
  });
  const read = state.applyDocument(
    { sessions: [snapshot('SESS-N-1', { state: 'IDLE', updatedAt: '2026-01-01T00:00:10.000Z' })] },
    { since }
  );
  check(read.kept === 1, 'the read keeps the record the frame had already replaced', JSON.stringify(read));
  check(state.get('SESS-N-1')?.state === 'STOP', 'so the newer frame wins', state.get('SESS-N-1')?.state);

  // A SESSION THE READ NO LONGER LISTS IS GONE — unless a frame wrote it after the read began.
  const since2 = state.seq();
  state.applyEvent({
    type: 'session.created',
    sessionId: 'SESS-N-2',
    at: '2026-01-01T00:00:40.000Z',
    session: snapshot('SESS-N-2', { updatedAt: '2026-01-01T00:00:40.000Z' })
  });
  state.applyDocument({ sessions: [snapshot('SESS-N-1')] }, { since: since2 });
  check(state.has('SESS-N-2') === true, 'a session created after the read began is not dropped by it');
}

// ------------------------------------------------------------------ [7] reset
section(7, 'a sign-out forgets everything');

{
  const test = harness();
  const { state } = test;
  state.applyDocument({ sessions: [snapshot('SESS-R-1')] });
  state.begin('SESS-R-1', 'start');

  const changes = [];
  state.subscribe((event) => changes.push(event.change));

  state.reset();

  check(state.list().length === 0, 'no records survive');
  check(state.pendingOf('SESS-R-1') === null, 'no pending action survives');
  check(test.armed === 0, 'no timer survives');
  check(changes.includes('reset'), 'and the surfaces are told');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

  state.fail('SESS-L-1', failing.token, 'the runtime did not answer');
  check(state.pendingOf('SESS-L-1') === null, 'a failed request does not leave the card loading');
  check(state.get('SESS-L-1')?.error === null, 'and does not invent a session error');
}

