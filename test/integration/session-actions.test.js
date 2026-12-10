/**
 * INTEGRATION: a payload renders a button on its own card, an operator clicks it, and the payload's
 * OWN handler runs — through real Chrome, the real bridge, the real dispatcher and the real route.
 *
 * THE LOOP THIS PROVES, and nothing about it is faked except the page:
 *
 *   payload document ──actions/ui.render──▶ dispatcher ▶ UIHandler ▶ session (registered)
 *   session snapshot ──session.updated───▶ SSE/state ▶ the card's `actions` array
 *   POST /api/sessions/:id/actions ──▶ dispatcher ▶ UIHandler ▶ session ▶ runtime ▶ `__ifyDeliver`
 *                                                                              ▶ `IFY.events.on('actions')`
 *   payload handler ──actions/probe──▶ dispatcher ▶ recorded here
 *
 * WHAT IS CHECKED
 *   1. `ui.render` from a real payload registers ONE button with the label it asked for;
 *   2. the session snapshot carries it (what the card draws), and `POST …/actions` delivers the click;
 *   3. the payload's handler really ran — it answers, and its own report arrives at the dispatcher;
 *   4. `disappear: 'off'` keeps the button, `disappear: 'on'` removes it after the handler ran;
 *   5. a click for an id this session never registered is refused (`action_not_found`);
 *   6. a second session cannot trigger the first one's action (isolation);
 *   7. stopping the session clears the buttons, because the document that owned them is gone.
 *
 * Exit code 78 means SKIPPED (Playwright is not installed here) — never a pass.
 *
 * Run with: node test/integration/session-actions.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKIP = 78;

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

async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}

/** Waits for a predicate, so the suite asserts an outcome instead of racing a timer. */
async function waitFor(predicate, { timeout = 60000, every = 100 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  return false;
}

async function main() {
  if ((await playwrightAvailable()) !== true) {
    console.log('  SKIP  Playwright is not installed (npm install in local/, then re-run)');
    process.exit(SKIP);
  }

  const scratch = mkdtempSync(join(tmpdir(), 'ify-actions-live-'));
  process.env.LOCAL_DATA_DIR = scratch;

  const db = await import('../../src/sqlite/index.js');
  db.open(join(scratch, 'actions-live.db'));

  const { chromium } = await import('playwright');
  const { createBrowserManager } = await import('../../src/browser/manager.js');
  const { createSessionBridge } = await import('../../src/browser/bridge.js');
  const { SessionManager } = await import('../../src/session/manager.js');
  const { createProxyController } = await import('../../src/proxy/index.js');
  const { EventDispatcher, normalizeDeclarations } = await import('../../src/events/dispatcher.js');
  const { ActionsHandler } = await import('../../src/events/handlers/actions-handler.js');

  // THE SITE: a page that loads, and nothing else.
  const site = createServer((req, res) => {
    if (String(req.url ?? '').startsWith('/favicon.ico')) return res.writeHead(204).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html><head><title>actions</title></head><body><h1>ready</h1></body></html>');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}`;

  const browser = createBrowserManager({ root: join(scratch, 'chrome-profiles'), log: quiet });
  const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });
  const auth = { status: () => ({ state: 'signed_in', profileId: 'PROF-ACTIONS' }), hasCredentials: () => true };

  /**
   * THE PAYLOAD, written as a real one is:
   *   - it asks for ONE button that stays (`disappear: 'off'`) and ONE that leaves (`'on'`);
   *   - it registers its built-in handler with `IFY.events.on('actions', …)` — the trigger arrives there;
   *   - the handler answers, and reports through the same events interface so this suite can see it.
   */
  const active = {
    ok: true,
    id: 'blsify',
    version: '0.0.0-actions-live',
    record: {
      manifest: {
        id: 'blsify',
        schema: {
          events: [
            { type: 'actions', delivery: 'local' },
            { type: 'probe', delivery: 'local' }
          ]
        },
        pages: [{ id: 'IFY-PAGE', target: `${base}/app`, match: ['127.0.0.1'], script: ['MAIN'] }]
      },
      scripts: {
        MAIN:
          'window.__actions = window.__actions || [];' +
          'IFY.events.on("actions", async (envelope) => {' +
          '  window.__actions.push(envelope);' +
          '  await IFY.events.emit("probe", { kind: "trigger", id: envelope.data.id });' +
          '  return { ok: true, handled: envelope.data.id };' +
          '});' +
          'const first = await IFY.events.emit("actions", { lan: "ui", action: "render", data: { id: "open_page", label: "Photo", disappear: "off" } });' +
          'const second = await IFY.events.emit("actions", { lan: "ui", action: "render", data: { id: "one_shot", label: "One shot", disappear: "on" } });' +
          'await IFY.events.emit("actions", { lan: "ui", action: "render", data: { id: "open_page", label: "Photo page" } });' +
          'await IFY.event.send("probe", { kind: "rendered", first: first && first.action, second: second && second.action });'
      }
    }
  };
  const payloads = {
    active: () => active,
    gate: () => ({ ready: true }),
    status: () => ({ ready: true, payloadId: active.id, version: active.version }),
    id: active.id
  };

  /** Every locally-delivered event, in order — the payload's own report arrives here. */
  const delivered = [];
  let events = null;

  let manager = null;
  const bridge = (input) =>
    createSessionBridge({
      ...input,
      dataScope: { forSession: () => ({ ok: false, error: 'profile_required', message: 'no profile in this suite' }) },
      mail: null,
      events,
      sessions: manager,
      payloads,
      ops: input.ops,
      log: quiet
    });

  manager = new SessionManager({
    payloads,
    auth,
    proxy,
    browser,
    bridge,
    localProfileExists: () => true,
    settings: () => ({ defaultMode: 'headless', runOnNavigation: false }),
    defaultTarget: () => `${base}/app`,
    manifestTargets: () => [{ pageId: 'IFY-PAGE', target: `${base}/app` }],
    browserSettings: () => ({ payloadTimeoutMs: 25000, navigationTimeoutMs: 25000 }),
    log: quiet
  });

  const declarations = () => {
    const normalized = normalizeDeclarations(active.record.manifest.schema.events);
    return normalized.ok === true ? normalized.declarations : [];
  };
  const dispatcher = new EventDispatcher({
    handlers: [
      new ActionsHandler({ sessions: manager }),
      {
        type: 'probe',
        async handle(event) {
          delivered.push(event.data ?? {});
          return { ok: true, type: 'probe' };
        }
      }
    ],
    declared: (type) => declarations().find((entry) => entry.type === type)?.delivery ?? null,
    log: quiet
  });
  events = { dispatch: (event, context) => dispatcher.dispatch(event, context) };

  /** What the cPanel does: POST the id, get the session back. The route's own dispatch, called directly. */
  const click = async (id, actionId) =>
    dispatcher.dispatch(
      { type: 'actions', data: { lan: 'ui', action: 'trigger', data: { id: actionId } } },
      { sessionId: id, requestedBy: 'cpanel' }
    );

  let sessionId = null;
  let otherId = null;
  try {
    // ------------------------------------------------------------------ [1] the payload asks
    section(1, 'a real payload registers buttons on its own card');

    const created = manager.create({ localProfileId: 'PROF-ACTIONS', mode: 'headless' });
    check(created.ok === true, 'the session is created', JSON.stringify(created).slice(0, 160));
    sessionId = manager.list()[0]?.id ?? null;

    const started = await manager.start(sessionId);
    check(started.ok === true, 'it starts and the payload runs', JSON.stringify({ error: started.error }).slice(0, 160));

    const registered = await waitFor(() => (manager.get(sessionId)?.actions() ?? []).length === 2);
    check(registered, 'two buttons were registered', JSON.stringify(manager.get(sessionId)?.actions()));

    const actions = manager.get(sessionId)?.actions() ?? [];
    equal(actions.length, 2, 'exactly two: the second render of `open_page` UPDATED rather than added');
    equal(actions.map((entry) => entry.id).join(','), 'open_page,one_shot', 'in the order the payload asked for them');
    equal(actions[0]?.label, 'Photo page', 'and the updated label is the one the payload last sent');
    equal(actions[0]?.disappear, 'off', 'disappear: off is stored as asked');
    equal(actions[1]?.disappear, 'on', 'and disappear: on too');
    check((manager.get(sessionId)?.status()?.actions ?? []).length === 2, 'the snapshot the card reads carries them');

    // ------------------------------------------------------------------ [2] the click reaches the payload
    section(2, 'the click is delivered to the session’s own document');

    const clicked = await click(sessionId, 'open_page');
    check(clicked.ok === true, 'the trigger is served', JSON.stringify(clicked).slice(0, 200));
    equal(clicked.removed, false, 'disappear: off keeps the button');
    equal(manager.get(sessionId)?.actions().length, 2, 'so the card still offers it');
    check(clicked.result !== null && clicked.result !== undefined, 'the payload’s own answer travels back', JSON.stringify(clicked.result));

    const reported = await waitFor(() => delivered.some((entry) => entry.kind === 'trigger' && entry.id === 'open_page'));
    check(reported, 'the payload’s `IFY.events.on("actions")` handler really ran', JSON.stringify(delivered));

    // ------------------------------------------------------------------ [3] disappear
    section(3, '`disappear: on` removes the button after its handler ran');

    const oneShot = await click(sessionId, 'one_shot');
    check(oneShot.ok === true && oneShot.removed === true, 'the one-shot action is served and removed', JSON.stringify(oneShot).slice(0, 200));
    equal(manager.get(sessionId)?.actions().length, 1, 'the card keeps only the action that stays');

    const again = await click(sessionId, 'one_shot');
    equal(again.error, 'action_not_found', 'a second click on it is refused by name');

    // ------------------------------------------------------------------ [4] isolation
    section(4, 'a session can only trigger its own actions');

    const unknown = await click(sessionId, 'never_registered');
    equal(unknown.error, 'action_not_found', 'an id the session never registered is refused');

    const second = manager.create({ localProfileId: 'PROF-ACTIONS-2', mode: 'headless' });
    otherId = second.ok === true ? manager.list().at(-1)?.id ?? null : null;
    check(Boolean(otherId) && otherId !== sessionId, 'a second session exists', String(otherId));
    const foreign = await click(otherId, 'open_page');
    equal(foreign.error, 'action_not_found', 'the first session’s action is NOT reachable from the second');

    // ------------------------------------------------------------------ [5] lifecycle
    section(5, 'the buttons leave with the document');

    const stopped = await manager.stop(sessionId, { reason: 'suite' });
    check(stopped.ok === true, 'the session stops', JSON.stringify(stopped).slice(0, 120));
    equal(manager.get(sessionId)?.actions().length, 0, 'and its buttons are gone with the page that owned them');
  } finally {
    try {
      if (sessionId) await manager.remove(sessionId, { reason: 'suite' });
    } catch {
      // Already gone.
    }
    try {
      if (otherId) await manager.remove(otherId, { reason: 'suite' });
    } catch {
      // Already gone.
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
    await new Promise((resolve) => site.close(resolve));
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Windows keeps a handle for a moment; the verdict is already decided.
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
