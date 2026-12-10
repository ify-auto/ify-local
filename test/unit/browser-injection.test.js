/**
 * Unit tests: the document-start injection and the payload's bridge.
 *
 * THE INJECTION IS EVALUATED FOR REAL, in a `node:vm` context that stands in for a document: the
 * composed init script is the SAME TEXT Playwright registers, so what runs here is what runs in the
 * page's main world. These checks are therefore about the contract itself:
 *
 *   - the manifest's `pages`/`match`/`script` decide which scripts run, in manifest order;
 *   - the matching rule is the SAME substring rule `payload/pages.js` implements (locked, not assumed);
 *   - `IFY` exists BEFORE the first payload statement, and the payload can use it immediately;
 *   - every request reaches the bridge WITH the session's token;
 *   - a document runs the payload ONCE, however many times the script is evaluated.
 *
 * The real-Chrome proof (a payload executing BEFORE the site's own inline script) lives in
 * `test/integration/browser-live.test.js`.
 *
 * Run with: node test/unit/browser-injection.test.js
 */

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

const { initScript, planFor, PROBE } = await import('../../src/browser/inject.js');
const { matchPage, resolvePage } = await import('../../src/payload/pages.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');

/** The active payload shape the runtime consumes. */
const ACTIVE = {
  ok: true,
  id: 'blsify',
  version: '9.9.9',
  record: {
    manifest: {
      id: 'blsify',
      version: '9.9.9',
      schema: {
        variables: { account: { email: { type: 'string', required: true } } },
        events: [{ type: 'progress', delivery: 'local' }]
      },
      pages: [
        {
          id: 'IFY-PAGE',
          target: 'https://example.test/start',
          match: ['example.test'],
          script: ['FIRST', 'SECOND']
        }
      ]
    },
    scripts: {
      FIRST: 'window.__order = (window.__order || []).concat("FIRST"); window.__sawFacade = typeof window.IFY;',
      SECOND: 'window.__order = (window.__order || []).concat("SECOND");'
    }
  }
};

/** A `node:vm` sandbox that behaves enough like a document for the init script. */
function sandbox(href, { onRequest = () => ({ ok: true, data: null }) } = {}) {
  const requests = [];
  /**
   * THE NATIVE BINDING, as the page sees it: it takes ONE string, returns NOTHING, and the answer arrives
   * later through the delivery hook the facade installs — the same shape Chrome's `Runtime.addBinding`
   * produces (see `src/browser/manager.js`).
   */
  const window = {
    __ifyBridge: (payload) => {
      const message = JSON.parse(String(payload));
      requests.push(message.request);
      Promise.resolve(onRequest(message.request)).then((answer) => {
        if (typeof window.__ifyDeliver === 'function') {
          window.__ifyDeliver('RSP', 'response', { id: message.id, answer });
        }
      });
      return undefined;
    }
  };
  const context = {
    window,
    location: { href },
    history: {
      pushState() {},
      replaceState() {}
    },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      documentElement: {}
    },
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
  return { context, window, requests };
}

async function main() {
  section(1, 'the plan is a projection of the manifest, and nothing else');
{
  const plan = planFor(ACTIVE);
  equal(plan.pages.length, 1, 'one declared page');
  equal(plan.pages[0].id, 'IFY-PAGE', 'the page keeps its id');
  equal(plan.pages[0].script.join(','), 'FIRST,SECOND', 'the script ORDER is the manifest order');
  equal(Object.keys(plan.scripts).join(','), 'FIRST,SECOND', 'only the scripts the page names travel');
  equal(plan.payloadId, 'blsify', 'the payload identity travels');
  equal(plan.payloadVersion, '9.9.9', 'and its version');
  check(plan.variables.includes('schema.variables.account.email'), 'the declared variable paths are listed');
  equal(plan.events[0].type, 'progress', 'the declared events are listed');

  const empty = planFor({ ok: false });
  equal(empty.pages.length, 0, 'no active payload means no plan');
}

section(2, 'the matching rule is the one payload/pages.js implements');
{
  const pages = ACTIVE.record.manifest.pages;
  const urls = [
    'https://example.test/start',
    'https://example.test/elsewhere?x=1',
    'https://sub.example.test/',
    'https://other.test/',
    '',
    'not a url'
  ];
  let same = true;
  for (const url of urls) {
    const mine = matchPage(url, pages);
    const routed = resolvePage(url, pages, ACTIVE.record.scripts);
    const expected = routed.ok === true ? routed.page.id : null;
    if ((mine?.id ?? null) !== expected) same = false;
  }
  check(same, 'matchPage() and resolvePage() agree on every url sampled');
}

section(3, 'the document runs the payload exactly once, in order, with IFY already installed');
{
  const { context, window } = sandbox('https://example.test/start');
  const source = initScript({ plan: planFor(ACTIVE), sessionId: 'SESSION-TEST0001', token: 'token-1' });

  const started = vm.runInNewContext(source, context);
  equal(started, true, 'the document started the payload');

  const record = window.__ifyDocument;
  check(record !== null && typeof record === 'object', 'the document keeps an install record');
  equal(record.sessionId, 'SESSION-TEST0001', 'the record names the session');
  equal(record.pageId, 'IFY-PAGE', 'and the manifest page it matched');
  equal(record.executionId, null, 'no execution id until the server mints one');

  const outcome = await record.done;
  equal(outcome.ok, true, 'both scripts completed');
  equal(window.__sawFacade, 'object', 'IFY existed BEFORE the first payload statement ran');
  equal((window.__order ?? []).join(','), 'FIRST,SECOND', 'they ran in MANIFEST ORDER');
  equal(record.state, 'done', 'the record says the document is done');

  // A SECOND evaluation (a re-injected script, a repeated init) does nothing.
  const again = vm.runInNewContext(source, context);
  equal(again, false, 'a second evaluation refuses to run the payload again');
  equal((window.__order ?? []).join(','), 'FIRST,SECOND', 'and nothing ran twice');

  const probe = vm.runInNewContext(PROBE, context);
  equal(probe.installed.pageId, 'IFY-PAGE', 'the probe reports the document’s own record');
  equal(probe.installed.state, 'done', 'including its outcome');
}

section(4, 'a page the manifest does not match runs nothing');
{
  const { context, window } = sandbox('https://other.test/');
  const source = initScript({ plan: planFor(ACTIVE), sessionId: 'SESSION-TEST0002', token: 'token-2' });
  const started = vm.runInNewContext(source, context);
  equal(started, false, 'an unmatched document starts nothing');
  check(window.__ifyDocument === undefined, 'and keeps no record');
  check(window.IFY === undefined, 'and gets no facade');
}

section(4.5, 'the payload may call IFY BEFORE Playwright has installed the binding');
{
  // THE ORDER PLAYWRIGHT REALLY USES: its binding script and ours are both document-start scripts, and
  // ours can run first. A payload that reports at document_start must therefore WAIT for the binding
  // briefly, not be told the runtime is not attached. This is the exact failure an operator saw
  // ("progress not reported : … no Playwright bridge").
  const { context, requests } = sandbox('https://example.test/start');
  // No bridge yet — it arrives 60 ms later, like Chrome installing the native binding.
  setTimeout(() => {
    context.window.__ifyBridge = (payload) => {
      const message = JSON.parse(String(payload));
      requests.push(message.request);
      Promise.resolve({ ok: true, data: { echoed: message.request.use } }).then((answer) => {
        context.window.__ifyDeliver('RSP', 'response', { id: message.id, answer });
      });
      return undefined;
    };
  }, 60);

  const active = {
    ok: true,
    id: 'blsify',
    version: '1.0.0',
    record: {
      manifest: {
        schema: { events: [{ type: 'progress' }] },
        pages: [{ id: 'P', match: ['example.test'], script: ['REPORT'] }]
      },
      scripts: {
        // A document-start report, exactly as the real payload does it (`IFY` IS `window.IFY` in a page).
        REPORT: 'window.__report = window.IFY.event.send("progress", { step: 1 }).then(function () { return "ok"; }, function (e) { return e.code + ": " + e.message; });'
      }
    }
  };

  vm.runInNewContext(initScript({ plan: planFor(active), sessionId: 'S-LATE', token: 'late-token' }), context);
  const outcome = await context.window.__ifyDocument.done;
  equal(outcome.ok, true, 'the payload script itself ran');

  const verdict = await context.window.__report;
  equal(verdict, 'ok', 'and its FIRST call reached the runtime once the binding appeared', String(verdict));
  equal(requests.length, 1, 'exactly one request crossed the bridge', String(requests.length));
  equal(requests[0].use, 'event.send', 'the call the payload made');
  equal(requests[0].token, 'late-token', 'carrying this document’s token');
}

section(4.6, 'a document that never gets a binding is still refused, by name');
{
  const { context } = sandbox('https://example.test/start');
  // The sandbox installs a bridge by default; this case is "there is none at all".
  delete context.window.__ifyBridge;
  const active = {
    ok: true,
    id: 'blsify',
    version: '1.0.0',
    record: {
      manifest: {
        schema: { events: [{ type: 'progress' }] },
        pages: [{ id: 'P', match: ['example.test'], script: ['REPORT'] }]
      },
      scripts: {
        // A short timeout, so the suite does not wait the production wait out.
        REPORT: 'window.__report = window.IFY.event.send("progress", { step: 1 }).then(function () { return "ok"; }, function (e) { return e.code; });'
      }
    }
  };
  vm.runInNewContext(initScript({ plan: planFor(active), sessionId: 'S-NONE', token: 't', timeoutMs: 300 }), context);
  // The payload runs asynchronously (an AsyncFunction), so wait for the run before reading its state.
  await context.window.__ifyDocument.done;
  const report = context.window.__report;
  check(report !== undefined && typeof report.then === 'function', 'the payload made its report');
  const verdict = await report;
  equal(verdict, 'bridge_unavailable', 'the refusal keeps its code', String(verdict));
}

section(5, 'a failing script stops the sequence and is named');
{
  const active = {
    ok: true,
    id: 'blsify',
    version: '1.0.0',
    record: {
      manifest: {
        pages: [{ id: 'P', match: ['fail.test'], script: ['BOOM', 'NEVER'] }]
      },
      scripts: {
        BOOM: 'throw Object.assign(new Error("boom"), { code: "script_failed" });',
        NEVER: 'window.__ranNever = true;'
      }
    }
  };
  const { context, window } = sandbox('https://fail.test/');
  vm.runInNewContext(initScript({ plan: planFor(active), sessionId: 'S', token: 't' }), context);
  const outcome = await window.__ifyDocument.done;
  equal(outcome.ok, false, 'the run failed');
  equal(outcome.script, 'BOOM', 'the failing script is NAMED');
  equal(window.__ranNever, undefined, 'the script after it never ran');
  equal(window.__ifyDocument.state, 'failed', 'the record says it failed');
}

  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((error) => {
  console.log(`  FAIL  the suite crashed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
