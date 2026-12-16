/**
 * Unit tests: THE ORGANIZER'S TEAM — one shared workflow, many independently authenticated members.
 *
 * WHAT THIS PINS, and why each part is where it is.
 *
 *   1. THE PLAN (`actions / organizer / plan`). The server has no steps of its own: the payload declares them,
 *      once, and the graph is validated (ids, dependencies, one authentication step, targets that cover every
 *      step, the final objective). Everything a plan cannot mean is refused by name. A second declaration from
 *      another member is `not_coordinator`; a different plan mid-run is `plan_locked`; the same one is a
 *      duplicate. TWO plans with DIFFERENT steps prove no website-specific sequence is hardcoded.
 *
 *   2. THE AUTHENTICATION GATE. Every member passes its own `auth`, per execution. One member's success never
 *      authenticates another (`identity_mismatch` when it claims to), a skip is refused, a failure makes the
 *      member ineligible, and readiness needs every participating member.
 *
 *   3. THE SHARED WORKFLOW. Different members receive DIFFERENT targets, a member that finishes becomes
 *      available for another target, and the team's objective is never a member's.
 *
 *   4. SCHEDULING. Dependencies decide eligibility, exclusive work is never duplicated, parallel work is
 *      assigned only where the plan permits it, and a busy or unavailable member is never used.
 *
 *   5. COMPLETION. A member finishing, a step succeeding, an empty queue and "everyone waiting" are all
 *      distinct from the team's objective.
 *
 *   6. RELIABILITY. Duplicates, out-of-order, stale executions, retry after a failed attempt, a member that
 *      disappears mid-assignment, cleanup and cross-team isolation.
 *
 *   6b. THE FACADE'S ANSWER (`IFY.events.emit`) — run in `node:vm`, because the unwrapping bug lived in the page
 *       half: a coordination answer must arrive WHOLE, and a forwarded event must still arrive as its `event`.
 *
 *   6c. DEPARTURES AND ISOLATION. A member that goes away is reconciled, a team has one voice, and the team goes
 *       with its main session.
 *
 *   7. COMPATIBILITY. A group that declared no plan behaves exactly as it did, and `ui`/`proxy` are untouched.
 *
 * Run with: node test/unit/organizer-team.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-organizer-team-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'team.db');

const { createApplication } = await import('../../src/app.js');
const { EventDispatcher } = await import('../../src/events/dispatcher.js');
const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');
const teamModule = await import('../../src/session/team.js');
const store = await import('../../src/session/store.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');
const { bootstrap: facadeBootstrap } = await import('../../src/browser/facade.js');

const app = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
await authorize(app, { profileId: null });

const dispatcher = new EventDispatcher({
  handlers: [new ActionsHandler({ sessions: app.sessions })],
  declared: () => 'local',
  log: quiet
});

const iso = () => new Date().toISOString();
const short = (id) => String(id ?? '').slice(-4);

/** ONE MAIN SESSION made of real children, each with a captured delivery channel. */
function mainSession({ label = 'Main', count = 3, open = true } = {}) {
  const groupId = store.newGroupId();
  store.saveGroup({
    id: groupId,
    label,
    mode: 'headless',
    localProfileId: null,
    includeProxy: false,
    createdAt: iso(),
    updatedAt: iso()
  });

  const children = [];
  for (let index = 0; index < count; index += 1) {
    const created = app.sessions.create({ groupId, mode: 'headless', label: `${label}-${index + 1}` });
    if (created.ok !== true) throw new Error(`the fixture could not create a child: ${created.error}`);
    children.push(created.session.id);
  }
  if (open) for (const id of children) asRunning(id);
  const sent = new Map(children.map((id) => [id, capture(id)]));
  return { groupId, children, sent, deliveryOf: (id) => sent.get(id) ?? [] };
}

/** As RUNNING (or not), without a browser: the one thing the manager asks before a delivery. */
function asRunning(sessionId, open = true) {
  const session = app.sessions.get(sessionId);
  if (!session) throw new Error(`no session ${sessionId}`);
  Object.defineProperty(session, 'isOpen', { configurable: true, value: open });
  return session;
}

/** Captures the deliveries to one child instead of sending them. */
function capture(sessionId, log = []) {
  const session = app.sessions.get(sessionId);
  if (!session) throw new Error(`no session ${sessionId}`);
  session.deliverAction = async (envelope) => {
    log.push(envelope);
    return { ok: true, sessionId, delivered: true, handled: true, responses: 1, actionId: null };
  };
  return log;
}

/** The one call a payload makes: an `actions` event through the ONE dispatcher. */
const call = (sessionId, action, data, { executionId = 'EXEC-1' } = {}) =>
  dispatcher.dispatch({ type: 'actions', data: { lan: 'organizer', action, data } }, { sessionId, executionId });

const report = (sessionId, over = {}, options = {}) =>
  call(
    sessionId,
    'report',
    {
      id: over.id ?? `R-${short(sessionId)}`,
      from: over.from ?? sessionId,
      step: 'auth',
      status: 'success',
      target: 'success',
      ...over
    },
    options
  );

const auth = (sessionId, status = 'success', options = {}) =>
  report(sessionId, { id: `A-${short(sessionId)}-${status}`, step: 'auth', status }, options);

const read = (sessionId, options = {}) => call(sessionId, 'team', {}, options);

/** A shared workflow with two independent branches and one step that needs both. */
const workflow = (over = {}) => ({
  id: 'PLAN-SHARED',
  auth: 'auth',
  steps: [{ id: 'auth' }, { id: 'profile' }, { id: 'slots' }, { id: 'book', depends: ['profile', 'slots'] }],
  target: { id: 'objective', requires: ['book'] },
  ...over
});

const described = (value) => JSON.stringify(value).slice(0, 220);
const stepOf = (team, id) => (team?.steps ?? []).find((step) => step.id === id) ?? null;
const memberOf = (team, id) => (team?.members ?? []).find((member) => member.id === id) ?? null;


try {
  // ------------------------------------------------------------------ [1] the plan
  section(1, 'the shared workflow is the payload’s own plan, declared once and validated');

  const first = mainSession({ label: 'First', count: 3 });
  const [a, b, c] = first.children;
  const sentA = first.sent.get(a);

  const planned = await call(a, 'plan', { plan: workflow() });
  check(planned.ok === true, 'a member declares its main session’s plan', described(planned));
  equal(planned.planId, 'PLAN-SHARED', 'and the plan id is the one the payload wrote');
  equal(planned.coordinator, a, 'the declaring member is the coordinator');
  equal(planned.team.state, 'awaiting_auth', 'a team exists and is waiting for its members’ authentication');
  equal(planned.team.ready, false, 'it is not ready while nobody has authenticated');
  equal(planned.team.target.id, 'objective', 'the TEAM target is the plan’s objective');
  equal(planned.team.target.requires.join(','), 'book', 'with the steps it requires, and those alone');
  equal(
    planned.team.steps.map((step) => step.id).join(','),
    'auth,profile,slots,book',
    'the shared steps are the plan’s, in the plan’s order'
  );
  equal(stepOf(planned.team, 'book').depends.join(','), 'profile,slots', 'dependencies travel with the step');
  equal(stepOf(planned.team, 'book').exclusive, true, 'and a step that says nothing about concurrency is exclusive');
  equal(planned.team.auth.step, 'auth', 'the authentication step is the plan’s own');

  const again = await call(a, 'plan', { plan: workflow() });
  check(again.ok === true && again.duplicate === true, 'the SAME plan again is an idempotent duplicate');

  equal(
    (await call(b, 'plan', { plan: workflow() })).error,
    'not_coordinator',
    'a sibling cannot take the coordinator’s place'
  );
  equal(
    (await call(a, 'plan', { plan: workflow({ id: 'PLAN-REWRITE' }) })).error,
    'plan_locked',
    'and a plan is never rewritten mid-run'
  );


  for (const [label, plan, expected] of [
    ['no plan at all', undefined, 'plan_required'],
    ['a plan that is not an object', 'PLAN-A', 'invalid_plan'],
    ['an undocumented root key', { ...workflow(), note: 'x' }, 'unknown_plan_field'],
    ['no plan id', workflow({ id: '  ' }), 'plan_id_required'],
    ['an id that is a novel', workflow({ id: 'p'.repeat(65) }), 'plan_id_invalid'],
    ['no steps', workflow({ steps: [] }), 'steps_required'],
    ['a step with no id', workflow({ steps: [{ id: 'auth' }, {}] }), 'step_id_required'],
    ['a step declared twice', workflow({ steps: [{ id: 'auth' }, { id: 'x' }, { id: 'x' }] }), 'duplicate_step'],
    ['an undocumented step key', workflow({ steps: [{ id: 'auth' }, { id: 'x', note: 1 }] }), 'unknown_step_field'],
    ['a dependency on nothing', workflow({ steps: [{ id: 'auth' }, { id: 'x', depends: ['ghost'] }] }), 'unknown_dependency'],
    ['a step depending on itself', workflow({ steps: [{ id: 'auth' }, { id: 'x', depends: ['x'] }] }), 'self_dependency'],
    [
      'a dependency cycle',
      workflow({
        steps: [{ id: 'auth' }, { id: 'x', depends: ['y'] }, { id: 'y', depends: ['x'] }],
        target: { id: 't', requires: [] }
      }),
      'dependency_cycle'
    ],
    ['no authentication step', workflow({ auth: undefined }), 'auth_step_required'],
    ['an authentication step the plan lacks', workflow({ auth: 'login' }), 'unknown_auth_step'],
    [
      'an authentication step that depends on work',
      workflow({ steps: [{ id: 'auth', depends: ['x'] }, { id: 'x' }] }),
      'auth_step_dependency'
    ],
    [
      'work that depends on the authentication step',
      workflow({ steps: [{ id: 'auth' }, { id: 'x', depends: ['auth'] }] }),
      'auth_step_dependency'
    ],
    [
      'a non-boolean exclusivity',
      workflow({ steps: [{ id: 'auth' }, { id: 'x', exclusive: 'yes' }] }),
      'invalid_exclusive'
    ],
    ['zero seats', workflow({ steps: [{ id: 'auth' }, { id: 'x', seats: 0 }] }), 'invalid_seats'],
    ['a negative retry budget', workflow({ steps: [{ id: 'auth' }, { id: 'x', retries: -1 }] }), 'invalid_retries'],
    ['a target that requires what it does not declare', workflow({ target: { id: 't', requires: ['ghost'] } }), 'unknown_requires'],
    ['a target that requires the gate', workflow({ target: { id: 't', requires: ['auth'] } }), 'unknown_requires'],
    [
      'a target that requires an optional step',
      workflow({ steps: [{ id: 'auth' }, { id: 'x', optional: true }], target: { id: 't', requires: ['x'] } }),
      'required_optional_step'
    ],
    [
      'a member target covering an undeclared step',
      workflow({
        targets: [
          { id: 't1', steps: ['profile'] },
          { id: 't2', steps: ['slots'] },
          { id: 't3', steps: ['book', 'ghost'] }
        ]
      }),
      'unknown_target_step'
    ],
    [
      'a step covered by two member targets',
      workflow({ targets: [{ id: 't1', steps: ['profile', 'slots', 'book'] }, { id: 't2', steps: ['book'] }] }),
      'duplicate_target_step'
    ],
    [
      'a step no member target covers',
      workflow({ targets: [{ id: 't1', steps: ['profile'] }, { id: 't2', steps: ['slots'] }] }),
      'uncovered_step'
    ]
  ]) {
    const refused = await call(a, 'plan', plan === undefined ? {} : { plan });
    equal(refused.error, expected, `${label} is refused with ${expected}`);
  }

  equal(
    (await call(a, 'plan', { plan: workflow(), extra: true })).error,
    'unknown_event_field',
    'an undocumented key beside the plan is refused by name'
  );
  equal(
    (await dispatcher.dispatch({ type: 'actions', data: { lan: 'organizer', action: 'team', data: { x: 1 } } }, { sessionId: a }))
      .error,
    'unknown_event_field',
    'and a team read carries nothing'
  );


  // A DIFFERENT WORKFLOW IN ANOTHER MAIN SESSION — the proof that no sequence is hardcoded.
  const other = mainSession({ label: 'Other', count: 2 });
  const otherPlan = {
    id: 'PLAN-OTHER',
    auth: 'signin',
    steps: [
      { id: 'signin' },
      { id: 'check', exclusive: false, seats: 2 },
      { id: 'pay', depends: ['check'], retries: 2 }
    ],
    targets: [
      { id: 'inspect', steps: ['check'] },
      { id: 'settle', steps: ['pay'] }
    ],
    target: { id: 'paid', requires: ['pay'] }
  };
  const otherPlanned = await call(other.children[0], 'plan', { plan: otherPlan });
  equal(otherPlanned.ok, true, 'another main session declares a completely different workflow');
  equal(
    otherPlanned.team.steps.map((step) => step.id).join(','),
    'signin,check,pay',
    'whose steps are exactly ITS plan’s — no sequence is assumed anywhere'
  );
  equal(stepOf(otherPlanned.team, 'check').exclusive, false, 'and its concurrency is the plan’s own declaration');
  equal(stepOf(otherPlanned.team, 'check').seats, 2, 'including how many members may hold it');
  equal(otherPlanned.team.target.requires.join(','), 'pay', 'with its own objective');

  const outsiders = await read(other.children[1]);
  equal(outsiders.team.planId, 'PLAN-OTHER', 'a member reads ITS OWN main session’s team');
  equal((await call(other.children[1], 'plan', { plan: workflow() })).error, 'not_coordinator', 'and cannot replace it');

  // ------------------------------------------------------------------ [2] authentication
  section(2, 'the authentication gate: each member, its own execution, no exceptions');

  const beforeAuth = await report(a, { id: 'R-EARLY', step: 'profile', status: 'running' });
  equal(beforeAuth.error, 'not_authenticated', 'ordinary work cannot even be reported before the gate is passed');
  equal(beforeAuth.step, 'auth', 'and the refusal names the gate');

  equal((await auth(a, 'skip')).error, 'auth_not_skippable', 'authentication cannot be skipped');
  equal(
    (await report(a, { id: 'R-FORGED', from: b, step: 'auth', status: 'success' })).error,
    'identity_mismatch',
    'one member cannot claim to have authenticated as another'
  );

  const authA = await auth(a, 'success');
  check(authA.ok === true, 'a member passes its own gate', described(authA));
  equal(authA.auth.authenticated, true, 'and its own authentication is what the answer reports');
  equal(authA.team.ready, false, 'the team is not ready while another participating member has not authenticated');
  equal(memberOf(authA.team, a).authenticated, true, 'the member is authenticated in the team');
  equal(memberOf(authA.team, b).authenticated, false, 'and the sibling is NOT — one success authenticates one member');
  equal(authA.team.auth.authenticated.join(','), a, 'the ledger says exactly who passed');
  equal(authA.team.auth.awaiting.join(','), `${b},${c}`, 'and who is still at the gate');

  const authB = await auth(b, 'success');
  equal(authB.auth.authenticated, true, 'the second member passes its own gate');
  equal(authB.team.ready, false, 'readiness still needs the third');

  const authC = await auth(c, 'success');
  equal(authC.team.ready, true, 'every participating member authenticated — the team is ready');
  equal(authC.team.auth.ok, true, 'and the ledger agrees');

  // A member that FAILED the gate is ineligible, visible, and does not block the rest.
  const failing = mainSession({ label: 'Gate', count: 2 });
  await call(failing.children[0], 'plan', { plan: workflow() });
  const failedAuth = await auth(failing.children[0], 'fail');
  equal(failedAuth.auth.authenticated, false, 'a failed authentication is not a success');
  equal(memberOf(failedAuth.team, failing.children[0]).state, 'failed', 'the member is failed, not skipped');
  equal(failedAuth.team.auth.failed.join(','), failing.children[0], 'and it stays in the accounting');
  equal(
    (await report(failing.children[0], { id: 'R-NOPE', step: 'profile' })).error,
    'not_authenticated',
    'a member that failed the gate may not be given ordinary work'
  );
  await auth(failing.children[1], 'success');
  const afterGate = await read(failing.children[1]);
  check(
    afterGate.team.members.some((member) => member.id === failing.children[0] && member.state === 'failed'),
    'the failed member is still LISTED, never quietly dropped to make the team look ready',
    described(afterGate.team.members)
  );

  // A closed member cannot be given work, and reopening is a NEW run at the gate.
  const closing = mainSession({ label: 'Closing', count: 2 });
  await call(closing.children[0], 'plan', { plan: workflow() });
  asRunning(closing.children[1], false);
  const closedRead = await read(closing.children[0]);
  equal(memberOf(closedRead.team, closing.children[1]).state, 'unavailable', 'a closed member is unavailable');
  asRunning(closing.children[1], true);
  const reopened = await read(closing.children[0]);
  equal(
    memberOf(reopened.team, closing.children[1]).state,
    'authenticating',
    'and a reopened member is handed its gate again: authentication belongs to an execution, and the gate is an assignment'
  );
  check(
    memberOf(reopened.team, closing.children[1]).authAssignment !== null,
    'the reopened member holds a NEW auth assignment',
    described(memberOf(reopened.team, closing.children[1]))
  );


  // ------------------------------------------------------------------ [3] the shared workflow
  section(3, 'one workflow, many members: different targets, and a member that can be re-assigned');

  const team1 = (await read(a)).team;
  equal(memberOf(team1, a).target, 'profile', 'the first authenticated member holds the first eligible target');
  equal(memberOf(team1, b).target, 'slots', 'the second holds a DIFFERENT one — nobody repeats the whole workflow');
  equal(memberOf(team1, c).target, null, 'and the third waits: no eligible work is left');
  equal(memberOf(team1, c).state, 'available', 'a member with nothing to do is available, not finished');
  check(
    team1.assignments.every((assignment) => assignment.steps.length < team1.steps.length - 1),
    'no assignment covers the whole workflow',
    described(team1.assignments)
  );
  equal(team1.target.id, 'objective', 'the TEAM target stays the objective');
  check(
    team1.assignments.every((assignment) => assignment.target !== team1.target.id),
    'and is never handed to a member as a target'
  );
  equal(sentA.length, 2, 'the AUTH assignment and then the member target travelled to the member’s own document');
  equal(sentA[0].action, 'assignment', 'as an organizer assignment');
  equal(sentA[0].data.target, 'auth', 'the first one is the member’s own gate');
  equal(sentA[1].data.assignmentId, team1.assignments.find((one) => one.target === 'profile').id, 'naming the assignment it is');
  equal(sentA[1].data.target, 'profile', 'and the member target it carries');
  equal(sentA[0].context.mainSessionId, first.groupId, 'with the main session that scheduled it');
  equal(sentA[0].context.assignedBy, 'server', 'and the fact that the SERVER assigned it');

  const profileDone = await report(a, { id: 'R-PROFILE', step: 'profile', status: 'success' });
  equal(profileDone.ok, true, 'the member reports its own step done');
  equal(stepOf(profileDone.team, 'profile').state, 'success', 'the shared step is successful');
  equal(profileDone.team.complete, false, 'and the team is NOT complete: a step is not the objective');
  equal(profileDone.assignment, null, 'the member is released from the assignment it finished');
  equal(memberOf(profileDone.team, a).state, 'completed', 'and it is recorded as having completed it');

  const slotsDone = await report(b, { id: 'R-SLOTS', step: 'slots', status: 'success' });
  equal(stepOf(slotsDone.team, 'slots').state, 'success', 'the other branch succeeds too');
  const bookHolder = memberOf(slotsDone.team, a).target === 'book' ? a : b;
  equal(memberOf(slotsDone.team, bookHolder).target, 'book', 'the dependent step is assigned as soon as its deps succeed');
  equal(bookHolder, a, 'and the member that finished its first target received the NEXT one');
  equal(
    first.deliveryOf(a).filter((entry) => entry.action === 'assignment').length,
    3,
    'that member received its gate, its first target and then the NEXT one'
  );
  equal(slotsDone.team.complete, false, 'the queue not being empty is not a completion either');

  const booked = await report(bookHolder, { id: 'R-BOOK', step: 'book', status: 'success' });
  equal(booked.team.state, 'completed', 'the objective’s last required step completes the team');
  equal(booked.team.complete, true, 'and it says so');
  equal(booked.team.progress.success, 3, 'with the shared progress counted');


  // ------------------------------------------------------------------ [4] scheduling
  section(4, 'the server schedules: dependencies, exclusivity, seats and availability');

  // Dependencies: a step that depends on an unfinished one is never eligible.
  const dependent = mainSession({ label: 'Dep', count: 2 });
  await call(dependent.children[0], 'plan', {
    plan: { id: 'P-DEP', auth: 'auth', steps: [{ id: 'auth' }, { id: 'one' }, { id: 'two', depends: ['one'] }] }
  });
  await auth(dependent.children[0]);
  await auth(dependent.children[1]);
  const depStart = await read(dependent.children[0]);
  equal(memberOf(depStart.team, dependent.children[0]).target, 'one', 'the first step is eligible');
  equal(memberOf(depStart.team, dependent.children[1]).target, null, 'its dependent is not');
  equal(depStart.team.waiting, 'assignment', 'and the team says the wait is the work that is out');
  equal(depStart.team.complete, false, 'waiting is not completion');

  // Exclusivity: an exclusive target is never given twice.
  const exclusive = mainSession({ label: 'Exclusive', count: 3 });
  await call(exclusive.children[0], 'plan', {
    plan: { id: 'P-EX', auth: 'auth', steps: [{ id: 'auth' }, { id: 'only' }] }
  });
  for (const child of exclusive.children) await auth(child);
  const exclusiveTeam = (await read(exclusive.children[0])).team;
  const holders = exclusiveTeam.members.filter((member) => member.target === 'only');
  equal(holders.length, 1, 'exclusive work is held by exactly one member');
  equal(exclusiveTeam.members.filter((member) => member.state === 'available').length, 2, 'the others stay available');

  // Parallelism exists only where the plan declares it, and only up to its seats.
  const parallel = mainSession({ label: 'Parallel', count: 4 });
  await call(parallel.children[0], 'plan', {
    plan: {
      id: 'P-PAR',
      auth: 'auth',
      steps: [{ id: 'auth' }, { id: 'sweep', exclusive: false, seats: 2 }, { id: 'after', depends: ['sweep'] }]
    }
  });
  for (const child of parallel.children) await auth(child);
  const parallelTeam = (await read(parallel.children[0])).team;
  equal(
    parallelTeam.members.filter((member) => member.target === 'sweep').length,
    2,
    'a parallel step is given to as many members as its seats allow, and no more'
  );
  equal(parallelTeam.members.filter((member) => member.state === 'available').length, 2, 'the rest wait');

  // The FIRST success decides a parallel step, and the other copy is released — not failed, superseded.
  const parallelOwners = parallelTeam.members.filter((member) => member.target === 'sweep').map((member) => member.id);
  const sweepDone = await report(parallelOwners[0], { id: 'R-SWEEP-1', step: 'sweep', status: 'success' });
  equal(stepOf(sweepDone.team, 'sweep').state, 'success', 'the parallel step is decided by its first success');
  check(
    sweepDone.team.assignments.some(
      (assignment) => assignment.member === parallelOwners[1] && assignment.reason === 'superseded'
    ),
    'and the member that still held a copy is released as superseded, never failed',
    described(sweepDone.team.assignments)
  );
  equal(
    memberOf(sweepDone.team, parallelOwners[1]).state,
    'available',
    'so that member is free again rather than stuck on a step somebody else finished'
  );

  // A member that is unavailable is never scheduled, and its work moves on.
  const moving = mainSession({ label: 'Moving', count: 2 });
  await call(moving.children[0], 'plan', {
    plan: { id: 'P-MOVE', auth: 'auth', steps: [{ id: 'auth' }, { id: 'work' }] }
  });
  await auth(moving.children[0]);
  await auth(moving.children[1]);
  const held = (await read(moving.children[0])).team;
  const owner = held.members.find((member) => member.target === 'work');
  check(owner !== null && owner !== undefined, 'the work is assigned to one member', described(held.members));
  asRunning(owner.id, false);
  const survivor = owner.id === moving.children[0] ? moving.children[1] : moving.children[0];
  const reconciled = await read(survivor);
  equal(stepOf(reconciled.team, 'work').state, 'assigned', 'the released step is re-assigned to the other member');
  check(
    reconciled.team.assignments.some((assignment) => assignment.state === 'released' && assignment.reason === 'unavailable'),
    'while the lost assignment is recorded as released, never silently duplicated'
  );
  equal(memberOf(reconciled.team, owner.id).state, 'unavailable', 'and the member that closed is unavailable');


  // ------------------------------------------------------------------ [5] completion
  section(5, 'only the objective completes the team — not a step, a member, or a quiet queue');

  const finished = mainSession({ label: 'Finish', count: 2 });
  await call(finished.children[0], 'plan', {
    plan: { id: 'P-FIN', auth: 'auth', steps: [{ id: 'auth' }, { id: 'a' }, { id: 'b', depends: ['a'] }] }
  });
  const gateOnly = await auth(finished.children[0]);
  equal(gateOnly.team.ready, false, 'readiness needs EVERY participating member at the gate');
  await auth(finished.children[1]);
  const readyTeam = (await read(finished.children[0])).team;
  equal(readyTeam.ready, true, 'every member authenticated — the team is ready');
  equal(readyTeam.complete, false, 'and readiness is NOT completion');

  const stepA = await report(finished.children[0], { id: 'R-A', step: 'a', status: 'success' });
  equal(stepA.team.complete, false, 'a successful step does not complete the team');

  const skipped = await report(finished.children[0], { id: 'R-B-SKIP', step: 'b', status: 'skip' });
  equal(stepOf(skipped.team, 'b').state, 'skip', 'a deliberate skip is terminal for the step');
  equal(skipped.team.state, 'blocked', 'and an objective that can never be reached is BLOCKED');
  equal(skipped.team.complete, false, 'never completed by omission');
  equal(skipped.team.failed, false, 'and not a failure either — it is a different terminal state');

  // A permanent failure is `failed`; a retryable one is not.
  const failingAgain = mainSession({ label: 'Fail', count: 1 });
  await call(failingAgain.children[0], 'plan', {
    plan: { id: 'P-FAIL', auth: 'auth', steps: [{ id: 'auth' }, { id: 'pay', retries: 1 }] }
  });
  await auth(failingAgain.children[0]);
  const attemptOne = await report(failingAgain.children[0], { id: 'R-F1', step: 'pay', status: 'fail' });
  equal(attemptOne.error, undefined, 'a failed attempt is accepted as what it is');
  const attempts = attemptOne.team.assignments.filter((assignment) => assignment.target === 'pay');
  check(
    attempts.some((assignment) => assignment.state === 'failed'),
    'the failed attempt is recorded as failed',
    described(attempts)
  );
  check(
    attempts.some((assignment) => assignment.state === 'assigned' || assignment.state === 'working'),
    'and a NEW attempt was opened for the retry it is entitled to'
  );
  equal(stepOf(attemptOne.team, 'pay').failures, 1, 'the attempt is counted');
  equal(attemptOne.team.failed, false, 'the team is not failed by a retryable attempt');
  equal(memberOf(attemptOne.team, failingAgain.children[0]).target, 'pay', 'the member is given the retry');

  const attemptTwo = await report(failingAgain.children[0], { id: 'R-F2', step: 'pay', status: 'fail' });
  /**
   * NO RETRY BUDGET ENDS A RECOVERABLE STEP ANY MORE (§the retry policy): a second failure keeps the SAME step, with
   * its identity and its history, and the server paces the next attempt instead of burying it. What used to be
   * `fail` after `retries` is now `pending` + `retryAt` — the step a person can still recover, and the one thing that
   * would stop it is a failure that names a HUMAN.
   */
  equal(stepOf(attemptTwo.team, 'pay').failures, 2, 'the second failure is counted, and the step is kept');
  check(
    ['pending', 'assigned', 'working', 'running'].includes(stepOf(attemptTwo.team, 'pay').state),
    'the step stays in the workflow instead of becoming terminal',
    described(stepOf(attemptTwo.team, 'pay'))
  );
  equal(attemptTwo.team.failed, false, 'and the objective is never failed by a recoverable one');
  equal(attemptTwo.team.complete, false, 'a failure is never read as a completion');

  // A DEPENDENCY IS ONLY HELD BACK BY A STEP THAT CAN NEVER SUCCEED. A recoverable failure is retried, so the step
  // behind it WAITS (it is not blocked, because the prerequisite may still succeed); a step that needs a PERSON, or
  // one that was skipped, is the thing that blocks the steps behind it.
  const impossible = mainSession({ label: 'Impossible', count: 1 });
  await call(impossible.children[0], 'plan', {
    plan: {
      id: 'P-IMP',
      auth: 'auth',
      steps: [{ id: 'auth' }, { id: 'root' }, { id: 'leaf', depends: ['root'] }]
    }
  });
  await auth(impossible.children[0]);
  const broken = await report(impossible.children[0], { id: 'R-ROOT', step: 'root', status: 'fail' });
  check(
    ['pending', 'assigned', 'working', 'running'].includes(stepOf(broken.team, 'root').state),
    'a recoverable prerequisite keeps its place in the workflow',
    described(stepOf(broken.team, 'root'))
  );
  equal(stepOf(broken.team, 'leaf').state, 'pending', 'so the step behind it waits rather than being blocked');
  equal(broken.team.failed, false, 'and the objective is not failed by a retry in flight');
  equal(broken.team.complete, false, 'still never a completion');

  // ...and the same step, needing a human, is what really blocks the workflow behind it.
  const needsHuman = await report(impossible.children[0], {
    id: 'R-ROOT-HUMAN',
    step: 'root',
    status: 'fail',
    needs: 'user'
  });
  equal(stepOf(needsHuman.team, 'root').state, 'blocked', 'a step that needs a person HOLDS its place');
  equal(stepOf(needsHuman.team, 'root').needs, 'user', 'and says what it is waiting for');
  equal(needsHuman.team.state, 'action_required', 'the team reports that a person must act — not a failure');
  equal(stepOf(needsHuman.team, 'leaf').state, 'blocked', 'the step behind it cannot run, and is blocked');
  equal(needsHuman.team.complete, false, 'and it is never a completion');


  // ------------------------------------------------------------------ [6] reliability
  section(6, 'duplicates, order, executions, retries and departures');

  const dup = mainSession({ label: 'Dup', count: 1 });
  await call(dup.children[0], 'plan', {
    plan: { id: 'P-DUP', auth: 'auth', steps: [{ id: 'auth' }, { id: 'job', retries: 3 }] }
  });
  await auth(dup.children[0]);
  const firstFail = await report(dup.children[0], { id: 'R-DUP', step: 'job', status: 'fail' });
  equal(stepOf(firstFail.team, 'job').failures, 1, 'the first failure is counted');
  const repeatFail = await report(dup.children[0], { id: 'R-DUP', step: 'job', status: 'fail' });
  equal(repeatFail.duplicate, true, 'the same report id again is a duplicate');
  equal(stepOf(repeatFail.team, 'job').failures, 1, 'and it does NOT spend a second retry budget');

  const successJob = await report(dup.children[0], { id: 'R-JOB-OK', step: 'job', status: 'success' });
  equal(stepOf(successJob.team, 'job').state, 'success', 'the retry succeeds');
  const late = await report(dup.children[0], { id: 'R-JOB-LATE', step: 'job', status: 'running' });
  equal(late.error, 'assignment_closed', 'a report about a closed attempt is refused by name, not applied');
  equal((await report(dup.children[0], { id: 'R-NONE', step: 'ghost' })).error, 'no_assignment', 'a step no assignment covers is refused');

  // Out of order INSIDE one attempt is stale, and never reopens a decided step. A member target with TWO steps
  // keeps the attempt open after the first one is decided — which is exactly the case this rule is for.
  const order = mainSession({ label: 'Order', count: 1 });
  await call(order.children[0], 'plan', {
    plan: {
      id: 'P-ORDER',
      auth: 'auth',
      steps: [{ id: 'auth' }, { id: 'first' }, { id: 'second' }],
      targets: [{ id: 'pair', steps: ['first', 'second'] }],
      target: { id: 'both', requires: ['first', 'second'] }
    }
  });
  await auth(order.children[0]);
  const firstOfPair = await report(order.children[0], { id: 'R-O1', step: 'first', status: 'success' });
  equal(stepOf(firstOfPair.team, 'first').state, 'success', 'the first step of the member target is done');
  equal(memberOf(firstOfPair.team, order.children[0]).target, 'pair', 'and the member still holds the same target');
  const race = await report(order.children[0], { id: 'R-O2', step: 'first', status: 'running' });
  equal(race.ok, true, 'the late arrival is accepted and recorded');
  equal(race.stale, true, 'but it is reported as stale');
  equal(stepOf(race.team, 'first').state, 'success', 'and it does not reopen a step this attempt already decided');
  const secondOfPair = await report(order.children[0], { id: 'R-O3', step: 'second', status: 'success' });
  equal(secondOfPair.team.state, 'completed', 'the last step of the target finishes the objective');

  // A retry is a NEW attempt: its `running` is not stale (the reason attempts are scoped in the ledger).
  const retrier = mainSession({ label: 'Retry', count: 1 });
  await call(retrier.children[0], 'plan', {
    plan: { id: 'P-RETRY', auth: 'auth', steps: [{ id: 'auth' }, { id: 'task', retries: 1 }] }
  });
  await auth(retrier.children[0]);
  await report(retrier.children[0], { id: 'R-T1', step: 'task', status: 'fail' });
  const retryRunning = await report(retrier.children[0], { id: 'R-T2', step: 'task', status: 'running' });
  equal(retryRunning.ok, true, 'the retry attempt may report that it is running');
  equal(retryRunning.stale, false, 'and it is NOT stale merely because an earlier attempt failed');
  equal(stepOf(retryRunning.team, 'task').state, 'running', 'the retry’s state is the shared state now');

  // A report from a NEW execution is a new run: the old authentication is void.
  const executions = mainSession({ label: 'Exec', count: 1 });
  await call(executions.children[0], 'plan', {
    plan: { id: 'P-EXEC', auth: 'auth', steps: [{ id: 'auth' }, { id: 'work' }] }
  });
  const oldRun = await call(executions.children[0], 'report', { id: 'R-OLD', from: executions.children[0], step: 'auth', status: 'success', target: 'success' }, { executionId: 'EXEC-OLD' });
  equal(oldRun.auth.authenticated, true, 'the first execution authenticated');
  const stale = await report(
    executions.children[0],
    { id: 'R-STALE', step: 'work', status: 'running' },
    { executionId: 'EXEC-NEW' }
  );
  equal(stale.error, 'not_authenticated', 'a report from the next execution cannot use the previous one’s gate');
  const reauthed = await report(
    executions.children[0],
    { id: 'R-REAUTH', step: 'auth', status: 'success' },
    { executionId: 'EXEC-NEW' }
  );
  equal(reauthed.auth.authenticated, true, 'while that execution can authenticate itself');
  equal(reauthed.auth.executionId, 'EXEC-NEW', 'and the gate now belongs to the new execution');


  // ------------------------------------------------------------------ [6c] departures and isolation
  section('6c', 'departures, cross-team isolation and cleanup');

  // A member that goes away mid-assignment is reconciled, and the team keeps working without it.
  const leaving = mainSession({ label: 'Leaving', count: 2 });
  await call(leaving.children[0], 'plan', {
    plan: { id: 'P-LEAVE', auth: 'auth', steps: [{ id: 'auth' }, { id: 'only' }] }
  });
  await auth(leaving.children[0]);
  await auth(leaving.children[1]);
  const holding = (await read(leaving.children[0])).team;
  const holder = holding.members.find((member) => member.target === 'only');
  check(Boolean(holder), 'one member holds the work before it leaves', described(holding.members));
  const stopped = await app.sessions.stop(holder.id, { reason: 'test-stop', force: true });
  check(stopped.ok === true, 'the session is stopped through the ordinary lifecycle', described(stopped));
  const survivors = await read(holder.id === leaving.children[0] ? leaving.children[1] : leaving.children[0]);
  equal(memberOf(survivors.team, holder.id).state !== 'assigned', true, 'the member is no longer holding an assignment');
  equal(stepOf(survivors.team, 'only').state, 'assigned', 'and the work is held again, by somebody else');

  // Cross-team routing stays refused, and a team has exactly one voice.
  const voice = await call(first.children[0], 'decision', {
    to: other.children[0],
    event: { id: 'D-CROSS', from: first.children[0], step: 'slots', status: 'stopped', target: 'success' }
  });
  equal(voice.error, 'cross_group_routing', 'a coordinator cannot address another main session’s child');
  const notVoice = await call(first.children[1], 'decision', {
    to: first.children[0],
    event: { id: 'D-MUTE', from: first.children[1], step: 'slots', status: 'stopped', target: 'success' }
  });
  equal(notVoice.error, 'not_coordinator', 'and a member that is not the coordinator cannot route a decision at all');
  const coordinator = await call(first.children[0], 'decision', {
    to: first.children[1],
    event: { id: 'D-VOICE', from: first.children[0], step: 'slots', status: 'stopped', target: 'success' }
  });
  equal(coordinator.ok, true, 'while the coordinator still can — the existing action is not broken, just scoped');

  // MAIN-SESSION CLEANUP: the team goes with the parent.
  const doomed = mainSession({ label: 'Doomed', count: 2 });

  // ------------------------------------------------------------------ [7] the facade's answer
  section('6b', 'the payload receives the WHOLE coordination answer — the unwrapping discrepancy, resolved');

  /** A `node:vm` document with a native-looking binding that answers with the value given. */
  function page(answerFor) {
    const requests = [];
    const window = {
      __ifyBridge: (payload) => {
        const message = JSON.parse(String(payload));
        requests.push(message.request);
        Promise.resolve(answerFor(message.request)).then((answer) => {
          if (typeof window.__ifyDeliver === 'function') window.__ifyDeliver('RSP', 'response', { id: message.id, answer });
        });
        return undefined;
      }
    };
    const context = {
      window,
      location: { href: 'https://example.test/start' },
      history: { pushState() {}, replaceState() {} },
      document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: {} },
      addEventListener() {},
      setTimeout,
      clearTimeout,
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      Event: class {
        constructor(type) {
          this.type = type;
        }
      },
      Promise,
      JSON,
      Math,
      Date,
      RegExp,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Error,
      Proxy,
      Set,
      Map
    };
    window.history = context.history;
    window.document = context.document;
    window.location = context.location;
    context.globalThis = context;
    context.self = window;

    const installed = vm.runInNewContext(
      '(' +
        facadeBootstrap.toString() +
        ')(' +
        JSON.stringify({ sessionId: 'SESSION-PAGE', token: 'tok', timeoutMs: 2000, events: [{ type: 'actions' }] }) +
        ')',
      context
    );
    return { context, window, requests, installed };
  }

  const coordinatorAnswer = {
    ok: true,
    mainSessionId: 'GROUP-ANSWER',
    childId: 'SESSION-PAGE',
    event: { id: 'R-1', from: 'SESSION-PAGE', step: 'auth', status: 'success', target: 'success' },
    accepted: true,
    duplicate: false,
    stale: false,
    position: 7,
    step: { status: 'success', target: 'success', position: 7 },
    previous: null,
    children: [{ id: 'SESSION-PAGE', label: 'Main-1', state: 'OPEN' }],
    auth: { step: 'auth', required: true, authenticated: true, state: 'available', executionId: 'EXEC-1', at: null },
    assignment: { id: 'ASG-0002', target: 'profile', steps: ['profile'], member: 'SESSION-PAGE', attempt: 1, state: 'assigned', reason: null, at: null },
    team: { mainSessionId: 'GROUP-ANSWER', planId: 'PLAN-1', state: 'running', ready: true, complete: false }
  };

  const local = page(() => ({ ok: true, data: coordinatorAnswer }));
  equal(local.installed.ok, true, 'the facade installs in the document');
  const localAnswer = await local.window.IFY.events.emit('actions', {
    lan: 'organizer',
    action: 'report',
    data: { id: 'R-1', from: 'SESSION-PAGE', step: 'auth', status: 'success', target: 'success' }
  });
  equal(local.requests[0]?.use, 'event.send', 'the report travelled as the ordinary `actions` event');
  equal(localAnswer.mainSessionId, 'GROUP-ANSWER', 'and the answer arrived WHOLE: the coordination metadata survived');
  equal(localAnswer.position, 7, 'including the arrival position');
  equal(localAnswer.children.length, 1, 'and the roster');
  equal(localAnswer.team.planId, 'PLAN-1', 'and the team view');
  equal(localAnswer.assignment.target, 'profile', 'and the member’s assignment');
  equal(localAnswer.event.id, 'R-1', 'with the five-field event still there as ONE field of it');

  const forwarded = page(() => ({
    ok: true,
    data: {
      ok: true,
      type: 'actions',
      delivery: 'both',
      dispatched: true,
      forwarded: true,
      local: { ok: true },
      server: { ok: true, event: { id: 'EVNT-AB-1' } },
      event: { id: 'EVNT-AB-1' }
    }
  }));
  const forwardedAnswer = await forwarded.window.IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: {} });
  equal(forwardedAnswer.id, 'EVNT-AB-1', 'a FORWARDED event still resolves to the main server’s own `event`');
  equal(forwardedAnswer.delivery, undefined, 'and not to the dispatcher wrapper');

  const serverOnly = page(() => ({
    ok: true,
    data: { ok: true, delivery: 'server', event: { id: 'EVNT-CD-2' }, session: 'S', payload: 'p@1' }
  }));
  const serverAnswer = await serverOnly.window.IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: {} });
  equal(serverAnswer.id, 'EVNT-CD-2', 'a `server` delivery keeps its established answer too');

  await call(doomed.children[0], 'plan', { plan: workflow({ id: 'P-DOOMED' }) });
  equal((await read(doomed.children[0])).team.planId, 'P-DOOMED', 'the team exists');
  const removed = [];
  for (const child of doomed.children) removed.push(await app.sessions.remove(child));
  equal(removed.every((entry) => entry.ok === true), true, 'every child is removed through the ordinary lifecycle');
  equal(store.getGroup(doomed.groupId), null, 'and the main session’s row goes with its last child');

  const afterCleanup = mainSession({ label: 'After', count: 1 });
  const fresh = await read(afterCleanup.children[0]);
  equal(fresh.ok, true, 'a member of a NEW main session is still answered');
  equal(fresh.team, null, 'with no team at all — nothing leaks from the deleted one');

  // A group that never declared a plan is not a team, and says so without failing.
  const plain = mainSession({ label: 'Plain', count: 2 });
  const plainRead = await read(plain.children[0]);
  check(plainRead.ok === true && plainRead.team === null, 'a group with no plan reads `team: null`');
  equal(plainRead.auth, null, 'and no authentication it never asked for');
  equal(plainRead.assignment, null, 'and no assignment');

  // A member that LEAVES stays in the authentication accounting — pinned on the state machine itself, so the
  // rule cannot regress with a manager detail.
  const strayPlan = teamModule.normalizePlan(workflow()).plan;
  const stray = teamModule.createTeam({ mainSessionId: 'GROUP-STRAY', coordinatorId: 'SESSION-S1', plan: strayPlan, at: null });
  teamModule.syncMembers(stray, [
    { id: 'SESSION-S1', open: true },
    { id: 'SESSION-S2', open: true }
  ]);
  teamModule.authenticate(stray, 'SESSION-S1', { status: 'success', executionId: 'EXEC-1' });
  teamModule.syncMembers(stray, [{ id: 'SESSION-S1', open: true }]);
  const strayView = teamModule.teamView(stray, {});
  check(
    strayView.auth.members.some((member) => member.id === 'SESSION-S2' && member.state === 'removed'),
    'a removed member is still listed in the authentication accounting',
    described(strayView.auth)
  );
  equal(strayView.auth.authenticated.join(','), 'SESSION-S1', 'and the ledger still says exactly who passed');
  equal(strayView.ready, true, 'while readiness counts only the members that are still there');

  // ------------------------------------------------------------------ [7] compatibility
  section(7, 'a group without a plan is exactly the group it was, and the other classes are untouched');

  const legacy = mainSession({ label: 'Legacy', count: 2 });
  const [one, two] = legacy.children;

  const legacyReport = await report(one, { id: 'L-1', step: 'login', status: 'running' });
  equal(legacyReport.ok, true, 'a report is recorded exactly as before');
  equal(legacyReport.position, 1, 'with the same arrival counter');
  equal(legacyReport.team, null, 'and an explicit `team: null` — no coordination was invented for it');
  equal(legacyReport.auth, null, 'no authentication state');
  equal(legacyReport.assignment, null, 'no assignment');
  equal(legacyReport.children.length, 2, 'and the roster it always had');

  const legacyTerminal = await report(one, { id: 'L-2', step: 'login', status: 'fail' });
  equal(legacyTerminal.step.status, 'fail', 'the step state is what it always was');
  const legacyLate = await report(one, { id: 'L-3', step: 'login', status: 'running' });
  equal(legacyLate.stale, true, 'the sticky-terminal rule still applies, unscoped');
  equal(legacyLate.step.status, 'fail', 'and a stale running still never resurrects it');

  const legacyDecision = await call(one, 'decision', {
    to: two,
    correlates: 'L-2',
    event: { id: 'L-D1', from: one, step: 'login', status: 'stopped', target: 'success' }
  });
  check(legacyDecision.ok === true, 'a member still routes a decision to a sibling', described(legacyDecision));
  equal(legacyDecision.delivered, true, 'and it is delivered');
  equal(legacyDecision.correlates, 'L-2', 'with its correlation intact');

  const rendered = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'ui', action: 'render', data: { id: 'team_button', label: 'Report' } } },
    { sessionId: one, executionId: 'EXEC-1' }
  );
  check(rendered.ok === true, '`ui / render` still registers a button on the session', described(rendered));
  equal(app.sessions.get(one).actions().at(-1)?.id, 'team_button', 'on the TRUSTED session’s own card');

  const rotation = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: { reason: 'team-check' } } },
    { sessionId: one }
  );
  check(rotation.ok !== true, '`proxy / rotation` still answers from the proxy component', described(rotation));
  check(
    ['unknown_action', 'unknown_action_class'].includes(rotation.error) === false,
    'and it is a rotation refusal, never a routing one'
  );

  // The team module's own vocabulary is exported, so the contract and the code cannot drift silently.
  // `action_required` sits between `waiting` and the terminal states: a step a PERSON must move, which is neither a
  // failure nor a completion, and is the state that made a recoverable stall look frozen.
  equal(
    teamModule.TEAM_STATES.join(','),
    'planned,awaiting_auth,running,waiting,action_required,blocked,failed,completed',
    'the team states are one list'
  );
  equal(
    teamModule.ASSIGNMENT_STATES.join(','),
    'assigned,working,completed,failed,stopped,released',
    'and so are an assignment’s states'
  );
  check(teamModule.MEMBER_STATES.includes('awaiting_auth'), 'a member’s states include waiting for authentication');
  check(teamModule.STEP_STATES.includes('blocked'), 'and a step can be blocked');
  // ------------------------------------------------------------------ [8] the workflow graph
  section(8, 'the whole declared workflow: chained targets, branches, and an objective derived from the graph');

  /**
   * THE OBJECTIVE IS THE GRAPH'S, not an array's and not a hardcoded name. Each shape below differs only in its
   * `depends`, and the objective follows it with no code change anywhere — which is the whole point of deriving it:
   * a payload that grows a step must not need someone to redefine "the target".
   */
  const objectiveOf = (steps, auth = 'auth') => teamModule.objectiveOf({ auth, steps }).join(',');
  equal(objectiveOf([{ id: 'auth' }, { id: 'a' }, { id: 'b', depends: ['a'] }, { id: 'c', depends: ['b'] }]), 'c', 'linear A → B → C: the objective is the one end, C');
  equal(objectiveOf([{ id: 'auth' }, { id: 'a' }, { id: 'b', depends: ['a'] }, { id: 'c', depends: ['b'] }, { id: 'd', depends: ['c'] }]), 'd', 'extended to D: the objective MOVES to D on its own');
  equal(objectiveOf([{ id: 'auth' }, { id: 'a' }, { id: 'b', depends: ['a'] }, { id: 'c', depends: ['a'] }, { id: 'left', depends: ['b'] }, { id: 'right', depends: ['c'] }]), 'left,right', 'branching: ONE END PER REQUIRED BRANCH');
  equal(objectiveOf([{ id: 'auth' }, { id: 'a' }, { id: 'photo', depends: ['a'], optional: true }, { id: 'otp', depends: ['photo'], optional: true }]), 'a', 'an optional tail is NOT an objective — it may be skipped');
  equal(objectiveOf([{ id: 'auth' }, { id: 'x', optional: true }]), '', 'a plan that requires nothing declares no required end');

  /**
   * THE REAL PAYLOAD'S SHAPE — `Steps.plan()`'s two chained targets and its optional tail, through the real
   * scheduler. This is the defect the phase was opened for: `apply = [app, guard]` and `bookit = [slots, book,
   * photo, otp]` are CHAINS, so a target whose EVERY step must be ready is never ready at all — and after their AUTH
   * assignments the members waited on `dependency` with a whole workflow in front of them.
   */
  const chained = () => ({
    id: 'PLAN-CHAIN',
    auth: 'auth',
    steps: [
      { id: 'auth' },
      { id: 'app' },
      { id: 'guard', depends: ['app'] },
      { id: 'slots', depends: ['guard'], retries: 1 },
      { id: 'book', depends: ['slots'] },
      { id: 'photo', depends: ['book'], optional: true },
      { id: 'otp', depends: ['photo'], optional: true }
    ],
    targets: [
      { id: 'apply', steps: ['app', 'guard'] },
      { id: 'bookit', steps: ['slots', 'book', 'photo', 'otp'] }
    ],
    /** NO `requires`: the server derives the objective from the dependencies (BOOK), which is the point. */
    target: { id: 'booked' }
  });

  const openFor = (view, target) =>
    (view?.team?.assignments ?? []).find(
      (one) => one.target === target && ['assigned', 'working'].includes(one.state)
    ) ?? null;
  const holderOf = (view, target) => openFor(view, target)?.member ?? null;

  const chainRun = mainSession({ label: 'Chain', count: 2 });
  const [c1, c2] = chainRun.children;
  const chainPlan = await call(c1, 'plan', { plan: chained() });
  equal(chainPlan.ok, true, 'the chained workflow is accepted as declared', described(chainPlan));
  equal(chainPlan.team.target.requires.join(','), 'book', 'its objective is DERIVED: BOOK is the only required end');
  await auth(c1);
  await auth(c2);

  const afterChainGate = await read(c1);
  equal(afterChainGate.team.state, 'running', 'after both gates the team RUNS — it does not stall at its gate');
  equal(afterChainGate.team.waiting, 'assignment', 'and it waits on the assignment it gave out, never on a dependency');
  const applyWork = openFor(afterChainGate, 'apply');
  check(applyWork !== null, 'the first chained target is assigned', described(afterChainGate.team.assignments));
  equal(applyWork?.steps.join(','), 'app,guard', 'carrying BOTH of its steps, in dependency order');
  equal(holderOf(afterChainGate, 'apply'), c1, 'to the first idle member');
  const applyEnvelope = chainRun.deliveryOf(c1).find((envelope) => envelope.data?.target === 'apply');
  equal(applyEnvelope?.data?.steps.join(','), 'app,guard', 'and the delivery names both steps, as one responsibility');
  equal(openFor(afterChainGate, 'bookit'), null, 'the target behind the chain is not handed out early');

  const appDone = await report(c1, { id: 'CH-APP', step: 'app', status: 'success' });
  equal(stepOf(appDone.team, 'app').state, 'success', 'the first step of the chain succeeds');
  equal(memberOf(appDone.team, c1).target, 'apply', 'and the member KEEPS its target for the second step');
  equal(openFor(appDone, 'bookit'), null, 'while the next target still waits for the chain to finish');

  const guardDone = await report(c1, { id: 'CH-GUARD', step: 'guard', status: 'success' });
  const bookWork = openFor(guardDone, 'bookit');
  check(bookWork !== null, 'the workflow CONTINUES — no new session, no restart, no second plan', described(guardDone.team.assignments));
  equal(bookWork?.steps.join(','), 'slots,book,photo,otp', 'the next chain goes out whole and in dependency order');
  equal(holderOf(guardDone, 'bookit'), c1, 'and it is ALREADY in the hands of the member that just finished — not after a pause');
  equal(memberOf(guardDone.team, c1).assignment, bookWork?.id, 'so the member never stands idle between two targets');
  equal(guardDone.team.state, 'running', 'and the team is working, not waiting');

  /** The plan declares both targets exclusive, so ONE member works them in order — an idle member is not a skip. */
  const gated = await read(c2);
  equal(memberOf(gated.team, c2).assignment, null, 'the other member is idle because both targets are exclusive');
  equal(gated.team.complete, false, 'an idle member is never a completion');
  equal(stepOf(gated.team, 'book').state, 'assigned', 'with the objective still ahead of the team');
  check(
    (gated.team.progress?.success ?? 0) < (gated.team.progress?.total ?? 0),
    'and the surface reports work outstanding',
    JSON.stringify(gated.team.progress)
  );

  const chainSlots = await report(c1, { id: 'CH-SLOTS', step: 'slots', status: 'success' });
  equal(stepOf(chainSlots.team, 'slots').state, 'success', 'the first step of the booking chain succeeds');
  equal(chainSlots.team.complete, false, 'and the objective is still not reached');
  const bookDone = await report(c1, { id: 'CH-BOOK', step: 'book', status: 'success' });
  equal(stepOf(bookDone.team, 'book').state, 'success', 'the required end succeeds');
  equal(bookDone.team.state, 'completed', 'so the team is COMPLETED — the objective is BOOK, not the last row');
  equal(stepOf(bookDone.team, 'photo').state, 'assigned', 'while the OPTIONAL tail is still ahead of the member');
  check(
    (bookDone.team.progress?.running ?? 0) >= 2 && (bookDone.team.progress?.success ?? 0) === 4,
    'and the surface counts four succeeded and two still running, without calling the team unfinished',
    JSON.stringify(bookDone.team.progress)
  );

  /** The tail of the SAME assignment still runs in the member's document: completion is not a stop signal. */
  const photoDone = await report(c1, { id: 'CH-PHOTO', step: 'photo', status: 'success' });
  equal(photoDone.ok, true, 'the optional step is still reported into the same assignment');
  equal(stepOf(photoDone.team, 'photo').state, 'success', 'and it is recorded');
  const otpDone = await report(c1, { id: 'CH-OTP', step: 'otp', status: 'success' });
  equal(otpDone.ok, true, 'and so is the last optional one');
  equal(otpDone.team.state, 'completed', 'the team stays completed throughout');
  equal(openFor(otpDone, 'bookit'), null, 'and a completed objective is never scheduled again');

  /**
   * A RETRY INSIDE A CHAIN. `slots` fails its first attempt, the plan allows one retry, and the chain is handed out
   * AGAIN — whole, in dependency order, as a new attempt. Nothing about the fix makes a chain un-retryable, and
   * nothing about it turns a retry into a second copy of work that succeeded.
   */
  const retried = mainSession({ label: 'Retry', count: 1 });
  const [r1] = retried.children;
  await call(r1, 'plan', { plan: chained() });
  await auth(r1);
  await report(r1, { id: 'RT-APP', step: 'app', status: 'success' });
  const withChain = await report(r1, { id: 'RT-GUARD', step: 'guard', status: 'success' });
  const chain = openFor(withChain, 'bookit');
  equal(chain?.steps.join(','), 'slots,book,photo,otp', 'the whole booking chain is out');

  const failedSlots = await report(r1, { id: 'RT-SLOTS-FAIL', step: 'slots', status: 'fail' });
  const reissued = openFor(failedSlots, 'bookit');
  check(reissued !== null && reissued.id !== chain?.id, 'a failed step inside the chain is retried by the server', described(failedSlots.team.assignments));
  equal(reissued?.steps.join(','), 'slots,book,photo,otp', 'with the chain intact, in the same order');
  equal(reissued?.attempt, 2, 'and as a NEW attempt');
  equal(stepOf(failedSlots.team, 'slots').failures, 1, 'the failure is counted once');
  equal(memberOf(failedSlots.team, r1).assignment, reissued?.id, 'the member holds the retry itself');

  const retriedOk = await report(r1, { id: 'RT-SLOTS-OK', step: 'slots', status: 'success' });
  equal(stepOf(retriedOk.team, 'slots').state, 'success', 'the retried step succeeds');
  const finishedChain = await report(r1, { id: 'RT-BOOK', step: 'book', status: 'success' });
  equal(finishedChain.team.state, 'completed', 'and the objective completes on the retry');

  /**
   * FAILOVER OF A CHAIN. The member holding the whole chain closes; its steps come back and the OTHER member is
   * given the same chain — never a half of it, never twice at once, and never a stranded assignment.
   */
  const failover = mainSession({ label: 'Failover', count: 2 });
  const [f1, f2] = failover.children;
  await call(f1, 'plan', { plan: chained() });
  await auth(f1);
  await auth(f2);
  const chainOwner = (await read(f2)).team.assignments.find((one) => one.target === 'apply' && one.state === 'assigned');
  equal(chainOwner?.member, f1, 'the chain is with the first member');

  asRunning(f1, false);
  const moved = await read(f2);
  const movedChain = openFor(moved, 'apply');
  equal(movedChain?.member, f2, 'when it closes, the SAME chain goes to the other member');
  equal(movedChain?.steps.join(','), 'app,guard', 'with both of its steps, not half of it');
  equal(moved.team.complete, false, 'and the team is not finished by a member going away');
  check(
    ['running', 'awaiting_auth', 'waiting'].includes(moved.team.state),
    'it stays nonterminal, with the work still in front of it',
    moved.team.state
  );

  /**
   * A BRANCHING WORKFLOW, TWO MEMBERS, BOTH WORKING: `open → left` and `open → right` are independent, so the
   * moment `open` succeeds BOTH are eligible and each goes to its own member — the distribution this phase asks for.
   */
  const branched = mainSession({ label: 'Branch', count: 2 });
  const [b1, b2] = branched.children;
  const branchPlan = await call(b1, 'plan', {
    plan: {
      id: 'PLAN-BRANCH',
      auth: 'auth',
      steps: [
        { id: 'auth' },
        { id: 'open' },
        { id: 'left', depends: ['open'] },
        { id: 'right', depends: ['open'] },
        { id: 'join', depends: ['left', 'right'] }
      ],
      target: { id: 'joined' }
    }
  });
  equal(branchPlan.ok, true, 'a branching workflow is accepted', described(branchPlan));
  equal(branchPlan.team.target.requires.join(','), 'join', 'its objective is the JOIN — one end fed by two branches');
  await auth(b1);
  await auth(b2);

  const opened = await read(b1);
  equal(holderOf(opened, 'open'), b1, 'the shared opening step goes to one member');

  const openDone = await report(b1, { id: 'BR-OPEN', step: 'open', status: 'success' });
  equal(holderOf(openDone, 'left'), b1, 'then one branch goes to the member that opened it');
  equal(holderOf(openDone, 'right'), b2, 'and the OTHER branch to the other member — at the same instant');
  equal(openDone.team.state, 'running', 'so both members hold work, and the team says it is running');

  const rightDone = await report(b2, { id: 'BR-RIGHT', step: 'right', status: 'success' });
  equal(openFor(rightDone, 'join'), null, 'a branch finishing early does not release the join');
  equal(rightDone.team.complete, false, 'and one finished branch is never the objective');
  equal(rightDone.team.waiting, 'assignment', 'the team waits on the branch still running, and says which');

  const leftDone = await report(b1, { id: 'BR-LEFT', step: 'left', status: 'success' });
  check(openFor(leftDone, 'join') !== null, 'with both branches done, the join is assigned', described(leftDone.team.assignments));
  const joined = await report(holderOf(leftDone, 'join'), { id: 'BR-JOIN', step: 'join', status: 'success' });
  equal(joined.team.state, 'completed', 'and the objective completes the team');

  /**
   * THE SAME WORKFLOW, EXTENDED BY ONE STEP — and the objective moves to it. Nothing is renamed and no server code
   * changes: the workflow was extended, so the global target is the new end.
   */
  const extended = mainSession({ label: 'Extended', count: 1 });
  const [x1] = extended.children;
  const extendedPlan = await call(x1, 'plan', {
    plan: {
      id: 'PLAN-EXT',
      auth: 'auth',
      steps: [
        { id: 'auth' },
        { id: 'open' },
        { id: 'left', depends: ['open'] },
        { id: 'right', depends: ['open'] },
        { id: 'join', depends: ['left', 'right'] },
        { id: 'confirm', depends: ['join'] }
      ],
      target: { id: 'joined' }
    }
  });
  equal(extendedPlan.team.target.requires.join(','), 'confirm', 'one new step at the end becomes the objective');
  await auth(x1);
  for (const step of ['open', 'left', 'right', 'join']) {
    await report(x1, { id: `EX-${step}`, step, status: 'success' });
  }
  const beforeConfirm = await read(x1);
  equal(beforeConfirm.team.complete, false, 'the team does NOT complete at the old end any more');
  equal(beforeConfirm.team.state, 'running', 'it runs the new step instead');
  const confirmed = await report(x1, { id: 'EX-CONFIRM', step: 'confirm', status: 'success' });
  equal(confirmed.team.state, 'completed', 'and completes only when the NEW end succeeds');

  /**
   * AN OPTIONAL TAIL IS NOT AN OBJECTIVE: `polish` may be skipped, so the team completes at `ship` and never waits
   * for it — and no assignment is minted for it once the objective is reached.
   */
  const optional = mainSession({ label: 'Optional', count: 1 });
  const [o1] = optional.children;
  const optionalPlan = await call(o1, 'plan', {
    plan: {
      id: 'PLAN-OPT',
      auth: 'auth',
      steps: [
        { id: 'auth' },
        { id: 'ship' },
        { id: 'polish', depends: ['ship'], optional: true }
      ],
      target: { id: 'shipped' }
    }
  });
  equal(optionalPlan.team.target.requires.join(','), 'ship', 'the required end is `ship`; `polish` is optional');
  await auth(o1);
  const shipped = await report(o1, { id: 'OP-SHIP', step: 'ship', status: 'success' });
  equal(shipped.team.state, 'completed', 'so the team completes without the optional step');
  equal(openFor(shipped, 'polish'), null, 'and no assignment is minted for optional work after the objective');

  /**
   * A RECOVERABLE PREREQUISITE KEEPS TRYING — over the objective's CLOSURE, not over the objective alone.
   *
   * `plan` requires `join`; `base` failed and is being retried, so `join` cannot run YET, and the team says exactly
   * that: the step keeps its place, the end behind it waits, and nothing is called failed or completed. (Only a
   * failure that names a person, or a step that can never succeed, makes the objective unreachable — see the
   * `action_required` case above.)
   */
  const doomedTeam = mainSession({ label: 'Doomed', count: 1 });
  const [d1] = doomedTeam.children;
  await call(d1, 'plan', {
    plan: {
      id: 'PLAN-DOOM',
      auth: 'auth',
      steps: [{ id: 'auth' }, { id: 'base' }, { id: 'join', depends: ['base'] }],
      target: { id: 'joined' }
    }
  });
  await auth(d1);
  const doomedFail = await report(d1, { id: 'DM-BASE', step: 'base', status: 'fail' });
  check(
    ['pending', 'assigned', 'working', 'running'].includes(stepOf(doomedFail.team, 'base').state),
    'a recoverable prerequisite is still in the workflow',
    described(stepOf(doomedFail.team, 'base'))
  );
  equal(stepOf(doomedFail.team, 'join').state, 'pending', 'and the end behind it waits for it');
  equal(doomedFail.team.failed, false, 'so the team is not failed by a retry it is still making');
  equal(doomedFail.team.complete, false, 'and it is certainly not completed');

  // ------------------------------------------------------------------ [9] the payload's own workflow
  section(9, 'the payload owns the workflow: every step required, and no step name known to the server');

  /**
   * THE PAYLOAD'S DECLARATION AS IT STANDS — seven steps, NONE of them optional, two chained targets. Nothing below
   * tells the server which step is the objective; it is derived from the graph (§15.1). PHOTO and OTP used to be
   * `optional`, and with them the objective was the booking: this workflow could report `completed` with no photograph
   * and no code, which is the defect this section pins shut.
   */
  const requiredChain = () => ({
    id: 'PLAN-REQUIRED',
    auth: 'auth',
    steps: [
      { id: 'auth' },
      { id: 'app' },
      { id: 'guard', depends: ['app'] },
      { id: 'slots', depends: ['guard'] },
      { id: 'book', depends: ['slots'] },
      { id: 'photo', depends: ['book'] },
      { id: 'otp', depends: ['photo'] }
    ],
    targets: [
      { id: 'apply', steps: ['app', 'guard'] },
      { id: 'bookit', steps: ['slots', 'book', 'photo', 'otp'] }
    ],
    target: { id: 'booked' }
  });

  const full = mainSession({ label: 'Required', count: 1 });
  const [r1x] = full.children;
  const requiredPlan = await call(r1x, 'plan', { plan: requiredChain() });
  equal(
    requiredPlan.team.target.requires.join(','),
    'otp',
    'the objective is the LAST REQUIRED step — nobody told the server which one that is'
  );
  await auth(r1x);
  await report(r1x, { id: 'RQ-APP', step: 'app', status: 'success' });
  const bookedChain = await report(r1x, { id: 'RQ-GUARD', step: 'guard', status: 'success' });
  equal(
    openFor(bookedChain, 'bookit')?.steps.join(','),
    'slots,book,photo,otp',
    'the booking target goes out whole, in dependency order'
  );

  await report(r1x, { id: 'RQ-SLOTS', step: 'slots', status: 'success' });
  const afterBook = await report(r1x, { id: 'RQ-BOOK', step: 'book', status: 'success' });
  equal(afterBook.team.complete, false, 'a successful BOOK does NOT complete the team');
  equal(afterBook.team.state, 'running', 'the team keeps running, because required work is still out');
  equal(stepOf(afterBook.team, 'photo').state, 'assigned', 'and the next required step is still this member’s work');

  const afterPhoto = await report(r1x, { id: 'RQ-PHOTO', step: 'photo', status: 'success' });
  equal(afterPhoto.team.complete, false, 'a successful PHOTO does NOT complete the team either');
  equal(stepOf(afterPhoto.team, 'otp').state, 'assigned', 'OTP is still required, and still out');

  const afterOtp = await report(r1x, { id: 'RQ-OTP', step: 'otp', status: 'success' });
  equal(afterOtp.team.state, 'completed', 'and only the last required step completes it');

  /**
   * A REQUIRED STEP THAT KEEPS FAILING IS NOT CONVERTED INTO ANYTHING ELSE — and it is never a skip, an optional
   * omission, or a completion. It stays the SAME step, in the workflow, waiting for its next attempt; what turns it
   * into a stop is a failure that names a person (`needs: 'user'`), which is the third case below.
   */
  for (const step of ['photo', 'otp']) {
    const failing = mainSession({ label: `Fail-${step}`, count: 1 });
    const [failingChild] = failing.children;
    await call(failingChild, 'plan', {
      plan: {
        id: `PLAN-${step}`,
        auth: 'auth',
        steps: [{ id: 'auth' }, { id: 'base' }, { id: step, depends: ['base'] }],
        target: { id: 'done' }
      }
    });
    await auth(failingChild);
    await report(failingChild, { id: `RF-BASE-${step}`, step: 'base', status: 'success' });
    const failedRun = await report(failingChild, { id: `RF-${step}`, step, status: 'fail' });
    check(
      ['pending', 'assigned', 'working', 'running'].includes(stepOf(failedRun.team, step).state),
      `${step} keeps its place in the workflow after a recoverable failure`,
      described(stepOf(failedRun.team, step))
    );
    equal(failedRun.team.complete, false, `never completed by ${step} failing`);

    const humanRun = await report(failingChild, { id: `RH-${step}`, step, status: 'fail', needs: 'user' });
    equal(stepOf(humanRun.team, step).state, 'blocked', `and a ${step} failure that needs a person stops there`);
    equal(humanRun.team.state, 'action_required', 'with the team waiting for the operator, not failing');
    equal(humanRun.team.complete, false, `still never completed by ${step} failing`);
  }

  /**
   * THE SERVER KNOWS NO STEP NAME. `team.js` is read as text: none of the payload's step ids appears in it, in any
   * case. `auth` is the CONTRACT's own reserved gate (`AUTH_TARGET`), named by the plan itself — not a payload step.
   */
  const teamSource = readFileSync(new URL('../../src/session/team.js', import.meta.url), 'utf8');
  const payloadNames = ['PHOTO', 'OTP', 'BOOK', 'SLOTS', 'APPLICATION', 'GUARD', 'BLSIFY', 'blsify'];
  equal(
    payloadNames.filter((name) => teamSource.includes(name)).join(','),
    '',
    'no payload step name appears in the server’s team module'
  );

} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
} finally {
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows keeps a handle for a moment; the verdict is already decided.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

  equal(plainRead.assignment, null, 'and no assignment');

