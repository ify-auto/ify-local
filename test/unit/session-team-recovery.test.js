/**
 * Unit tests: THE TEAM'S AUTHENTICATION GATE, ITS RETRY POLICY, AND ITS STEP PRESENTATION.
 *
 * WHAT THIS PINS, and why each part is here.
 *
 *   1. THE GATE. No ordinary assignment exists for a member that has not authenticated; the only thing it can be
 *      handed is its own `auth`. Success unlocks the workflow, and it is NOT repeated inside the same live session —
 *      while a genuinely NEW execution puts the member back at its gate.
 *   2. RECOVERY. A recoverable failure keeps the step's IDENTITY (same id, same place), is counted, and is retried
 *      with no budget to exhaust — on ANOTHER member when one is free — and only a `needs: 'user'` failure stops it,
 *      holding the workflow where it is until the operator resumes that same step.
 *   3. PRESENTATION. The seven words a card may print (Running, Retrying, Reassigned, Waiting, Action required,
 *      Success, Terminal failure) are DERIVED from the records, so no surface has to guess from an error message.
 *   4. THE APPOINTMENT PROXY. The main session's aggregate carries the egress that created the appointment, with the
 *      children's own reports as its source and no invention when nobody reported one.
 *
 * Run with: node test/unit/session-team-recovery.test.js
 */

import {
  applyAuthReport,
  applyWorkReport,
  beginExecution,
  createTeam,
  idleMembers,
  normalizePlan,
  resumeStep,
  schedule,
  syncMembers,
  teamView
} from '../../src/session/team.js';
import { groupProgress } from '../../src/session/progress.js';
import { standardEvent } from '../../src/events/handlers/organizer-handler.js';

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
const described = (value) => JSON.stringify(value).slice(0, 220);

/** The workflow every case below shares: the gate, then two chained steps and the objective. */
const PLAN = {
  id: 'PLAN-RECOVERY',
  auth: 'auth',
  steps: [{ id: 'auth' }, { id: 'apply' }, { id: 'slot', depends: ['apply'] }, { id: 'book', depends: ['slot'] }],
  target: { id: 'booked', requires: ['book'] }
};

const stepOf = (team, id) => team.steps.get(id) ?? null;
const viewStep = (view, id) => (view.steps ?? []).find((step) => step.id === id) ?? null;

/** A main session with `count` open children and a declared plan. */
function teamWith(count = 1, plan = PLAN) {
  const parsed = normalizePlan(plan);
  if (parsed.ok !== true) throw new Error(`the fixture plan is invalid: ${parsed.error}`);
  const team = createTeam({ mainSessionId: 'GROUP-T', coordinatorId: 'S1', plan: parsed.plan });
  const roster = Array.from({ length: count }, (unused, index) => ({ id: `S${index + 1}`, open: true }));
  syncMembers(team, roster);
  return team;
}

/** One member passes its own gate, the way the payload does. */
function authOk(team, memberId = 'S1', executionId = 'EXEC-1') {
  schedule(team);
  const applied = applyAuthReport(team, memberId, { step: 'auth', status: 'success', target: 'success' }, { executionId });
  if (applied.ok !== true) throw new Error(`auth failed: ${applied.error}`);
  return applied;
}

try {
  // ------------------------------------------------------------------ [1] the gate
  section(1, 'a member gets NOTHING before its own authentication — not even the first ordinary step');

  const gated = teamWith(2);
  const first = schedule(gated);
  equal(first.length, 2, 'each member is handed exactly one thing: its own gate');
  check(
    first.every((assignment) => assignment.auth === true && assignment.target === 'auth'),
    'and it is the AUTH assignment, never ordinary work',
    described(first.map((assignment) => assignment.target))
  );
  equal(idleMembers(gated).length, 0, 'so no member is idle-and-available while its gate is unpassed');
  equal(teamView(gated).state, 'awaiting_auth', 'the team says it is at the gate');

  const unlocked = authOk(gated, 'S1');
  equal(unlocked.ok, true, 'a confirmed success authenticates that member');
  equal(gated.members.get('S1').auth, 'authenticated', 'and the lifecycle word says so');
  equal(gated.members.get('S1').authenticated, true, 'beside the boolean every rule reads');

  const afterAuth = schedule(gated);
  check(
    afterAuth.every((assignment) => assignment.auth !== true),
    'the workflow now hands out ORDINARY work, never a second gate',
    described(afterAuth.map((assignment) => assignment.target))
  );
  equal(viewStep(teamView(gated), 'apply').state, 'assigned', 'and the first ordinary step is out');
  equal(
    [...gated.assignments.values()].filter((assignment) => assignment.auth === true && assignment.state === 'assigned').length,
    1,
    'the second member still holds only its own gate'
  );

  /** A NEW EXECUTION IS A NEW LIVE SESSION, so the gate comes back — and a report from the old one is refused. */
  beginExecution(gated, 'S1', { executionId: 'EXEC-2' });
  equal(gated.members.get('S1').authenticated, false, 'a new execution clears the authentication');
  equal(gated.members.get('S1').auth, 'reset', 'and says the gate was reset, not that it never happened');
  const refused = applyAuthReport(
    gated,
    'S1',
    { step: 'auth', status: 'success', target: 'success' },
    { executionId: 'EXEC-1' }
  );
  equal(refused.error, 'auth_stale_execution', 'a success claimed by the OLD execution is refused by name');
  const regated = schedule(gated);
  check(
    regated.some((assignment) => assignment.auth === true && assignment.memberId === 'S1'),
    'and the restarted member is handed its gate again',
    described(regated.map((assignment) => `${assignment.memberId}:${assignment.target}`))
  );

  // ------------------------------------------------------------------ [2] recovery
  section(2, 'a recoverable failure keeps the SAME step, is retried with no budget, and moves to another member');

  const team = teamWith(2);
  authOk(team, 'S1');
  authOk(team, 'S2');
  const work =
    [...team.assignments.values()].find(
      (assignment) =>
        assignment.auth !== true &&
        assignment.steps.includes('apply') &&
        (assignment.state === 'assigned' || assignment.state === 'working')
    ) ?? null;
  if (!work) throw new Error('the fixture handed out no ordinary work after both members authenticated');
  const workStep = work.steps[0];

  const failed = applyWorkReport(team, work.memberId, { step: workStep, status: 'fail', target: 'success' });
  equal(failed.ok, true, 'the failure is accepted as what it is');
  equal(stepOf(team, workStep).state, 'pending', 'the step is back in the workflow, keeping its identity');
  equal(stepOf(team, workStep).failures, 1, 'the attempt is counted');
  equal(stepOf(team, workStep).retryAt, null, 'and the FIRST retry is immediate');
  equal(failed.assignment.reason, 'failed', 'the attempt itself is recorded as failed');

  const retried = schedule(team);
  const payer = retried.find((assignment) => assignment.steps.includes(workStep)) ?? null;
  check(payer !== null, 'the step is handed out again at once', described(retried.map((one) => one.target)));
  check(payer !== null && payer.memberId !== work.memberId, 'and to a DIFFERENT member, because one is free');

  /** NO BUDGET: ten consecutive failures leave the step exactly where it was. */
  const solo = teamWith(1);
  authOk(solo, 'S1');
  schedule(solo);
  const onlyStep = [...solo.assignments.values()].find(
    (assignment) => assignment.auth !== true && assignment.steps.includes('apply')
  ).steps[0];
  const holderOf = () =>
    [...solo.assignments.values()].find(
      (assignment) =>
        assignment.steps.includes(onlyStep) &&
        (assignment.state === 'assigned' || assignment.state === 'working')
    ) ?? null;
  let attempts = 0;
  while (attempts < 10) {
    // The pause between attempts is pacing, not a limit: each pass runs with the clock already past it.
    stepOf(solo, onlyStep).retryAt = null;
    let holder = holderOf();
    if (!holder) {
      schedule(solo);
      holder = holderOf();
      if (!holder) break;
    }
    applyWorkReport(solo, holder.memberId, { step: onlyStep, status: 'fail', target: 'success' });
    attempts += 1;
  }
  equal(attempts, 10, 'ten attempts were made, and every one of them was handed out again');
  equal(stepOf(solo, onlyStep).failures, 10, 'ten failures are all counted, and nothing is thrown away');
  equal(teamView(solo).failed, false, 'the team is never failed by a recoverable one');
  check(
    ['pending', 'assigned', 'working', 'running'].includes(stepOf(solo, onlyStep).state),
    'the step is still the workflow’s to retry',
    described(stepOf(solo, onlyStep).state)
  );
  check(stepOf(solo, onlyStep).retryAt !== null, 'and it is PACED after the first failure, never capped');

  // ------------------------------------------------------------------ [3] presentation
  section(3, 'the card’s words are DERIVED from the records — never read out of a failure message');

  const shown = teamView(solo);
  equal(viewStep(shown, onlyStep).presentation.key, 'retrying', 'a step being retried reads as Retrying');
  equal(viewStep(shown, onlyStep).presentation.label, 'Retrying', 'with the word a card prints');
  equal(shown.retrying.includes(onlyStep), true, 'and the team lists it as retrying');

  const waiting = teamWith(1);
  authOk(waiting, 'S1');
  schedule(waiting);
  equal(viewStep(teamView(waiting), 'book').presentation.key, 'waiting', 'a step nothing is working reads as Waiting');
  equal(viewStep(teamView(waiting), 'apply').presentation.key, 'running', 'and the one that is out reads as Running');

  // ------------------------------------------------------------------ [4] a person is needed
  section(4, 'a failure that names a PERSON stops everything, holds the workflow, and resumes on request');

  const human = teamWith(1);
  authOk(human, 'S1');
  const [humanWork] = schedule(human);
  const humanStep = humanWork.steps[0];
  const blocked = applyWorkReport(human, 'S1', { step: humanStep, status: 'fail', target: 'success', needs: 'user' });
  equal(blocked.ok, true, 'the failure is accepted');
  equal(stepOf(human, humanStep).state, 'blocked', 'and the step holds its place instead of being retried');
  equal(stepOf(human, humanStep).needs, 'user', 'with what it is waiting for');
  equal(teamView(human).state, 'action_required', 'the team reports that a person must act');
  equal(teamView(human).actionRequired[0]?.step, humanStep, 'naming the step');
  equal(viewStep(teamView(human), humanStep).presentation.key, 'action', 'and the card has the word for it');
  equal(
    schedule(human).filter((assignment) => assignment.steps.includes(humanStep)).length,
    0,
    'nothing is retried anywhere while a person is needed'
  );

  const resumed = resumeStep(human, humanStep);
  equal(resumed.ok, true, 'the operator can resume that same step');
  equal(stepOf(human, humanStep).state, 'pending', 'it goes back to the workflow');
  equal(stepOf(human, humanStep).needs, null, 'and no longer claims to need a person');
  const afterResume = schedule(human);
  check(
    afterResume.some((assignment) => assignment.steps.includes(humanStep)),
    'the very next pass hands it out again',
    described(afterResume.map((one) => one.target))
  );
  equal(resumeStep(human, 'nope').ok, false, 'resuming a step the plan does not declare is refused by name');

  // ------------------------------------------------------------------ [5] the appointment proxy
  section(5, 'the main session’s aggregate carries the egress that holds the appointment — and invents nothing');

  const none = groupProgress([{ id: 'S1', state: 'OPEN', progress: { steps: [] } }]);
  equal(none.appointmentProxy, undefined, 'no child reported one, so the key is simply absent');

  const one = groupProgress([
    { id: 'S1', state: 'OPEN', progress: { steps: [], appointmentProxy: 'PRX-AAAA' } },
    { id: 'S2', state: 'STOP', progress: { steps: [], appointmentProxy: 'PRX-AAAA' } }
  ]);
  equal(one.appointmentProxy, 'PRX-AAAA', 'a child’s own report is the aggregate’s value');
  equal(one.appointmentProxies.length, 1, 'and two members on one egress read as ONE holder');

  const two = groupProgress([
    { id: 'S1', state: 'OPEN', progress: { steps: [], appointmentProxy: 'PRX-AAAA' } },
    { id: 'S2', state: 'OPEN', progress: { steps: [], appointmentProxy: 'PRX-BBBB' } }
  ]);
  equal(two.appointmentProxies.join(','), 'PRX-AAAA,PRX-BBBB', 'two appointments keep both holders, in order');

  // ------------------------------------------------------------------ [6] the contract
  section(6, 'the one optional report field: `needs`, only on a failure, only the two words');

  const plain = standardEvent({ id: 'R-1', from: 'S1', step: 'apply', status: 'fail', target: 'success' });
  equal(plain.ok, true, 'a failure without `needs` is still the five-field event');
  equal('needs' in plain.event, false, 'and carries no invented value');

  const withNeeds = standardEvent({ id: 'R-2', from: 'S1', step: 'apply', status: 'fail', target: 'success', needs: 'user' });
  equal(withNeeds.event.needs, 'user', '`needs: user` travels');
  equal(
    standardEvent({ id: 'R-3', from: 'S1', step: 'apply', status: 'success', target: 'success', needs: 'user' }).error,
    'needs_only_on_fail',
    'it is refused on anything but a failure'
  );
  equal(
    standardEvent({ id: 'R-4', from: 'S1', step: 'apply', status: 'fail', target: 'success', needs: 'maybe' }).error,
    'invalid_needs',
    'and an unknown word is refused rather than coerced'
  );
  equal(
    standardEvent({ id: 'R-5', from: 'S1', step: 'apply', status: 'fail', target: 'success', extra: 'x' }).error,
    'unknown_event_field',
    'any other field is still refused by name'
  );

  // ------------------------------------------------------------------ [7] ownership
  section(7, 'one attempt at a time: no duplicate execution, and a late report changes nothing');

  const racing = teamWith(1);
  authOk(racing, 'S1');
  const [held] = schedule(racing);
  const heldStep = held.steps[0];
  equal(schedule(racing).length, 0, 'a step already out is not handed to a second member');
  const firstReport = applyWorkReport(racing, 'S1', { step: heldStep, status: 'success', target: 'success' });
  equal(firstReport.ok, true, 'the holding member reports its success');
  equal(stepOf(racing, heldStep).state, 'success', 'and the step is decided once');
  const late = applyWorkReport(racing, 'S1', { step: heldStep, status: 'fail', target: 'success' });
  equal(late.error, 'assignment_closed', 'a later report against the same attempt is refused as late');
  equal(stepOf(racing, heldStep).state, 'success', 'so the decided step cannot be undone');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail === 0 ? 0 : 1;
}
