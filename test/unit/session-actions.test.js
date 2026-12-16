/**
 * Unit tests: DYNAMIC SESSION ACTIONS — `actions / ui / render` and `actions / ui / trigger`.
 *
 * WHAT THIS PINS, and why each part is where it is.
 *
 *   1. THE HANDLER CONTRACT (no database, no browser). `render` accepts exactly `{ id, label, disappear? }`
 *      and refuses everything else by name; an omitted `disappear` means `off`; the session a registration
 *      belongs to, and the RUN it belongs to, come from the trusted context and never from the payload.
 *
 *   2. THE SESSION'S OWN STATE (a real `AutomationSession`, a fake runtime). Registration order,
 *      de-duplication by id, isolation between sessions, the snapshot the card reads, and every trigger
 *      outcome: refused when the session is not running, refused when the payload does not answer,
 *      `disappear: 'on'` removed ONLY after the handler ran, `disappear: 'off'` kept.
 *
 *   3. THE LIFECYCLE (same session). A new document replaces the buttons of the old one, a start clears
 *      them, a stop clears them — a card can never offer a button whose handler died with a page.
 *
 * The round trip through real Chrome (payload → button → click → payload handler) is
 * `test/integration/session-actions.test.js`, which is the only place a page can be asked.
 *
 * Run with: node test/unit/session-actions.test.js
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

const { AutomationSession } = await import('../../src/session/session.js');
const { createSessionObserver } = await import('../../src/session/observer.js');
const { createProxyController } = await import('../../src/proxy/index.js');
const { EventDispatcher } = await import('../../src/events/dispatcher.js');
const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');
const { UIHandler } = await import('../../src/events/handlers/ui-handler.js');

const observer = createSessionObserver({ onError: () => {} });
const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });

/** A runtime that answers, and records what the trigger path asked it to deliver. */
function fakeRuntime({ trigger = null } = {}) {
  return {
    triggers: [],
    async triggerAction(input) {
      this.triggers.push(input);
      if (trigger) return trigger(input);
      return { ok: true, handled: true, results: [{ ok: true, ran: input.id }], actionId: input.id };
    },
    async applyProxy() {
      return { ok: true, applied: null, scope: 'chrome-profile' };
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

function fakeControls() {
  return {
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
  };
}

const make = ({ id, runtime = fakeRuntime(), controls = fakeControls() } = {}) =>
  new AutomationSession({
    id,
    tabId: 21,
    mode: 'headless',
    browser: runtime,
    controls,
    proxy,
    observer,
    defaultTarget: () => 'https://example.test/app',
    log: quiet
  });

/** A registration that should have succeeded; a failure here fails the suite loudly. */
const accept = (result, label) => equal(result?.ok, true, label);

try {
  // ------------------------------------------------------------------ [1] the handler contract
  section(1, 'the handler accepts `{ id, label, disappear? }` and nothing else');

  const calls = [];
  const sessions = {
    async rotateProxy() {
      return { ok: false, error: 'no_alternative_proxy', message: 'not in this suite' };
    },
    registerAction(sessionId, input) {
      calls.push({ kind: 'register', sessionId, input });
      return { ok: true, sessionId, action: input, created: true, actions: [input] };
    },
    triggerAction(sessionId, input) {
      calls.push({ kind: 'trigger', sessionId, input });
      return { ok: true, sessionId, actionId: input.id, delivered: true, handled: true, removed: false, actions: [] };
    },
    // THE ORGANIZER'S OWN FOUR CALLS. This suite is about `ui`, so the manager stands in for them the way it
    // stands in for the rotation: the ActionsHandler wires all three action classes, and the fake has to be
    // the manager it claims to be. What the Organizer itself does is `unit/organizer-actions.test.js` and
    // `unit/organizer-team.test.js`.
    organizerReport() {
      return { ok: false, error: 'not_in_this_suite', message: 'the organizer is not exercised here' };
    },
    async organizerDecision() {
      return { ok: false, error: 'not_in_this_suite', message: 'the organizer is not exercised here' };
    },
    async organizerPlan() {
      return { ok: false, error: 'not_in_this_suite', message: 'the organizer is not exercised here' };
    },
    async organizerTeam() {
      return { ok: false, error: 'not_in_this_suite', message: 'the organizer is not exercised here' };
    }
  };

  const ui = new UIHandler({ sessions });
  const dispatcher = new EventDispatcher({
    handlers: [new ActionsHandler({ sessions })],
    declared: () => 'local',
    log: quiet
  });
  const fromPayload = { sessionId: 'SESSION-KEEP', executionId: 'EXEC-KEEP-1' };

  const rendered = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'ui', action: 'render', data: { id: 'open_page', label: 'Photo' } } },
    fromPayload
  );
  check(rendered.ok === true, 'a render with id and label is accepted', JSON.stringify(rendered).slice(0, 160));
  equal(calls.at(-1)?.input.disappear, 'off', 'and an omitted `disappear` means OFF');
  equal(calls.at(-1)?.sessionId, 'SESSION-KEEP', 'the registration belongs to the TRUSTED session');
  equal(calls.at(-1)?.input.executionId, 'EXEC-KEEP-1', 'and to the run the bridge minted for the document');

  const withOn = await ui.render({ id: 'once', label: 'Once', disappear: 'on' }, fromPayload);
  equal(withOn.ok, true, 'disappear: "on" is accepted');
  equal(calls.at(-1)?.input.disappear, 'on', 'and travels unchanged');

  for (const [label, data, expected] of [
    ['no id', { label: 'Photo' }, 'action_id_required'],
    ['an empty id', { id: '   ', label: 'Photo' }, 'action_id_required'],
    ['no label', { id: 'open_page' }, 'action_label_required'],
    ['a blank label', { id: 'open_page', label: '  ' }, 'action_label_required'],
    ['an id that is a novel', { id: 'x'.repeat(65), label: 'Photo' }, 'invalid_action_id'],
    ['a label that is a novel', { id: 'open_page', label: 'x'.repeat(41) }, 'invalid_action_label'],
    ['disappear: "yes"', { id: 'open_page', label: 'Photo', disappear: 'yes' }, 'invalid_disappear'],
    ['disappear: true', { id: 'open_page', label: 'Photo', disappear: true }, 'invalid_disappear']
  ]) {
    const refusal = await ui.render(data, fromPayload);
    equal(refusal.error, expected, `${label} is refused with ${expected}`);
  }

  const orphan = await ui.render({ id: 'open_page', label: 'Photo' }, {});
  equal(orphan.error, 'unauthorized', 'a render with no trusted session is refused');

  const triggered = await dispatcher.dispatch(
    { type: 'actions', data: { lan: 'ui', action: 'trigger', data: { id: 'open_page' } } },
    { sessionId: 'SESSION-KEEP', requestedBy: 'cpanel' }
  );
  check(triggered.ok === true, 'a trigger is accepted', JSON.stringify(triggered).slice(0, 160));
  equal(calls.at(-1)?.input.id, 'open_page', 'for the id the click named');
  equal(calls.at(-1)?.input.requestedBy, 'cpanel', 'and records who asked');

  const noId = await ui.trigger({}, { sessionId: 'SESSION-KEEP' });
  equal(noId.error, 'action_id_required', 'a trigger without an id is refused');

  // ------------------------------------------------------------------ [2] the session's own state
  section(2, 'one button per id, in registration order, isolated per session');

  const one = make({ id: 'SESSION-ACT0001' });
  const other = make({ id: 'SESSION-ACT0002' });

  const first = one.registerAction({ id: 'open_page', label: 'Photo', executionId: 'EXEC-A' });
  equal(first.ok, true, 'a registration is stored');
  equal(first.created, true, 'and reports that it created the button');
  equal(one.actions().length, 1, 'the session carries one action');
  equal(one.actions()[0].label, 'Photo', 'with the label the payload gave');

  const again = one.registerAction({ id: 'open_page', label: 'Open page', executionId: 'EXEC-A' });
  equal(again.created, false, 'registering the same id again UPDATES rather than adding');
  equal(one.actions().length, 1, 'so the card still has one button');
  equal(one.actions()[0].label, 'Open page', 'with the new label');

  one.registerAction({ id: 'retry', label: 'Retry', executionId: 'EXEC-A' });
  one.registerAction({ id: 'refresh', label: 'Refresh', disappear: 'on', executionId: 'EXEC-A' });
  equal(one.actions().length, 3, 'several actions live side by side');
  equal(one.actions().map((entry) => entry.id).join(','), 'open_page,retry,refresh', 'in the order the payload asked for them');

  other.registerAction({ id: 'open_page', label: 'Other session', executionId: 'EXEC-B' });
  equal(other.actions().length, 1, 'the other session has its own button with the same id');
  equal(one.actions()[0].label, 'Open page', 'and the first session’s button was NOT touched');
  equal(other.actions()[0].label, 'Other session', 'because actions belong to the session that registered them');

  equal(one.status().actions.length, 3, 'the snapshot the card reads carries them');
  equal(other.status().actions.length, 1, 'per session, never the union');

  // ------------------------------------------------------------------ [3] the trigger
  section(3, 'a click reaches the payload, and `disappear` decides what happens next');

  const notOpen = await one.triggerAction({ id: 'open_page' });
  equal(notOpen.error, 'session_not_open', 'a session that is not running cannot deliver a trigger');

  await one.start();
  equal(one.state, 'OPEN', 'the session is running (a fake browser)');
  equal(one.actions().length, 0, 'and starting it cleared the buttons of the document that is gone');
  one.registerAction({ id: 'open_page', label: 'Open page', executionId: 'EXEC-A2' });
  one.registerAction({ id: 'retry', label: 'Retry', executionId: 'EXEC-A2' });
  one.registerAction({ id: 'refresh', label: 'Refresh', disappear: 'on', executionId: 'EXEC-A2' });
  equal(one.actions().length, 3, 'so the running document registers its own');

  const kept = await one.triggerAction({ id: 'open_page' });
  check(kept.ok === true, 'a click on a registered action is delivered', JSON.stringify(kept).slice(0, 160));
  equal(kept.removed, false, 'disappear: off keeps the button');
  equal(one.actions().length, 3, 'so the card still offers it');
  equal(one.browser.triggers.at(-1)?.id, 'open_page', 'the payload was asked for that exact action');

  const gone = await one.triggerAction({ id: 'refresh' });
  check(gone.ok === true && gone.removed === true, 'disappear: on removes the button', JSON.stringify(gone).slice(0, 160));
  equal(one.actions().length, 2, 'the card no longer offers it');
  equal(one.actionOf('refresh'), null, 'and the registry no longer has it');

  const missing = await one.triggerAction({ id: 'refresh' });
  equal(missing.error, 'action_not_found', 'a second click on a removed action is refused');

  // A FAILED DELIVERY MUST NOT REMOVE ANYTHING.
  const failing = make({
    id: 'SESSION-ACT0003',
    runtime: fakeRuntime({
      trigger: async () => ({ ok: false, error: 'action_undelivered', message: 'the document did not answer' })
    })
  });
  await failing.start();
  failing.registerAction({ id: 'once', label: 'Once', disappear: 'on', executionId: 'EXEC-C' });
  const undelivered = await failing.triggerAction({ id: 'once' });
  equal(undelivered.error, 'action_undelivered', 'a delivery that failed is reported by name');
  equal(failing.actions().length, 1, 'and the button STAYS: the handler never ran, so nothing disappears');

  const silent = make({
    id: 'SESSION-ACT0004',
    runtime: fakeRuntime({ trigger: async () => ({ ok: true, handled: false, results: [] }) })
  });
  await silent.start();
  silent.registerAction({ id: 'once', label: 'Once', disappear: 'on', executionId: 'EXEC-D' });
  const unhandled = await silent.triggerAction({ id: 'once' });
  equal(unhandled.error, 'action_unhandled', 'a payload with no handler for the action is refused by name');
  equal(silent.actions().length, 1, 'and its button stays, because nothing ran');

  // ------------------------------------------------------------------ [4] lifecycle
  section(4, 'the buttons belong to a DOCUMENT, and leave with it');

  const lifecycle = make({ id: 'SESSION-ACT0005' });
  accept(lifecycle.registerAction({ id: 'a', label: 'A', executionId: 'EXEC-OLD' }), 'the first button is registered');
  lifecycle.registerAction({ id: 'b', label: 'B', executionId: 'EXEC-OLD' });
  equal(lifecycle.actions().length, 2, 'two buttons for the document that asked');

  // A NEW document (a new run) is a new set: the old document's buttons are gone before the new one's are written.
  const replaced = lifecycle.registerAction({ id: 'c', label: 'C', executionId: 'EXEC-NEW' });
  equal(replaced.replaced, true, 'a registration from a NEW run reports that it replaced the set');
  equal(lifecycle.actions().map((entry) => entry.id).join(','), 'c', 'and only the new document’s button remains');

  lifecycle.registerAction({ id: 'd', label: 'D', executionId: 'EXEC-NEW' });
  await lifecycle.start();
  equal(lifecycle.actions().length, 0, 'starting a session clears the previous document’s buttons');
  lifecycle.registerAction({ id: 'e', label: 'E', executionId: 'EXEC-RUNNING' });

  // A DOCUMENT REPLACEMENT keeps the set the CURRENT run registered, and drops an older one.
  const sameRun = lifecycle.clearActions({ reason: 'document_replaced', keepRun: 'EXEC-RUNNING' });
  equal(sameRun.cleared, 0, 'a replacement that names the CURRENT run leaves its buttons alone');
  equal(lifecycle.actions().length, 1, 'so the new document’s button survives');
  const otherRun = lifecycle.clearActions({ reason: 'document_replaced', keepRun: 'EXEC-ANOTHER' });
  equal(otherRun.cleared, 1, 'a replacement from ANOTHER run drops the old document’s buttons');
  equal(lifecycle.actions().length, 0, 'and the card is told');

  lifecycle.registerAction({ id: 'f', label: 'F', executionId: 'EXEC-RUNNING' });
  equal(lifecycle.actions().length, 1, 'the running document registers its own');
  await lifecycle.stop();
  equal(lifecycle.actions().length, 0, 'stopping it clears them: the page that owned them is gone');

  // ------------------------------------------------------------------ [5] one click at a time
  section(5, 'the same button cannot be fired twice, and other buttons are not blocked');

  let release = [];
  const slow = make({
    id: 'SESSION-ACT0006',
    runtime: fakeRuntime({
      trigger: (input) =>
        new Promise((resolve) => {
          release.push(() => resolve({ ok: true, handled: true, results: [], actionId: input.id }));
        })
    })
  });
  await slow.start();
  slow.registerAction({ id: 'one', label: 'One', executionId: 'EXEC-SLOW' });
  slow.registerAction({ id: 'two', label: 'Two', executionId: 'EXEC-SLOW' });

  const inFlight = slow.triggerAction({ id: 'one' });
  const duplicate = await slow.triggerAction({ id: 'one' });
  equal(duplicate.error, 'action_in_progress', 'a second click on the SAME action is refused while it runs');
  const unrelated = slow.triggerAction({ id: 'two' });
  check(unrelated instanceof Promise, 'another action is not blocked by it');

  // BOTH ARE RELEASED, and the one that was never blocked answers first — which is the whole point.
  release[1]?.();
  const second = await unrelated;
  check(second.ok === true, 'the unrelated action completed while the first was still running', JSON.stringify(second).slice(0, 120));
  release[0]?.();
  await inFlight;

  // ------------------------------------------------------------------ [6] the declaration, in the page
  section(6, 'a payload cannot emit `actions` unless the manifest declares it');

  const { bootstrap } = await import('../../src/browser/facade.js');
  globalThis.window = {};
  globalThis.location = { href: 'https://example.test/app' };

  // NO `actions` IN THE FACADE'S CONFIG (the manifest's own `schema.events`): the call is refused before a
  // request is ever made, which is the same rule the dispatcher applies on the server.
  bootstrap({ events: [{ type: 'progress' }], variables: [], token: 'token-x', sessionId: 'SESSION-DECL' });
  const undeclared = await globalThis.window.IFY.events
    .emit('actions', { lan: 'ui', action: 'render', data: { id: 'x', label: 'X' } })
    .then(() => null, (error) => error);
  equal(undeclared?.code, 'undeclared_event_type', 'an undeclared `actions` type is refused in the page');

  globalThis.window = {};
  bootstrap({ events: [{ type: 'actions' }, { type: 'progress' }], variables: [], token: 'token-x', sessionId: 'SESSION-DECL' });
  const emitter = globalThis.window.IFY.events;
  check(typeof emitter?.emit === 'function', 'and a DECLARED one is accepted by the facade');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
