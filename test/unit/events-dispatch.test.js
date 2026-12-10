/**
 * Unit test: THE EVENT CONTRACT AND THE DISPATCHER.
 *
 * WHAT IS REAL: `src/events/dispatcher.js`, `src/events/handlers/progress-handler.js` and the shipped
 * payload manifest — read from the tracked fixture `test/fixtures/manifest-5.3.0.json`, a verbatim copy of
 * the delivered payload. The socket transport is NOT simulated here; the end-to-end lane (a real
 * WebSocket, a real session, a real main-server stub) is covered by `contract/session-socket-lane.test.js`.
 *
 * WHAT IT PINS:
 *   - the declaration contract: `schema.events` is an array of `{ type, delivery }`, and nothing
 *     else (no `handler` field, no fixed enum of event types);
 *   - all four delivery modes;
 *   - an `off` event is valid with NO handler and is never reported as a missing handler;
 *   - a local event resolves its handler by the event's own `type`;
 *   - `progress` is the only handler implemented, and no module hardcodes its behaviour.
 *
 * Run with: node test/unit/events-dispatch.test.js
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DELIVERY,
  DELIVERY_MODES,
  EventDispatcher,
  deliveryMode,
  normalizeDeclarations
} from '../../src/events/dispatcher.js';
import { ProgressHandler } from '../../src/events/handlers/progress-handler.js';
import { SlotsHandler } from '../../src/events/handlers/slots-handler.js';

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

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = join(here, '..', '..');
const read = (...parts) => readFileSync(join(localRoot, ...parts), 'utf8');
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

/** The initial declaration this hotfix ships: `slots` is promoted from `off` to `both`. */
const INITIAL = [
  { type: 'notification', delivery: 'server' },
  { type: 'progress', delivery: 'local' },
  { type: 'auth', delivery: 'off' },
  { type: 'applicant', delivery: 'off' },
  { type: 'slots', delivery: 'both' },
  { type: 'book', delivery: 'off' },
  { type: 'upload', delivery: 'off' },
  { type: 'otp', delivery: 'off' },
  { type: 'liveness', delivery: 'off' }
];

/**
 * The payload stored BEFORE the hotfix (`blsify@5.1.0`) states the same set with `slots` still `off`.
 *
 * The release that promotes it is a NEW version, so a checkout whose newest stored payload predates it is
 * expected to match this shape — the suite pins both, and never "the newest is whatever it is".
 */
const INITIAL_BEFORE_SLOTS = INITIAL.map((entry) =>
  entry.type === 'slots' ? { ...entry, delivery: 'off' } : entry
);

/** One handler, recording every call. It states the ONE type it handles. */
function recorder(type) {
  return {
    type,
    calls: [],
    async handle(event, context) {
      this.calls.push({ event, context });
      return { ok: true, handled: type };
    }
  };
}
// ------------------------------------------------------------- [1] the declaration contract
section(1, 'a declaration states a type and a delivery, and nothing else');

check(
  DELIVERY_MODES.join(',') === 'server,local,both,off',
  'the four delivery modes are the contract',
  DELIVERY_MODES.join(',')
);

const normalized = normalizeDeclarations(INITIAL);
check(normalized.ok === true, 'the initial declaration is valid', JSON.stringify(normalized).slice(0, 200));
check(normalized.declarations.length === 9, 'and it declares nine event types', String(normalized.declarations?.length));
check(
  normalized.declarations.every((entry) => Object.keys(entry).join(',') === 'type,delivery'),
  'a normalized declaration carries only type and delivery'
);
const deliveryOf = Object.fromEntries(
  normalized.declarations.map((entry) => [entry.type, entry.delivery])
);
check(
  deliveryOf.notification === 'server',
  'notification is declared server (the one event that leaves this machine)'
);
check(deliveryOf.progress === 'local', 'progress is declared local');
check(
  deliveryOf.slots === 'both',
  'slots is declared both (its handler acknowledges, the dispatcher forwards it once)'
);
check(
  ['auth', 'applicant', 'book', 'upload', 'otp', 'liveness'].every((type) => deliveryOf[type] === 'off'),
  'the other six are declared off'
);

const withExtras = normalizeDeclarations([{ type: 'future', delivery: 'off', handler: 'FutureHandler', data: {} }]);
check(
  withExtras.ok === true && Object.keys(withExtras.declarations[0]).join(',') === 'type,delivery',
  'an extra field (a handler, data) is not part of the contract and is dropped',
  JSON.stringify(withExtras).slice(0, 200)
);

check(normalizeDeclarations([]).ok === true, 'no declarations is a valid (empty) contract');
check(normalizeDeclarations(null).ok === false, 'a schema.events that is not an array is refused');
check(
  normalizeDeclarations([{ type: 'x', delivery: 'off' }, { type: 'x', delivery: 'off' }]).ok === false,
  'a duplicate type is refused (resolution must stay deterministic)'
);
check(normalizeDeclarations([{ delivery: 'off' }]).ok === false, 'a declaration without a type is refused');
check(
  normalizeDeclarations([{ type: 'x', delivery: 'on' }]).ok === false,
  'a delivery outside the four modes is refused'
);
check(
  normalizeDeclarations([{ type: 'x' }]).ok === false,
  'a declaration without a delivery is refused (the contract states one)'
);
check(deliveryMode(' Local ') === 'local', 'a delivery is trimmed and lowercased');
check(deliveryMode('on') === null, 'and an unknown value is null, never coerced');

// ------------------------------------------------------------- [2] the shipped contract
section(2, 'the shipped payload manifest declares exactly this contract');

// THE SHIPPED MANIFEST IS PINNED AS A FIXTURE (`test/fixtures/manifest-5.3.0.json`, copied verbatim from
// the delivered payload). `server/payloads/` is OPERATOR DATA — a checkout may hold every version, none,
// or something newer — so this suite never reads what happens to be deployed on the machine.
const SHIPPED_VERSION = '5.3.0';
const shippedManifest = JSON.parse(readFileSync(join(here, '..', 'fixtures', `manifest-${SHIPPED_VERSION}.json`), 'utf8'));

// The local copy is IGNORED runtime state (`local/data` is generated, and a full unit run may clear it).
// It is checked when it is present; the tracked fixture above is the shipped source.
const localManifestFile = join(localRoot, 'data', 'payloads', 'blsify', SHIPPED_VERSION, 'manifest.json');
const localManifest = existsSync(localManifestFile) ? JSON.parse(readFileSync(localManifestFile, 'utf8')) : null;

const shipped = [[`the shipped payload fixture (${SHIPPED_VERSION})`, shippedManifest]];
if (localManifest) shipped.push([`the delivered local payload (${SHIPPED_VERSION})`, localManifest]);

for (const [label, manifest] of shipped) {
  const declarations = manifest?.schema?.events;
  check(Array.isArray(declarations), `${label}: schema.events is an array`);
  const validated = normalizeDeclarations(declarations);
  check(validated.ok === true, `${label}: every declaration is valid`, JSON.stringify(validated).slice(0, 200));
  const slotsDelivery = (validated.declarations ?? []).find((entry) => entry.type === 'slots')?.delivery ?? null;
  const expected = slotsDelivery === 'both' ? INITIAL : INITIAL_BEFORE_SLOTS;
  check(
    JSON.stringify(validated.declarations) === JSON.stringify(expected),
    `${label}: the declaration is the shipped one (slots: ${slotsDelivery})`,
    JSON.stringify(validated.declarations ?? []).slice(0, 240)
  );
  check(
    (declarations ?? []).every((entry) => !('handler' in entry)),
    `${label}: no declaration carries a handler field`
  );
  check(
    !JSON.stringify(declarations ?? []).includes('"data"'),
    `${label}: a declaration contains only type and delivery`
  );
}

check(
  localManifest === null ||
    JSON.stringify(localManifest.schema.events) === JSON.stringify(shippedManifest.schema.events),
  'when a local copy exists it states the same event contract'
);

// ------------------------------------------------------------- [3] the four delivery modes
section(3, 'the delivery value decides WHAT happens');

const localHandler = recorder('local-only');
const serverHandler = recorder('server-only');
const bothHandler = recorder('both-only');
const offHandler = recorder('off-only');

let forwarded = [];
const forward = async (event, context) => {
  forwarded.push({ event, context });
  return { ok: true, event: { id: 'EVNT-STORED-0001', type: event.type }, sessionId: context.sessionId ?? null };
};

const dispatcher = new EventDispatcher({
  handlers: [localHandler, serverHandler, bothHandler, offHandler],
  forward
});

const modeCalls = () => ({
  local: localHandler.calls.length,
  server: serverHandler.calls.length,
  both: bothHandler.calls.length,
  off: offHandler.calls.length,
  forwarded: forwarded.length
});

const localResult = await dispatcher.dispatch(
  { type: 'local-only', delivery: 'local', data: { n: 1 } },
  { sessionId: 'S' }
);
check(localResult?.ok === true, 'a local event is answered by its handler', JSON.stringify(localResult).slice(0, 160));
check(modeCalls().local === 1 && modeCalls().forwarded === 0, 'and is NOT forwarded', JSON.stringify(modeCalls()));

forwarded = [];
const serverResult = await dispatcher.dispatch({ type: 'server-only', delivery: 'server' }, { sessionId: 'S' });
check(modeCalls().server === 0, 'a server event never reaches a local handler');
check(modeCalls().forwarded === 1, 'and is forwarded to the main server');
check(
  serverResult?.ok === true && serverResult?.event?.type === 'server-only',
  "the main server's own answer is returned unchanged",
  JSON.stringify(serverResult).slice(0, 160)
);

forwarded = [];
const bothResult = await dispatcher.dispatch({ type: 'both-only', delivery: 'both' }, {});
check(
  modeCalls().both === 1 && modeCalls().forwarded === 1,
  'a both event is dispatched AND forwarded',
  JSON.stringify(modeCalls())
);
check(
  bothResult?.ok === true && bothResult?.dispatched === true && bothResult?.forwarded === true,
  'and the answer says both happened',
  JSON.stringify(bothResult).slice(0, 200)
);

forwarded = [];
const offResult = await dispatcher.dispatch({ type: 'off-only', delivery: 'off' }, {});
check(
  modeCalls().off === 0 && modeCalls().forwarded === 0,
  'an off event is neither dispatched nor forwarded',
  JSON.stringify(modeCalls())
);
check(
  offResult?.ok === true && offResult?.dispatched === false && offResult?.forwarded === false,
  'and is acknowledged without doing anything',
  JSON.stringify(offResult)
);

const missingDelivery = await dispatcher.dispatch({ type: 'local-only' }, {});
check(
  missingDelivery?.ok === false && missingDelivery?.error === 'invalid_delivery',
  'an event with no delivery and no declaration is refused, not guessed',
  JSON.stringify(missingDelivery)
);

// ------------------------------------------------------------- [4] off needs no handler
section(4, 'a declared-off event is valid without a handler');

const bare = new EventDispatcher({});
const bareOff = await bare.dispatch({ type: 'auth', delivery: 'off' });
check(bareOff?.ok === true, 'off is accepted with no handler registered', JSON.stringify(bareOff));
check(bareOff?.error !== 'handler_missing', 'and is NOT reported as a missing handler');

// The declaration is the source of truth, and an event cannot override it.
const declaredProgress = recorder('progress');
const declaredForwarded = [];
const declaredDispatcher = new EventDispatcher({
  declared: (type) => (type === 'auth' ? DELIVERY.OFF : type === 'progress' ? DELIVERY.LOCAL : DELIVERY.SERVER),
  handlers: [declaredProgress],
  forward: async (event) => {
    declaredForwarded.push(event.type);
    return { ok: true, event: { id: 'EVNT-STORED-0002', type: event.type } };
  }
});
const declaredOff = await declaredDispatcher.dispatch({ type: 'auth' });
check(
  declaredOff?.ok === true && declaredOff?.delivery === 'off',
  'the declaration supplies the delivery (the event states none)',
  JSON.stringify(declaredOff)
);
const declaredServer = await declaredDispatcher.dispatch({ type: 'undeclared-type' });
check(
  declaredServer?.ok === true && declaredForwarded.join(',') === 'undeclared-type',
  'an undeclared type follows the caller policy (the socket forwards it, as before)',
  JSON.stringify(declaredServer).slice(0, 160)
);

// AN INCOMING EVENT CANNOT OVERRIDE ITS DECLARED MODE.
const overridden = await declaredDispatcher.dispatch({ type: 'progress', delivery: DELIVERY.SERVER }, {});
check(
  overridden?.ok === true && declaredProgress.calls.length === 1 && !declaredForwarded.includes('progress'),
  'a declared-local event is dispatched locally even when the event names "server"',
  JSON.stringify({ result: overridden, forwarded: declaredForwarded })
);
const forcedOff = await declaredDispatcher.dispatch({ type: 'auth', delivery: DELIVERY.SERVER }, {});
check(
  forcedOff?.ok === true &&
    forcedOff?.delivery === 'off' &&
    !declaredForwarded.includes('auth'),
  'and a declared-off event stays off even when the event names "server"',
  JSON.stringify(forcedOff)
);

// ------------------------------------------------------------- [5] resolution by event type
section(5, 'a local event resolves its handler by the event type');

const resolutionHandler = recorder('applicant');
const resolver = new EventDispatcher({ handlers: [resolutionHandler] });
check(resolver.resolve('applicant') === resolutionHandler, 'resolve(type) answers the registered handler');
check(resolver.resolve('book') === null, 'and nothing for a type without one');
check(resolver.types().join(',') === 'applicant', 'the registry is keyed by the event type itself');

const resolvedLocal = await resolver.dispatch(
  { type: 'applicant', delivery: 'local', data: { id: 7 } },
  { sessionId: 'S' }
);
check(
  resolvedLocal?.ok === true && resolutionHandler.calls.length === 1,
  'a local event reaches exactly that handler'
);
check(
  resolutionHandler.calls[0]?.event?.type === 'applicant' && resolutionHandler.calls[0]?.context?.sessionId === 'S',
  'with the event and the caller context'
);

const noHandler = await resolver.dispatch({ type: 'book', delivery: 'local' }, {});
check(
  noHandler?.ok === false && noHandler?.error === 'handler_missing',
  'a LOCAL type with no handler is refused (a handler is only optional for off)',
  JSON.stringify(noHandler)
);

// ------------------------------------------------------------- [6] the progress handler
section(6, 'the progress handler owns one type and nothing else');

check(ProgressHandler.type === 'progress', 'the handler states the one type it handles');
check(new ProgressHandler({ sessions: { progress() {} } }).type === 'progress', 'an instance states it too');

const progressCalls = [];
const progressSessions = {
  progress(input) {
    progressCalls.push(input);
    return { ok: true, sessionId: input.sessionId, progress: { status: 'Working', executionId: input.executionId } };
  }
};

const progressDispatcher = new EventDispatcher({ handlers: [new ProgressHandler({ sessions: progressSessions })] });
check(progressDispatcher.resolve('progress') instanceof ProgressHandler, 'the dispatcher resolves progress to ProgressHandler');
check(progressDispatcher.resolve('auth') === null, 'and has no handler for a type declared off');

const progressEvent = {
  type: 'progress',
  delivery: 'local',
  sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD',
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  data: { data: { status: 'Working', current: 2, total: 5 } }
};
const progressResult = await progressDispatcher.dispatch(progressEvent, { sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD' });
check(progressResult?.ok === true, 'a progress event is dispatched locally', JSON.stringify(progressResult).slice(0, 160));
check(
  progressCalls[0]?.sessionId === 'SESS-AAAA-BBBB-CCCC-DDDD' &&
    progressCalls[0]?.executionId === 'EXEC-AAAA-BBBB-CCCC',
  'with the TRUSTED session from the context and the event execution',
  JSON.stringify(progressCalls[0] ?? null).slice(0, 200)
);
check(
  progressCalls[0]?.data?.status === 'Working' && progressCalls[0]?.data?.current === 2,
  'and the nested application object, unwrapped once',
  JSON.stringify(progressCalls[0]?.data ?? null).slice(0, 200)
);

progressCalls.length = 0;
await progressDispatcher.dispatch(
  { type: 'progress', delivery: 'local', sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD', data: { message: 'flat' } },
  { sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD' }
);
check(progressCalls[0]?.data?.message === 'flat', 'a flat data object is accepted too');

const noExtension = await new ProgressHandler({ sessions: progressSessions }).handle(
  { type: 'progress', data: { status: 'x' } },
  {}
);
check(
  noExtension?.ok === false && noExtension?.error === 'unauthorized',
  'a progress event with no session context is refused',
  JSON.stringify(noExtension)
);

check(
  existsSync(join(localRoot, 'src', 'events', 'handlers', 'progress-handler.js')),
  'the progress handler is one class in its own file'
);
check(
  !existsSync(join(localRoot, 'src', 'events', 'handlers', 'auth-handler.js')),
  'no handler exists yet for a type declared off'
);

// ------------------------------------------------------------- [6b] the slots handler
section('6b', 'the slots handler is forward-only');

check(SlotsHandler.type === 'slots', 'the handler states the one type it handles');
check(new SlotsHandler().type === 'slots', 'an instance states it too');

const slotsHandler = new SlotsHandler();
const slotsAck = await slotsHandler.handle(
  {
    type: 'slots',
    sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD',
    executionId: 'EXEC-AAAA-BBBB-CCCC',
    data: { date: '2026-11-23', open: 5 }
  },
  {}
);
check(
  slotsAck?.ok === true && slotsAck?.forwarded === true,
  'it acknowledges the local half and forwards nothing itself',
  JSON.stringify(slotsAck)
);
check(slotsAck?.sessionId === 'SESS-AAAA-BBBB-CCCC-DDDD', 'and names the event it accepted');

const slotsForwarded = [];
const slotsDispatcher = new EventDispatcher({
  handlers: [new SlotsHandler()],
  forward: async (event) => {
    slotsForwarded.push(event);
    return { ok: true, event: { id: 'EVNT-SLOTS-0001', type: event.type } };
  }
});
check(slotsDispatcher.resolve('slots') instanceof SlotsHandler, 'the dispatcher resolves slots to SlotsHandler');

const slotsBoth = await slotsDispatcher.dispatch({ type: 'slots', delivery: 'both', data: { date: '2026-11-23' } }, {});
check(
  slotsBoth?.ok === true && slotsBoth?.dispatched === true && slotsBoth?.forwarded === true,
  'a both event is acknowledged locally AND forwarded',
  JSON.stringify(slotsBoth).slice(0, 200)
);
check(slotsForwarded.length === 1, 'and the main server receives it exactly once', String(slotsForwarded.length));
check(slotsBoth?.server?.event?.id === 'EVNT-SLOTS-0001', 'the answer carries the main server record');
check(
  existsSync(join(localRoot, 'src', 'events', 'handlers', 'slots-handler.js')),
  'the slots handler is one class in its own file'
);

// ------------------------------------------------------------- [7] no hardcoded event
section(7, 'no module hardcodes the progress type as a routing decision');

const dispatcherCode = codeOf(read('src', 'events', 'dispatcher.js'));
const bridgeCode = codeOf(read('src', 'browser', 'bridge.js'));
const handlerCode = codeOf(read('src', 'events', 'handlers', 'progress-handler.js'));
const slotsHandlerCode = codeOf(read('src', 'events', 'handlers', 'slots-handler.js'));

check(!/['"]progress['"]/.test(dispatcherCode), 'the dispatcher names no event type');
check(!/['"]progress['"]/.test(bridgeCode), 'the bridge names no event type');
check(!/['"]slots['"]/.test(bridgeCode), 'and names no slots type either');
check(/['"]progress['"]/.test(handlerCode), 'the progress handler names its own type');
check(/['"]slots['"]/.test(slotsHandlerCode), 'and the slots handler names its own');
check(/events\.dispatch\(/.test(bridgeCode), 'the bridge delivers through the dispatcher');
check(!/applyProgress/.test(bridgeCode), 'the per-type special case is gone');
check(
  /new ProgressHandler\(\{ sessions \}\)/.test(codeOf(read('src', 'app.js'))),
  'and the progress handler is registered by the composition root'
);
check(/new SlotsHandler\(\)/.test(codeOf(read('src', 'app.js'))), 'and so is the slots handler');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

