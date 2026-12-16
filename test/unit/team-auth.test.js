/**
 * Unit test: THE AUTH ASSIGNMENT LIFECYCLE — authentication as the FIRST TASK the server hands out.
 *
 * WHAT THIS PINS (the phase's server list, case by case):
 *
 *   1. a plan with three members creates THREE independent AUTH assignments — one per member, distinct ids,
 *      each carrying the plan's own `auth` step and the reserved target id;
 *   2. no ordinary task reaches a member before ITS OWN gate is recorded (the scheduler gives none, and an
 *      ordinary report is refused `not_authenticated`);
 *   3. one member's success authenticates nobody else;
 *   4. the success is recorded against the member that reported it, with ITS execution;
 *   5. an authenticated member becomes eligible for ordinary work on the next pass;
 *   6. an unauthenticated one stays ineligible;
 *   7. a failed gate does not unlock anything (and the plan's `retries` decide whether it is retried);
 *   8. a stopped gate does not unlock anything either;
 *   9. a duplicate success report creates no second assignment and moves nothing;
 *  10. the gate is never reassigned after it succeeded;
 *  11. a NEW execution requires fresh authentication, and gets a fresh AUTH assignment to do it with;
 *  12. stop and removal release the gate without deadlocking the scheduler;
 *  13. the answers distinguish pending / assigned / running / success / failed / stopped, and a `skip` is refused.
 *
 * PURE `session/team.js`: no socket, no browser, no database — the scheduler and the gate are the subject, so a
 * failure here is a rule that is wrong, never a transport that was slow.
 *
 * Run with: node test/unit/team-auth.test.js
 */

import {
  AUTH_TARGET,
  applyAuthReport,
  applyWorkReport,
  authAssignmentOf,
  beginExecution,
  createTeam,
  memberOf,
  normalizePlan,
  releaseFor,
  rollbackAssignment,
  schedule,
  syncMembers,
  teamView
} from '../../src/session/team.js';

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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const described = (value) => JSON.stringify(value).slice(0, 240);

/** A plan whose two ordinary steps are independent, so eligibility is never a dependency accident. */
const PLAN = Object.freeze({
  id: 'PLAN-AUTH',
  auth: 'auth',
  steps: [{ id: 'auth' }, { id: 'alpha' }, { id: 'beta' }],
  targets: [
    { id: 'first', steps: ['alpha'] },
    { id: 'second', steps: ['beta'] }
  ],
  target: { id: 'objective', requires: ['alpha', 'beta'] }
});

/** One team with `ids` members, all open, after ONE scheduling pass. */
function teamOf(ids = ['S1', 'S2', 'S3'], over = {}) {
  const parsed = normalizePlan({ ...PLAN, ...over });
  if (parsed.ok !== true) throw new Error(`the plan was refused: ${parsed.error}`);
  const team = createTeam({ mainSessionId: 'GROUP-1', coordinatorId: ids[0], plan: parsed.plan });
  syncMembers(
    team,
    ids.map((id) => ({ id, open: true })),
    { at: null }
  );
  schedule(team);
  return team;
}

const member = (team, id) => teamView(team).members.find((one) => one.id === id) ?? null;
const authOf = (team, id) => authAssignmentOf(team, id);
const view = (team) => teamView(team);
const rowOf = (team, id) => view(team).auth.members.find((row) => row.id === id) ?? null;
let seq = 0;
const authReport = (team, id, status, executionId = null) =>
  applyAuthReport(
    team,
    id,
    { id: `E-${id}-${status}-${(seq += 1)}`, from: id, step: 'auth', status, target: 'success' },
    { executionId }
  );

section(1, 'one plan, three members, THREE independent AUTH assignments');

const team = teamOf();
const gates = ['S1', 'S2', 'S3'].map((id) => authOf(team, id));
check(gates.every(Boolean), 'every member holds its own gate', described(view(team).auth));
equal(new Set(gates.map((one) => one.id)).size, 3, 'the three assignments are DISTINCT');
check(gates.every((one) => one.target === AUTH_TARGET), 'each carries the reserved auth target', described(gates[0]));
check(gates.every((one) => one.steps.length === 1 && one.steps[0] === 'auth'), 'and exactly the plan`s auth step');
check(gates.every((one) => one.auth === true), 'and is marked as the gate, not as shared work');
equal(view(team).assignments.filter((one) => one.target === AUTH_TARGET).length, 3, 'the team lists all three');
equal(view(team).auth.ok, false, 'the team is not ready while nobody has passed');
equal(view(team).state, 'awaiting_auth', 'and says it is waiting at the gate — not "running"');
equal(rowOf(team, 'S1').authState, 'assigned', 'a handed-out gate reads `assigned`');

section(2, 'no ordinary work before that member`s own gate');

equal(member(team, 'S1').target, AUTH_TARGET, 'the first member holds its gate, not a target');
const early = applyWorkReport(team, 'S1', { id: 'R-EARLY', from: 'S1', step: 'alpha', status: 'running', target: 'success' });
equal(early.ok, false, 'an ordinary report before the gate is refused');
equal(early.error, 'not_authenticated', 'by name');
check(
  view(team).assignments.every((one) => one.target === AUTH_TARGET),
  'and no ordinary assignment exists for anybody',
  described(view(team).assignments)
);

section(3, 'one member`s success authenticates nobody else');

const firstPass = authReport(team, 'S1', 'success', 'EXEC-1');
equal(firstPass.ok, true, 'the first member passes its own gate', described(firstPass));
equal(member(team, 'S1').authenticated, true, 'and is recorded as authenticated');
equal(member(team, 'S1').executionId, 'EXEC-1', 'against ITS execution');
equal(member(team, 'S2').authenticated, false, 'the second member is NOT authenticated by it');
equal(member(team, 'S3').authenticated, false, 'nor the third');
equal(rowOf(team, 'S2').authState, 'assigned', 'their gates are still theirs to pass');
equal(view(team).auth.authenticated.join(','), 'S1', 'the ledger names exactly one authenticated member');
check(
  view(team).auth.awaiting.includes('S2') && view(team).auth.awaiting.includes('S3'),
  'and two awaiting',
  described(view(team).auth.awaiting)
);

section(4, 'the authenticated member becomes eligible; the others do not');

schedule(team);
const afterFirst = view(team);
equal(member(team, 'S1').target, 'first', 'the authenticated member was handed ordinary work', described(member(team, 'S1')));
equal(member(team, 'S2').target, AUTH_TARGET, 'the unauthenticated one still holds its gate');
check(
  afterFirst.assignments.filter((one) => one.target !== AUTH_TARGET).length === 1,
  'exactly ONE ordinary assignment exists',
  described(afterFirst.assignments)
);
equal(afterFirst.state, 'running', 'and the team is RUNNING once ordinary work is out (its gate is still open)');
equal(afterFirst.auth.ok, false, 'the gate itself is still not passed by everybody');

section(5, 'a failed gate unlocks nothing, and follows the plan`s retries');

const failing = teamOf();
const failed = authReport(failing, 'S1', 'fail', 'EXEC-1');
equal(failed.ok, true, 'the failure is a fact the server records');
equal(member(failing, 'S1').authenticated, false, 'the member is not authenticated');
equal(member(failing, 'S1').state, 'failed', 'and is marked failed for good (retries default to 0)');
equal(rowOf(failing, 'S2').authState, 'assigned', 'the other members are still at their own gate');
check(
  view(failing).state !== 'completed' && view(failing).state !== 'running',
  'the team neither completed nor started working',
  view(failing).state
);
check(
  view(failing).assignments.every((one) => one.target === AUTH_TARGET),
  'no ordinary work was unlocked by it',
  described(view(failing).assignments)
);
equal(rowOf(failing, 'S1').authState, 'fail', 'the gate reads `fail`');

const retrying = teamOf(['S1', 'S2'], { steps: [{ id: 'auth', retries: 1 }, { id: 'alpha' }, { id: 'beta' }] });
authReport(retrying, 'S1', 'fail', 'EXEC-1');
equal(member(retrying, 'S1').authenticated, false, 'a retryable failure still does not authenticate');
equal(member(retrying, 'S1').state, 'awaiting_auth', 'the member goes back to the gate');
equal(rowOf(retrying, 'S1').authState, 'pending', 'which reads `pending` until the server hands it out again');
schedule(retrying);
const again = authOf(retrying, 'S1');
check(Boolean(again), 'and a NEW gate assignment is created for the retry', described(view(retrying).auth));
equal(again.attempt, 2, 'as the second attempt');

section(6, 'a stopped gate unlocks nothing');

const stopping = teamOf();
const stopped = authReport(stopping, 'S1', 'stopped', 'EXEC-1');
equal(stopped.ok, true, 'the stop is recorded');
equal(member(stopping, 'S1').authenticated, false, 'the member is not authenticated by a stop');
equal(rowOf(stopping, 'S1').authState, 'stopped', 'and the gate reads `stopped`');
check(
  view(stopping).assignments.every((one) => one.target === AUTH_TARGET),
  'no ordinary assignment was unlocked',
  described(view(stopping).assignments)
);

section(7, 'duplicates, "only when assigned", and no reassignment after success');

const duplicating = teamOf(['S1', 'S2']);
const assignment = authOf(duplicating, 'S1');
const count = () => view(duplicating).assignments.length;
const before = count();
const first = authReport(duplicating, 'S1', 'success', 'EXEC-1');
const repeat = authReport(duplicating, 'S1', 'success', 'EXEC-1');
equal(first.ok, true, 'the first success is applied');
equal(repeat.ok, true, 'a repeated success is answered, not refused', described(repeat));
equal(repeat.stale, true, 'as STALE — the attempt it belongs to is over');
equal(member(duplicating, 'S1').authenticated, true, 'and the member stays authenticated');
equal(count(), before, 'no assignment was created by the duplicate');
equal(authOf(duplicating, 'S1'), null, 'and the gate is gone for a member that passed');
schedule(duplicating);
check(authOf(duplicating, 'S1') === null, 'the scheduler never hands the gate out again');
check(
  view(duplicating).assignments.filter((one) => one.member === 'S1' && one.target === AUTH_TARGET).length === 1,
  'exactly one AUTH assignment for that member, ever',
  described(view(duplicating).assignments)
);
equal(assignment.attempt, 1, 'and it was attempt one');

const skipped = teamOf(['S1']);
const refusedSkip = authReport(skipped, 'S1', 'skip');
equal(refusedSkip.ok, false, 'a `skip` on the gate is refused');
equal(refusedSkip.error, 'auth_not_skippable', 'by name');
equal(member(skipped, 'S1').authenticated, false, 'and nothing is authenticated');

const ordinaryTeam = teamOf(['S1']);
const wrongStep = applyAuthReport(ordinaryTeam, 'S1', { id: 'R-WRONG', from: 'S1', step: 'alpha', status: 'success', target: 'success' }, {});
equal(wrongStep.ok, false, 'an ordinary step reported as the gate is refused');
equal(wrongStep.error, 'not_the_auth_step', 'by name');
const authAsOrdinary = applyWorkReport(ordinaryTeam, 'S1', { id: 'R-AUTH', from: 'S1', step: 'auth', status: 'success', target: 'success' }, {});
equal(authAsOrdinary.ok, false, 'and the gate reported as ordinary work is refused too');
equal(authAsOrdinary.error, 'auth_not_ordinary_work', 'by name');

section(8, 'a NEW execution requires fresh authentication');

const restarting = teamOf(['S1', 'S2']);
authReport(restarting, 'S1', 'success', 'EXEC-1');
equal(member(restarting, 'S1').authenticated, true, 'the first execution authenticated');
beginExecution(restarting, 'S1', { executionId: 'EXEC-2' });
equal(member(restarting, 'S1').authenticated, false, 'a new execution clears it');
equal(member(restarting, 'S1').executionId, 'EXEC-2', 'and the member belongs to the new run');
equal(authOf(restarting, 'S1'), null, 'with no gate until the server hands one out');
schedule(restarting);
const fresh = authOf(restarting, 'S1');
check(Boolean(fresh), 'the scheduler creates a FRESH gate for the new execution', described(view(restarting).auth));
equal(fresh.attempt, 1, 'as a first attempt of that run');
const reauth = authReport(restarting, 'S1', 'success', 'EXEC-2');
equal(reauth.ok, true, 'and the new execution authenticates itself');
equal(member(restarting, 'S1').executionId, 'EXEC-2', 'recorded against the NEW execution');

section(9, 'stop and removal release the gate without deadlocking the scheduler');

const leaving = teamOf(['S1', 'S2', 'S3']);
equal(view(leaving).assignments.filter((one) => one.target === AUTH_TARGET).length, 3, 'three gates are out');
authReport(leaving, 'S1', 'success', 'EXEC-1');
releaseFor(leaving, 'S2', { reason: 'stopped' });
equal(member(leaving, 'S2').state, 'stopped', 'a stopped member is marked stopped');
equal(authOf(leaving, 'S2'), null, 'its gate is released, not held forever');
releaseFor(leaving, 'S3', { reason: 'removed' });
equal(member(leaving, 'S3').state, 'removed', 'a removed member is marked removed');
equal(authOf(leaving, 'S3'), null, 'and its gate with it');
const progressed = schedule(leaving);
check(Array.isArray(progressed), 'the next scheduling pass answers', described(progressed));
equal(member(leaving, 'S1').target, 'first', 'the authenticated member still receives its work');
check(
  !view(leaving).assignments.some(
    (one) => ['assigned', 'working'].includes(one.state) && (one.member === 'S2' || one.member === 'S3')
  ),
  'and neither stopped nor removed member is handed anything',
  described(view(leaving).assignments)
);
check(view(leaving).auth.awaiting.length === 0, 'the gate ledger does not wait on a member that left', described(view(leaving).auth));

const rolled = teamOf(['S1']);
const gate = authOf(rolled, 'S1');
rollbackAssignment(rolled, gate.id, { reason: 'undelivered' });
equal(authOf(rolled, 'S1'), null, 'an undelivered gate leaves nothing held');
equal(member(rolled, 'S1').assignment, null, 'and the member is free to be handed one again');
schedule(rolled);
check(Boolean(authOf(rolled, 'S1')), 'the next pass hands it out again');

section(10, 'the six gate states are distinguishable, and the step row is derived');

const states = teamOf(['S1', 'S2', 'S3', 'S4']);
authReport(states, 'S1', 'success', 'EXEC-1');
authReport(states, 'S2', 'running', 'EXEC-1');
authReport(states, 'S3', 'fail', 'EXEC-1');
releaseFor(states, 'S4', { reason: 'stopped' });
const rows = view(states).auth.members;
equal(rows.find((row) => row.id === 'S1').authState, 'success', 'a passed gate reads `success`');
equal(rows.find((row) => row.id === 'S2').authState, 'running', 'a working one reads `running`');
equal(rows.find((row) => row.id === 'S3').authState, 'fail', 'a failed one reads `fail`');
equal(rows.find((row) => row.id === 'S4').authState, 'stopped', 'a stopped one reads `stopped`');
const derived = view(states).steps.find((step) => step.id === 'auth');
equal(derived.derived, true, 'the auth STEP row is derived, never shared work');
equal(derived.exclusive, false, 'and is not an exclusive step (every member holds its own)');
check(derived.assignments.length >= 1, 'the gate assignments still open are listed', described(derived.assignments));
equal(view(states).auth.ok, false, 'the team is not ready while a member has not passed');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
