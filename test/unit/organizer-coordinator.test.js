/**
 * Unit test: WHO SPEAKS FOR A MAIN SESSION — coordinator designation, and what a member may do instead.
 *
 * WHAT THIS PINS (the phase's server list, case by case):
 *
 *   1. the server DESIGNATES one member of a main session, from its own roster (first open child, creation order) —
 *      not from launch order, not from who reports first, and never from a payload claim;
 *   2. the designated member reads `role: 'coordinator'`; every other child reads `role: 'member'`, with the
 *      coordinator named and the reason it is waiting (`plan_not_declared`);
 *   3. a child that is NOT designated cannot declare the plan (`not_coordinator`, coordinator named) and leaves no
 *      plan behind;
 *   4. the declaration creates ONE AUTH assignment per open member, distinct and idle-free;
 *   5. a child that joins AFTER the plan is reconciled by the next team read and gets its own AUTH assignment —
 *      once, never duplicated by a second read;
 *   6. a new execution gets a fresh AUTH assignment, and an ordinary report from it is refused until it passes;
 *   7. with no plan declared there is no ordinary work, and the reason is visible;
 *   8. the coordinator re-declaring the same plan is a duplicate: no second plan, no second assignment.
 *
 * The harness is the real one: a real application, the real dispatcher and ActionsHandler, the real SessionManager
 * and team scheduler. Only the DELIVERY is captured (there is no browser here), which is the one thing the
 * manager asks about before it pushes.
 *
 * Run with: node test/unit/organizer-coordinator.test.js
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const described = (value) => JSON.stringify(value).slice(0, 240);

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const scratch = mkdtempSync(join(tmpdir(), 'ify-organizer-coordinator-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'coordinator.db');

const { createApplication } = await import('../../src/app.js');
const { EventDispatcher } = await import('../../src/events/dispatcher.js');
const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');
const store = await import('../../src/session/store.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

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
function mainSession({ label = 'Main', count = 2, open = true } = {}) {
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

const read = (sessionId, options = {}) => call(sessionId, 'team', {}, options);

const planOf = (over = {}) => ({
  id: 'PLAN-COORD',
  auth: 'auth',
  steps: [{ id: 'auth' }, { id: 'profile' }, { id: 'slots' }],
  targets: [
    { id: 'first', steps: ['profile'] },
    { id: 'second', steps: ['slots'] }
  ],
  target: { id: 'objective', requires: ['profile', 'slots'] },
  ...over
});

const declare = (sessionId, over = {}, options = {}) => call(sessionId, 'plan', { plan: planOf(over) }, options);

const assignmentOf = (answer) => answer?.assignment ?? null;
const authAssignments = (answer) =>
  (answer?.team?.assignments ?? []).filter((one) => one.target === 'auth');

section(1, 'the server designates one member, and every child can see who it is');

const main = mainSession({ label: 'Coord', count: 2 });
const [first, second] = main.children;

const readFirst = await read(first);
equal(readFirst.role, 'coordinator', 'the first open child is the designated coordinator');
equal(readFirst.planDeclared, false, 'no plan exists yet');
equal(readFirst.waiting, 'plan_required', 'and the coordinator is told the plan is its to declare');
equal(readFirst.coordinator, first, 'it names itself as the coordinator');

const readSecond = await read(second);
equal(readSecond.role, 'member', 'the other child is a MEMBER from its first read');
equal(readSecond.planDeclared, false, 'no plan exists yet for it either');
equal(readSecond.waiting, 'plan_not_declared', 'and it is told exactly what it is waiting for');
equal(readSecond.coordinator, first, 'with the member that speaks for the main session');
equal(readSecond.team, null, 'a missing team is null, not an empty object');
check(
  !main.deliveryOf(second).some((one) => one.action === 'assignment'),
  'and a member with no plan is handed no work',
  described(main.deliveryOf(second))
);

section(2, 'a member cannot declare, and leaves no plan behind');

const refused = await declare(second);
equal(refused.ok, false, 'a non-designated child is refused');
equal(refused.error, 'not_coordinator', 'by name');
equal(refused.coordinator, first, 'and told who speaks for the main session');
const stillNone = await read(first);
equal(stillNone.planDeclared, false, 'the refused offer created no plan');
equal(stillNone.team, null, 'and no team');

section(3, 'the designation follows the roster, never the launch order');

const late = mainSession({ label: 'Late', count: 2, open: false });
asRunning(late.children[1], true);
const lateRead = await read(late.children[1]);
equal(lateRead.role, 'coordinator', 'the first OPEN child is designated, whichever was created first');
equal(lateRead.coordinator, late.children[1], 'and it is named as such');
asRunning(late.children[0], true);
const bothOpen = await read(late.children[0]);
equal(bothOpen.role, 'coordinator', 'once the earlier child is open it speaks — first OPEN, in creation order');
equal(bothOpen.coordinator, late.children[0], 'and it is named as such');
const laterOpen = await read(late.children[1]);
equal(laterOpen.role, 'member', 'the later child is a member now');
equal(laterOpen.coordinator, late.children[0], 'and told who speaks for the main session');

section(4, 'a declaration by the coordinator is accepted, and mints one AUTH per open member');

const declared = await declare(first);
equal(declared.ok, true, 'the designated member declares the workflow');
equal(declared.role, 'coordinator', 'and the answer says what it is');
equal(declared.planDeclared, true, 'the plan now exists');
equal(declared.coordinator, first, 'with the declarer recorded as the team voice');
const gates = authAssignments(declared);
equal(gates.length, 2, 'the team lists one AUTH assignment per open member', described(gates));
check(
  gates.every((one) => one.steps.length === 1 && one.steps[0] === 'auth'),
  'each one names only the auth step',
  described(gates)
);
const secondGates = main.deliveryOf(second).filter((one) => one.action === 'assignment' && one.data.target === 'auth');
equal(secondGates.length, 1, 'the OTHER member was handed its own gate', described(secondGates));
check(secondGates[0].data.steps.join(',') === 'auth', 'and the envelope names the auth step', described(secondGates[0].data));
check(secondGates[0].context.mainSessionId === main.groupId, 'from THIS main session');
equal(secondGates[0].data.assignmentId !== authAssignments(declared)[0].id, true, 'and it is a DIFFERENT assignment');
const declaredSecond = await read(second);
equal(declaredSecond.role, 'member', 'the member still reads `member` after the plan exists');
equal(declaredSecond.assignment.target, 'auth', 'and holds its own gate', described(declaredSecond.assignment));
equal(declaredSecond.waiting, 'assignment', 'the reason nothing else is running is the gate being out');

section(5, 'a child that joins AFTER the plan is reconciled, and gets one gate — not two');

const joining = mainSession({ label: 'Join', count: 2, open: false });
asRunning(joining.children[0], true);
const opened = await declare(joining.children[0]);
equal(opened.ok, true, 'the coordinator declares while the second child is still closed');
equal(
  joining.deliveryOf(joining.children[1]).length,
  0,
  'the closed child is handed nothing (its payload cannot be reached)',
  described(joining.deliveryOf(joining.children[1]))
);

asRunning(joining.children[1], true);
const joinedRead = await read(joining.children[1]);
equal(joinedRead.assignment?.target, 'auth', 'the late joiner is handed its own gate on its first read', described(joinedRead.assignment));
const lateDeliveries = joining.deliveryOf(joining.children[1]).filter((one) => one.action === 'assignment');
equal(lateDeliveries.length, 1, 'exactly once — the reconciliation did not double it', described(lateDeliveries));
const again = await read(joining.children[1]);
equal(again.assignment?.id, joinedRead.assignment.id, 'a second read returns the SAME assignment');
equal(
  joining.deliveryOf(joining.children[1]).filter((one) => one.action === 'assignment').length,
  1,
  'and delivers nothing twice',
  described(joining.deliveryOf(joining.children[1]))
);

section(6, 'one child`s gate success authenticates that child only');

const passFirst = await call(first, 'report', {
  id: 'R-AUTH-1',
  from: first,
  step: 'auth',
  status: 'success',
  target: 'success'
});
equal(passFirst.ok, true, 'the coordinator passes its own gate');
equal(passFirst.auth.authenticated, true, 'and is recorded as authenticated');
const secondStill = await read(second);
equal(secondStill.auth.authenticated, false, 'the other member is NOT authenticated by it');
equal(secondStill.assignment?.target, 'auth', 'its own gate is still its work');

section(7, 'a new execution gets a fresh gate, and old work is refused until it passes');

const restarted = await call(
  first,
  'report',
  { id: 'R-ORD-1', from: first, step: 'profile', status: 'running', target: 'success' },
  { executionId: 'EXEC-2' }
);
equal(restarted.ok, false, 'an ordinary report from the new execution is refused');
equal(restarted.error, 'not_authenticated', 'because the new execution has not passed its gate');
const regated = await read(first, { executionId: 'EXEC-2' });
equal(regated.auth.authenticated, false, 'the new execution is not authenticated');
equal(regated.assignment?.target, 'auth', 'and it holds a FRESH auth assignment', described(regated.assignment));
check(
  regated.assignment.attempt >= 1,
  'with its own attempt number',
  described(regated.assignment)
);

section(8, 'a re-declaration by the coordinator is a duplicate: no second plan, no second gate');

const before = (await read(second)).team?.assignments?.length ?? 0;
const declaredAgain = await declare(first);
equal(declaredAgain.ok, true, 'the same plan again is accepted');
equal(declaredAgain.duplicate, true, 'as a duplicate');
equal(declaredAgain.planId, declared.planId, 'with the SAME plan id');
const after = (await read(second)).team?.assignments?.length ?? 0;
equal(after, before, 'and no assignment was created by it');

section(9, 'a delivery that reached no listener is TAKEN BACK, not owned');

/**
 * THE SILENT DOCUMENT: the page is up and the bridge answers, but no handler takes the envelope — the payload has
 * not subscribed yet, or its run ended and it unsubscribed. `deliverAction` answers `{ ok:true, handled:false }`.
 */
const silent = (sessionId) => {
  const session = app.sessions.get(sessionId);
  session.deliverAction = async () => ({ ok: true, sessionId, delivered: true, handled: false, responses: 0, actionId: null });
  return session;
};

const deaf = mainSession({ label: 'Deaf', count: 2 });
asRunning(deaf.children[0], true);
silent(deaf.children[0]);
silent(deaf.children[1]);
const planned3 = await declare(deaf.children[0]);
equal(planned3.ok, true, 'the plan is declared');
const afterSilence = await read(deaf.children[0]);
const activeGates = (afterSilence.team?.assignments ?? []).filter(
  (one) => one.target === 'auth' && ['assigned', 'working'].includes(one.state)
);
equal(activeGates.length, 0, 'NO member owns a gate its document never took', described(activeGates));
equal(
  (afterSilence.team?.assignments ?? []).length,
  0,
  'and nothing was left behind — a delivery nobody took is not history (rollback drops it)'
);
equal(
  afterSilence.waiting,
  'awaiting_auth_assignment',
  'and the team says exactly that: the member holds no gate, so one is owed'
);

/** THE SAME MEMBER, NOW LISTENING: the very next read delivers the gate again, and it is OWNED. */
capture(deaf.children[0]);
const listening = await read(deaf.children[0]);
equal(listening.assignment?.target, 'auth', 'a document that subscribes gets its gate on the next pass', described(listening.assignment));
check(
  (listening.team?.assignments ?? []).some(
    (one) => one.target === 'auth' && ['assigned', 'working'].includes(one.state) && one.member === deaf.children[0]
  ),
  'and the team shows it as owned by that member',
  described(listening.team?.assignments)
);

section(10, 'with no plan there is no ordinary work, and the reason is visible');
const idle = mainSession({ label: 'Idle', count: 2 });
const idleRead = await read(idle.children[1]);
equal(idleRead.team, null, 'no plan, no team');
equal(idleRead.waiting, 'plan_not_declared', 'and the reason a member is waiting is named');
check(
  !idle.deliveryOf(idle.children[0]).some((one) => one.action === 'assignment'),
  'no member was handed ordinary work',
  described(idle.deliveryOf(idle.children[0]))
);
check(
  !idle.deliveryOf(idle.children[1]).some((one) => one.action === 'assignment'),
  'not even the member that read the team',
  described(idle.deliveryOf(idle.children[1]))
);

console.log(`\n${pass} passed, ${fail} failed`);
try {
  rmSync(scratch, { recursive: true, force: true });
} catch (error) {
  /** The database handle is still open on Windows; a scratch directory is not worth a failed suite. */
}
process.exit(fail === 0 ? 0 : 1);
