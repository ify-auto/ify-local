/**
 * Unit tests: THE ORGANIZER — `actions / organizer / report` and `actions / organizer / decision`.
 *
 * WHAT THIS PINS, and why each part is where it is.
 *
 *   1. THE HANDLER CONTRACT (no database, no browser). The class is an action class like `proxy` and `ui`: it
 *      is registered under `lan: "organizer"`, it states its four methods in `static actions` (`report`,
 *      `decision`, `plan`, `team` — the last two are the team protocol, pinned in `organizer-team.test.js`), and
 *      an unknown `lan` or `action` is refused BY NAME. The five standard fields are validated one by one, and
 *      `data.from` must agree with the trusted bridge identity.
 *
 *   2. THE REAL ROUTING (a real application: SQLite, the session manager, the group rows). A child reports
 *      through the ONE dispatcher and the answer is the main session's own record: the main session is
 *      resolved from the child's `groupId` — never from the event — a standalone session cannot report, and a
 *      main session whose row is gone is named as such. Duplicates, arrival order and the sticky-terminal
 *      rule are asserted on the answers, not on internals.
 *
 *   3. THE DECISIONS. A member of the main session has an event delivered to ONE child of the SAME main
 *      session; a child of another main session, an unknown id and the caller itself are all refused. The
 *      delivered envelope is asserted field by field — the five standard fields in `data`, and the routing
 *      metadata (`mainSessionId`, `routedBy`, `requestedBy`, `correlates`) in `context`, outside the event.
 *
 *   4. THE SESSION'S OWN DELIVERY (a real `AutomationSession`, a fake runtime). What the session checks
 *      before the browser is touched, and what it reports back.
 *
 *   5. WHAT DID NOT CHANGE. `proxy.rotation` and `ui.render` still travel the handler they always did.
 *
 * NO CHROME. The browser hop is the seam: a manager-created child reports itself as running
 * (`defineProperty` on `isOpen`, the same kind of stand-in `session-groups.test.js` uses for `status()`), and
 * the delivery itself is captured instead of sent. The round trip through real Chrome is the business of
 * `test/integration/session-actions.test.js`.
 *
 * Run with: node test/unit/organizer-actions.test.js
 */

import { mkdtempSync } from 'node:fs';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-organizer-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'organizer.db');

const { createApplication } = await import('../../src/app.js');
const { EventDispatcher } = await import('../../src/events/dispatcher.js');
const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');
const { OrganizerHandler, ORGANIZER_FIELDS, ORGANIZER_STATUSES, standardEvent } = await import(
  '../../src/events/handlers/organizer-handler.js'
);
const { AutomationSession } = await import('../../src/session/session.js');
const { createSessionObserver } = await import('../../src/session/observer.js');
const { createProxyController } = await import('../../src/proxy/index.js');
const store = await import('../../src/session/store.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

const app = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
await authorize(app, { profileId: null });

/** The ONE dispatcher, wired as the application wires it (one handler per file, local delivery). */
const dispatcher = new EventDispatcher({
  handlers: [new ActionsHandler({ sessions: app.sessions })],
  declared: () => 'local',
  log: quiet
});

const iso = () => new Date().toISOString();

/**
 * ONE MAIN SESSION, made of real children.
 *
 * The parent row IS the relationship the Organizer resolves (`groupId` → `sessions.group`), and a child is
 * built by the SAME `create()` every creation path uses. Nothing is started: a report needs a live session,
 * not a browser.
 */
function mainSession({ label = 'Main', count = 3 } = {}) {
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
  return { groupId, children };
}

/** A session that stands alone: no main session to route anything through. */
function standalone() {
  const created = app.sessions.create({ mode: 'headless', label: 'Alone' });
  if (created.ok !== true) throw new Error(`the fixture could not create a standalone session: ${created.error}`);
  return created.session.id;
}

/**
 * AS RUNNING, WITHOUT A BROWSER — the seam this suite stands on.
 *
 * `isOpen` is the one thing the manager asks before a delivery, and it is about the page that cannot exist
 * here. The delivery itself is captured by `capture()`, so nothing is ever sent.
 */
function asRunning(sessionId) {
  const session = app.sessions.get(sessionId);
  Object.defineProperty(session, 'isOpen', { configurable: true, value: true });
  return session;
}

/** Captures the deliveries to one child instead of sending them, and answers as a document would. */
function capture(sessionId, { handled = true, responses = 1, fail = null } = {}) {
  const session = app.sessions.get(sessionId);
  const sent = [];
  session.deliverAction = async (envelope) => {
    sent.push(envelope);
    if (fail) return fail;
    return { ok: true, sessionId, delivered: true, handled, responses, actionId: null };
  };
  return sent;
}

/** One standard event, with whatever a case wants to change. */
const event = (over = {}) => ({
  id: 'R-01',
  from: over.from ?? 'SESSION-PLACEHOLDER',
  step: 'login',
  status: 'running',
  target: 'success',
  ...over
});

/** The one call a payload makes: an `actions` event through the ONE dispatcher. */
const report = (sessionId, data, { executionId = 'EXEC-AAAA-BBBB-CCCC' } = {}) =>
  dispatcher.dispatch({ type: 'actions', data: { lan: 'organizer', action: 'report', data } }, { sessionId, executionId });

/** The same, for a decision: `{ to, correlates?, event }` beside the standard fields. */
const decide = (sessionId, data) =>
  dispatcher.dispatch({ type: 'actions', data: { lan: 'organizer', action: 'decision', data } }, { sessionId });

const described = (value) => JSON.stringify(value).slice(0, 180);

try {
  // ------------------------------------------------------------------ [1] registration
  section(1, 'the class is registered under `lan: "organizer"`, with four methods and no discovery');

  const handler = new ActionsHandler({ sessions: app.sessions });
  check(handler.lans().includes('organizer'), 'the ActionsHandler serves an `organizer` class', handler.lans().join(','));
  check(handler.lans().includes('proxy') && handler.lans().includes('ui'), 'beside the two it already served');

  const organizer = new OrganizerHandler({ sessions: app.sessions });
  equal(organizer.actions.join(','), 'report,decision,plan,team', 'the class states the four methods it serves');
  equal(OrganizerHandler.actions.join(','), 'report,decision,plan,team', 'and says so on the class itself (`static actions`)');
  equal(ORGANIZER_FIELDS.join(','), 'id,from,step,status,target', 'the five standard fields, in the documented order');
  equal(
    ORGANIZER_STATUSES.join(','),
    'running,success,fail,skip,stopped',
    'and the five statuses, one list for `status` and `target`'
  );

  let threw = false;
  try {
    new OrganizerHandler({ sessions: { registerAction() {} } });
  } catch {
    threw = true;
  }
  check(threw === true, 'the class refuses to be built without the session manager it needs');

  const unknownAction = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'organizer', action: 'escalate', data: {} } },
    { sessionId: 'SESSION-ANY' }
  );
  equal(unknownAction.error, 'unknown_action', 'an unknown method is refused by name');
  check(
    String(unknownAction.message).includes('organizer.report'),
    'and the refusal lists what IS served',
    described(unknownAction.message)
  );

  const unknownClass = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'scheduler', action: 'report', data: {} } },
    { sessionId: 'SESSION-ANY' }
  );
  equal(unknownClass.error, 'unknown_action_class', 'an unknown action class is refused by name');

  // ------------------------------------------------------------------ [2] the five fields
  section(2, 'one standard event, five fields, each one checked');

  const mine = mainSession({ count: 3 });
  const child = mine.children[0];
  const sibling = mine.children[1];

  const accepted = await report(child, event({ from: child }));
  check(accepted.ok === true, 'a report from a child of a main session is accepted', described(accepted));
  equal(accepted.mainSessionId, mine.groupId, 'and answers the main session it was routed through');
  equal(accepted.childId, child, 'with the TRUSTED child, never `from`');
  equal(accepted.accepted, true, 'recorded');
  equal(accepted.duplicate, false, 'not a duplicate');
  equal(accepted.stale, false, 'not stale');
  equal(accepted.position, 1, 'with the main session’s first arrival position');
  equal(accepted.step.status, 'running', 'and the step state the entry left behind');
  equal(accepted.step.target, 'success', 'carrying BOTH fields, unconfused');
  equal(accepted.previous, null, 'nothing was there before it');
  equal(
    accepted.children.map((entry) => entry.id).join(','),
    mine.children.join(','),
    'the roster is the main session’s own children'
  );
  check(
    accepted.children.every((entry) => typeof entry.label === 'string' && typeof entry.state === 'string'),
    'each one with the label and state the manager already reports'
  );

  for (const [label, data, expected] of [
    // A `data` that is not an object never reaches the class: the ActionsHandler hands every action its own
    // `{}` (the same normalization `ui.render` has always had), so the refusal a caller actually sees is the
    // first FIELD that is missing. `invalid_event_data` is asserted below, on the class itself.
    ['no data at all', undefined, 'event_id_required'],
    ['a string instead of the event', 'login', 'event_id_required'],
    ['an array', [], 'event_id_required'],
    ['a sixth field', { ...event({ from: child }), note: 'hello' }, 'unknown_event_field'],
    ['no id', { step: 'login', status: 'running', target: 'success', from: child }, 'event_id_required'],
    ['a blank id', { ...event({ from: child }), id: '   ' }, 'event_id_required'],
    ['an id that is a novel', { ...event({ from: child }), id: 'x'.repeat(65) }, 'invalid_event_id'],
    ['an id with a space', { ...event({ from: child }), id: 'R 01' }, 'invalid_event_id'],
    ['no from', { id: 'R-02', step: 'login', status: 'running', target: 'success' }, 'from_required'],
    ['no step', { ...event({ from: child }), step: '' }, 'step_required'],
    ['a step that is a novel', { ...event({ from: child }), step: 's'.repeat(65) }, 'invalid_step'],
    ['a step with a slash', { ...event({ from: child }), step: 'slots/open' }, 'invalid_step'],
    ['no status', { ...event({ from: child }), status: undefined }, 'status_required'],
    ['a status outside the vocabulary', { ...event({ from: child }), status: 'pending' }, 'invalid_status'],
    ['no target', { ...event({ from: child }), target: null }, 'target_required'],
    ['a target outside the vocabulary', { ...event({ from: child }), target: 'done' }, 'invalid_target']
  ]) {
    const refused = await report(child, data);
    equal(refused.error, expected, `${label} is refused with ${expected}`);
  }

  const trusted = { sessionId: child, executionId: 'EXEC-AAAA-BBBB-CCCC' };
  equal((await organizer.report('login', trusted)).error, 'invalid_event_data', 'a report that is not an object is refused');
  equal((await organizer.report([], trusted)).error, 'invalid_event_data', 'and so is an array');
  equal(
    (await organizer.decision({ to: sibling, event: 'login' }, trusted)).error,
    'invalid_event_data',
    'a decision whose event is not an object is refused'
  );
  equal(
    (await organizer.decision('login', trusted)).error,
    'invalid_event_data',
    'as is a decision request that is not { to, correlates?, event }'
  );

  const folded = await report(child, event({ id: 'R-CASE', from: child, status: '  SUCCESS ', target: 'FAIL' }));
  equal(folded.event.status, 'success', 'a status is folded into the vocabulary (trimmed and lowercased)');
  equal(folded.event.target, 'fail', 'and a target too — two questions, the same five words');
  equal((await report(child, event({ id: 'R-CASE2', from: child }))).event.step, 'login', 'the step name travels intact');
  check(standardEvent(event({ from: child })).ok === true, 'the validator is exported, so the class has one implementation');

  // ------------------------------------------------------------------ [3] identity
  section(3, 'the session is the bridge’s, and `from` must agree with it');

  const mismatch = await report(child, event({ id: 'R-MIS', from: sibling }));
  equal(mismatch.error, 'identity_mismatch', 'a child cannot report as another session');
  equal(mismatch.claimed, sibling, 'and the refusal says what was claimed');
  equal(mismatch.sessionId, child, 'and what the server holds');

  equal(
    (
      await dispatcher.dispatch(
        { type: 'actions', data: { lan: 'organizer', action: 'report', data: event({ id: 'R-NOBODY', from: child }) } },
        {}
      )
    ).error,
    'unauthorized',
    'a report with no trusted session is refused with `unauthorized`'
  );

  equal(
    (await report('SESSION-NOBODY', event({ from: 'SESSION-NOBODY' }))).error,
    'unknown_child_session',
    'a session this client does not hold cannot report'
  );

  const alone = standalone();
  const aloneReport = await report(alone, event({ from: alone }));
  equal(aloneReport.error, 'not_a_child_session', 'a session with no main session cannot report');
  equal(aloneReport.sessionId, alone, 'and the refusal names it');

  const orphaned = mainSession({ count: 2 });
  store.removeGroup(orphaned.groupId);
  equal(
    (await report(orphaned.children[0], event({ from: orphaned.children[0] }))).error,
    'unknown_main_session',
    'a child whose main session row is gone is refused by name'
  );

  // ------------------------------------------------------------------ [4] duplicates and order
  section(4, 'one arrival each, duplicates answered as duplicates, terminal states sticky');

  const dup = await report(child, event({ id: 'R-01', from: child, step: 'login', status: 'success' }));
  equal(dup.duplicate, true, 'the same id from the same child is a duplicate');
  equal(dup.accepted, false, 'nothing is recorded a second time');
  equal(dup.position, 1, 'and the answer keeps the FIRST arrival’s position');
  equal(dup.step, null, 'so it moves no step state either');

  const sameIdOther = await report(sibling, event({ id: 'R-01', from: sibling }));
  equal(sameIdOther.duplicate, false, 'the same literal id from ANOTHER child is a different event');
  equal(sameIdOther.accepted, true, 'because uniqueness is per originating session');
  check(sameIdOther.position > accepted.position, 'and it takes a later arrival position', described(sameIdOther.position));

  const third = mine.children[2];
  const thirdReport = await report(third, event({ id: 'R-01', from: third, step: 'book', status: 'running' }));
  check(thirdReport.position > sameIdOther.position, 'positions count every accepted event of the main session');

  const terminal = await report(third, event({ id: 'R-T1', from: third, step: 'book', status: 'fail', target: 'success' }));
  check(terminal.stale === false && terminal.step.status === 'fail', 'a terminal report is recorded as the step’s state');

  const late = await report(third, event({ id: 'R-T2', from: third, step: 'book', status: 'running', target: 'success' }));
  equal(late.accepted, true, 'a `running` report that arrives after a terminal one is still recorded');
  equal(late.stale, true, 'but it is reported as stale');
  equal(late.step.status, 'fail', 'and it does NOT move the step back');
  equal(late.previous.status, 'fail', 'the answer carries what the step said before it');
  check(late.position > terminal.position, 'the stale arrival still took a position — arrival order is a fact');

  const recovered = await report(third, event({ id: 'R-T3', from: third, step: 'book', status: 'success', target: 'success' }));
  equal(recovered.stale, false, 'a later terminal report is not stale');
  equal(recovered.step.status, 'success', 'and replaces the step state');

  const otherStep = await report(third, event({ id: 'R-T4', from: third, step: 'slots', status: 'running' }));
  equal(otherStep.stale, false, 'the rule is per (child, step): another step starts from nothing');
  equal(otherStep.step.status, 'running', 'with its own state');

  // ------------------------------------------------------------------ [5] the decision
  section(5, 'the main session tells one child, and only through the server');

  asRunning(sibling);
  const sent = capture(sibling);

  const decision = await decide(child, {
    to: sibling,
    correlates: 'R-01',
    event: event({ id: 'D-01', from: child, step: 'slots', status: 'stopped', target: 'success' })
  });
  check(decision.ok === true, 'a member has a decision delivered to a sibling', described(decision));
  equal(decision.mainSessionId, mine.groupId, 'the delivery names the main session that routed it');
  equal(decision.childId, sibling, 'and the child it reached');
  equal(decision.routedBy, child, 'and who asked');
  equal(decision.delivered, true, 'delivered');
  equal(decision.handled, true, 'and handled');
  equal(decision.responses, 1, 'with the number of handlers that answered, never their content');
  equal(decision.duplicate, false, 'recorded for the first time');
  equal(decision.correlates, 'R-01', 'and the report it answers travels back to the caller');
  check(Number.isInteger(decision.position), 'the decision took an arrival position', described(decision.position));

  equal(sent.length, 1, 'exactly one envelope reached the child');
  const envelope = sent[0];
  // THE MANAGER BUILDS THE MESSAGE, THE RUNTIME MAKES IT AN `actions` EVENT. The manager supplies the class,
  // the method, the data and the ROUTING context; the runtime adds `type: 'actions'` and the recipient's own
  // `sessionId`, `pageId` and `executionId` (asserted in [6], and shown in the contract §8 as the recipient
  // sees it).
  equal(
    Object.keys(envelope).sort().join(','),
    'action,context,data,lan',
    'the manager’s envelope carries the four fields it owns'
  );
  equal(envelope.lan, 'organizer', 'for the `organizer` class');
  equal(envelope.action, 'decision', 'and the `decision` method');
  equal(
    Object.keys(envelope.data).sort().join(','),
    'from,id,status,step,target',
    'whose `data` is EXACTLY the five standard fields'
  );
  equal(envelope.data.id, 'D-01', 'the decision’s own id');
  equal(envelope.data.from, child, 'the member that originated it');
  equal(envelope.data.step, 'slots', 'the step it concerns');
  equal(envelope.data.status, 'stopped', 'the status the child is being told');
  equal(envelope.data.target, 'success', 'and the target, as separate fields');
  equal(
    Object.keys(envelope.context).sort().join(','),
    'at,correlates,mainSessionId,requestedBy,routedBy',
    'the routing metadata lives in `context`, outside the event'
  );
  equal(envelope.context.mainSessionId, mine.groupId, 'with the main session that routed it');
  equal(envelope.context.routedBy, child, 'and the member that routed it');
  equal(envelope.context.requestedBy, 'payload', 'and who asked (a document, not the cPanel)');
  equal(envelope.context.correlates, 'R-01', 'and the correlation the initiator stated');
  check(typeof envelope.context.at === 'string', 'with the moment the server delivered it');

  const again = await decide(child, {
    to: sibling,
    correlates: 'R-01',
    event: event({ id: 'D-01', from: child, step: 'slots', status: 'stopped', target: 'success' })
  });
  equal(again.duplicate, true, 'the same decision id again is a duplicate');
  equal(again.delivered, false, 'so it is NOT delivered twice');
  equal(again.ok, true, 'and it is not an error either — the delivery already happened');
  equal(sent.length, 1, 'the child received one envelope in total');

  const self = await decide(child, { to: child, event: event({ id: 'D-SELF', from: child }) });
  equal(self.error, 'self_routing', 'a member cannot route a decision to itself');

  equal(
    (await decide(child, { event: event({ id: 'D-NO-TO', from: child }) })).error,
    'recipient_required',
    'a decision with no recipient is refused'
  );
  equal(
    (await decide(child, { to: sibling, event: event({ id: 'D-X', from: child }), note: 'hi' })).error,
    'unknown_event_field',
    'an undocumented key on the request is refused by name'
  );
  equal(
    (await decide(child, { to: 'SESSION-NOPE', event: event({ id: 'D-Y', from: child }) })).error,
    'unknown_recipient',
    'an id that names no session is refused as unknown'
  );

  const elsewhere = mainSession({ label: 'Other', count: 1 });
  const crossing = await decide(child, { to: elsewhere.children[0], event: event({ id: 'D-Z', from: child }) });
  equal(crossing.error, 'cross_group_routing', 'a child of ANOTHER main session is not this one’s to address');
  equal(crossing.mainSessionId, mine.groupId, 'and the refusal names the main session the caller belongs to');

  equal(
    (await decide(child, { to: third, event: event({ id: 'D-COLD', from: child }) })).error,
    'session_not_open',
    'a child of the same main session that is not running cannot be reached'
  );
  equal(
    (await decide(child, { to: sibling, event: { id: 'D-BAD', from: child, step: 'slots', target: 'success' } })).error,
    'status_required',
    'the standard event inside a decision is validated the same way'
  );
  equal(
    (await decide(child, { to: sibling, event: event({ id: 'D-MIS', from: sibling }) })).error,
    'identity_mismatch',
    'and `from` must be the session that sent it, here too'
  );

  // A DELIVERY THAT FAILED IS NOT REMEMBERED, so the same id can be tried again.
  asRunning(third);
  const failing = capture(third, { fail: { ok: false, error: 'action_undelivered', message: 'the document did not answer' } });
  const undelivered = await decide(child, {
    to: third,
    event: event({ id: 'D-RETRY', from: child, step: 'slots', status: 'stopped', target: 'success' })
  });
  equal(undelivered.error, 'action_undelivered', 'a delivery the document did not answer is reported by name');
  equal(failing.length, 1, 'the attempt reached the child');

  capture(third);
  const retried = await decide(child, {
    to: third,
    event: event({ id: 'D-RETRY', from: child, step: 'slots', status: 'stopped', target: 'success' })
  });
  check(retried.ok === true && retried.duplicate === false, 'and the SAME id can be tried again', described(retried));

  const listener = capture(sibling, { handled: false, responses: 0 });
  const unhandled = await decide(child, {
    to: sibling,
    event: event({ id: 'D-QUIET', from: child, step: 'photo', status: 'skip', target: 'success' })
  });
  check(unhandled.ok === true && unhandled.delivered === true, 'a child with no listener still receives the event');
  equal(unhandled.handled, false, 'and the answer says it did not handle it');
  equal(listener.length, 1, 'the envelope was delivered all the same');

  // ------------------------------------------------------------------ [6] the session's delivery
  section(6, 'the session delivers one envelope, and reports only what the document answered');

  const observer = createSessionObserver({ onError: () => {} });
  const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });

  function fakeRuntime({ deliver = null } = {}) {
    return {
      deliveries: [],
      triggers: [],
      async deliverAction(envelope) {
        this.deliveries.push(envelope);
        if (deliver) return deliver(envelope);
        return { ok: true, handled: true, results: [{ ok: true }, { ok: true }], actionId: null };
      },
      async triggerAction(input) {
        this.triggers.push(input);
        return { ok: true, handled: true, results: [{ ran: input.id }], actionId: input.id };
      },
      async applyProxy() {
        return { ok: true };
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
    };
  }

  const controls = () => ({
    async start({ url }) {
      return { ok: true, url, started: true };
    },
    stop() {
      return { ok: true, stopped: 0 };
    },
    status() {
      return { counts: {}, sessions: [], skips: [] };
    },
    hasActive: () => false,
    isStarting: () => false
  });

  const build = ({ id, runtime = fakeRuntime() } = {}) =>
    new AutomationSession({
      id,
      tabId: 41,
      mode: 'headless',
      browser: runtime,
      controls: controls(),
      proxy,
      observer,
      defaultTarget: () => 'https://example.test/app',
      log: quiet
    });

  const closed = build({ id: 'SESSION-ORG0001' });
  equal(
    (await closed.deliverAction({ lan: 'organizer', action: 'decision', data: {} })).error,
    'session_not_open',
    'a session that is not running has no document to deliver to'
  );

  const running = build({ id: 'SESSION-ORG0002' });
  await running.start();
  const one = { lan: 'organizer', action: 'decision', data: { id: 'D-1' }, context: { mainSessionId: 'GROUP-X' } };
  const answered = await running.deliverAction(one);
  check(answered.ok === true, 'an open session delivers the envelope', described(answered));
  equal(answered.delivered, true, 'delivered');
  equal(answered.handled, true, 'handled');
  equal(answered.responses, 2, 'as many handlers as answered');
  equal(running.browser.deliveries.at(-1), one, 'the envelope reaches the runtime UNCHANGED — the caller built it');

  const refusedRuntime = build({
    id: 'SESSION-ORG0003',
    runtime: fakeRuntime({ deliver: async () => ({ ok: false, error: 'browser_unavailable', message: 'no page' }) })
  });
  await refusedRuntime.start();
  const refused = await refusedRuntime.deliverAction(one);
  equal(refused.error, 'browser_unavailable', 'a runtime with no page is reported by name');
  equal(refused.sessionId, 'SESSION-ORG0003', 'and the refusal names the session');

  const quietDocument = build({
    id: 'SESSION-ORG0004',
    runtime: fakeRuntime({ deliver: async () => ({ ok: true, handled: false, results: [], actionId: null }) })
  });
  await quietDocument.start();
  check(
    (await quietDocument.deliverAction(one)).handled === false,
    'a document with no listener is a delivery, not a failure'
  );

  // THE TRIGGER IS UNTOUCHED: the same runtime call, with the same shape.
  const uiSession = build({ id: 'SESSION-ORG0005' });
  await uiSession.start();
  uiSession.registerAction({ id: 'open_page', label: 'Open page', disappear: 'off', executionId: 'EXEC-UI-1' });
  const triggered = await uiSession.triggerAction({ id: 'open_page', action: { disappear: 'off' } });
  check(triggered.ok === true, 'a `ui / trigger` still reaches the payload', described(triggered));
  equal(uiSession.browser.triggers.at(-1)?.id, 'open_page', 'with the id the click named');
  equal(uiSession.browser.triggers.at(-1)?.action?.disappear, 'off', 'and the registration the session holds');

  // ------------------------------------------------------------------ [7] what did not change
  section(7, 'the other two action classes still travel the same handler');

  const rendered = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'ui', action: 'render', data: { id: 'organizer_button', label: 'Report' } } },
    { sessionId: child, executionId: 'EXEC-AAAA-BBBB-CCCC' }
  );
  check(rendered.ok === true, '`ui / render` still registers a button on the session', described(rendered));
  equal(app.sessions.get(child).actions().at(-1)?.id, 'organizer_button', 'on the TRUSTED session’s own card');

  const rotation = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: { reason: 'organizer-check' } } },
    { sessionId: child }
  );
  check(rotation.ok !== true, '`proxy / rotation` still answers from the proxy component', described(rotation));
  check(
    ['unknown_action', 'unknown_action_class'].includes(rotation.error) === false,
    'and it is a rotation refusal, never a routing one'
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







