/**
 * Unit tests: the payload ↔ local-server bridge.
 *
 * The bridge is the whole communication layer now: Playwright exposes ONE binding per browser context,
 * and its body runs in this process. What these tests pin down:
 *
 *   - a request WITHOUT the document's token is refused before anything is read;
 *   - a request naming ANOTHER session is refused (the bridge is closure-bound to one session);
 *   - a document on a url no manifest page matches may read nothing;
 *   - a declared-variable read goes through the ONE scope resolver, for THIS session's profile;
 *   - an event goes through the ONE dispatcher, with the server's own session/execution context;
 *   - a payload cannot change the proxy of a running browser (it is a launch option).
 *
 * Run with: node test/unit/browser-bridge.test.js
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

const { createSessionBridge } = await import('../../src/browser/bridge.js');

/** The collaborators the bridge calls, as small recording fakes. */
function harness({ pageId = 'IFY-PAGE', authorized = true, frame = undefined, scopeReads = null } = {}) {
  const record = { reads: [], events: [], rotations: [], navigations: [], uploads: [], asks: [] };

  const bridge = createSessionBridge({
    sessionId: 'SESSION-BRIDGE01',
    token: 'the-token',
    executionId: () => 'EXEC-AAAA-BBBB-CCCC',
    url: () => 'https://example.test/start',
    page: (url) => (String(url).includes('example.test') ? { id: pageId, match: ['example.test'] } : null),
    // A session ALWAYS knows which local page key its documents belong to; Playwright's binding source does not.
    ...(frame === undefined ? {} : { frame }),
    dataScope: {
      forSession(sessionId) {
        record.reads.push({ sessionId });
        return {
          ok: true,
          source: 'profile',
          controller: {
            async get(input) {
              if (scopeReads) scopeReads.push(input.context ?? null);
              // WHAT THE BRIDGE ASKED FOR: `bytes` is how a file variable arrives with its contents.
              record.asks.push({ path: input.path ?? null, bytes: input.bytes === true });
              return { ok: true, path: input.path, value: 'from-the-profile' };
            }
          }
        };
      }
    },
    mail: null,
    events: {
      async dispatch(event, context) {
        record.events.push({ event, context });
        return { ok: true, type: event.type, delivery: 'local', dispatched: true, forwarded: false };
      }
    },
    sessions: {
      get: () => ({ id: 'SESSION-BRIDGE01', localProfileId: 'PROFILE-AAA-BBB-CCC', proxyId: 'P1' }),
      async pageNavigation(input) {
        record.navigations.push(input);
        return { ok: true, skipped: true, reason: 'duplicate' };
      }
    },
    payloads: {
      active: () => ({ ok: true, id: 'blsify', version: '9.9.9', record: { manifest: { pages: [] } } })
    },
    authorized: () => (authorized ? { ok: true } : { ok: false, message: 'not authorized' }),
    ops: {
      async cdpCommand() {
        return { ok: true, data: { ok: true } };
      },
      async cdpSubscribe() {
        return { ok: true, data: { ok: true } };
      },
      async cdpUnsubscribe() {
        return { ok: true, data: { ok: true } };
      },
      cdpEnabled() {
        return { ok: true, data: { ok: true } };
      },
      async upload(selector, file) {
        record.uploads.push({ selector, file });
        return { ok: true, data: { ok: true, uploaded: true } };
      },
      async open(url) {
        return { ok: true, data: { ok: true, url } };
      },
      async navigate(url) {
        return { ok: true, data: { ok: true, url } };
      },
      async reload() {
        return { ok: true, data: { ok: true } };
      }
    },
    log: { info() {}, warn() {}, problem() {} }
  });

  return { bridge, record };
}

const request = (overrides = {}) => ({
  token: 'the-token',
  use: 'variables.get',
  payload: { path: 'schema.variables.account.email' },
  url: 'https://example.test/start',
  sessionId: 'SESSION-BRIDGE01',
  ...overrides
});

async function main() {
  section(1, 'a request must carry the document’s token');
  {
    const { bridge, record } = harness();
    const denied = await bridge.request({}, request({ token: 'not-the-token' }));
    equal(denied.ok, false, 'a wrong token is refused');
    equal(denied.code, 'unauthorized', 'with the unauthorized code');
    equal(record.reads.length, 0, 'and NOTHING was read');

    const missing = await bridge.request({}, request({ token: undefined }));
    equal(missing.ok, false, 'a request with no token is refused too');
    equal(record.reads.length, 0, 'nothing was read for it either');
  }

  section(2, 'the bridge serves ONE session, and refuses a request that names another');
  {
    const { bridge, record } = harness();
    const foreign = await bridge.request({}, request({ sessionId: 'SESSION-SOMEONE-ELSE' }));
    equal(foreign.ok, false, 'a foreign session id is refused');
    equal(foreign.code, 'unauthorized', 'as unauthorized');
    equal(record.reads.length, 0, 'nothing was read for another session');

    const own = await bridge.request({}, request());
    equal(own.ok, true, 'the owning session’s request is served');
    equal(own.data, 'from-the-profile', 'with the value the scope resolver produced');
    equal(record.reads[0].sessionId, 'SESSION-BRIDGE01', 'the scope was asked for THIS session');
    // A FILE VARIABLE HAS TO ARRIVE WITH ITS BYTES: a script in the page cannot open a local path, and the
    // upload is a multipart request the PAGE sends. The payload lane therefore always asks for them.
    equal(record.asks[0]?.bytes, true, 'and the read asks for the file’s BYTES, not just its path');
  }

  section(3, 'a document on a url the manifest does not match reads nothing');
  {
    const { bridge, record } = harness();
    const outside = await bridge.request({}, request({ url: 'https://elsewhere.test/anything' }));
    equal(outside.ok, false, 'an unmatched document is refused');
    equal(outside.code, 'page_not_matched', 'with the routing code');
    equal(record.reads.length, 0, 'nothing was read');
  }

  section(3.5, 'the page key comes from the SESSION when Playwright’s source carries none');
  {
    // Playwright calls a binding with `{ context, page, frame }` — there is no tab id in it. The run is
    // keyed by the session's own local page key, so a declared read must be authorized against THAT.
    const reads = [];
    const { bridge } = harness({ frame: () => ({ tabId: 7, frameId: 0 }), scopeReads: reads });
    const answer = await bridge.request({ page: {}, frame: {} }, request());
    equal(answer.ok, true, 'the read is served');
    equal(reads.length, 1, 'the scope saw exactly one read');
    equal(reads[0].tabId, 7, 'authorized against the session’s own page key', JSON.stringify(reads[0]));
    equal(reads[0].frameId, 0, 'on the main frame');

    // …and a source that DOES name a page keeps winning, for a future multi-tab binding.
    const hinted = [];
    const second = harness({ frame: () => ({ tabId: 7, frameId: 0 }), scopeReads: hinted });
    await second.bridge.request({ tabId: 12, frameId: 3 }, request());
    equal(hinted[0].tabId, 12, 'an explicit source key wins', JSON.stringify(hinted[0]));
    equal(hinted[0].frameId, 3, 'including the frame');

    // A session that reports no frame at all still answers — the read is simply not page-scoped.
    const bare = [];
    const third = harness({ scopeReads: bare });
    const loose = await third.bridge.request({}, request());
    equal(loose.ok, true, 'a session with no page key still serves');
    equal(bare[0].tabId, null, 'with no page key claimed', JSON.stringify(bare[0]));
  }

  section(4, 'events go through the ONE dispatcher, with the SERVER’s context');
  {
    const { bridge, record } = harness();
    const answer = await bridge.request(
      {},
      request({
        use: 'event.send',
        payload: { type: 'progress', name: 'EVNT-AAAA-BBBB', data: { status: 'working' }, sessionId: 'forge' }
      })
    );
    equal(answer.ok, true, 'the event was accepted');
    equal(record.events.length, 1, 'the dispatcher saw exactly one event');
    const sent = record.events[0];
    equal(sent.event.type, 'progress', 'the payload’s type');
    equal(sent.event.name, 'EVNT-AAAA-BBBB', 'the payload’s name');
    equal(sent.event.sessionId, 'SESSION-BRIDGE01', 'the SESSION is the server’s, not the payload’s claim');
    equal(sent.event.executionId, 'EXEC-AAAA-BBBB-CCCC', 'and so is the execution id');
    equal(sent.context.pageId, 'IFY-PAGE', 'the page comes from the manifest');
    // THE FRAME TRAVELS TOO, because the forward path authorizes with the shared rule — which decides on
    // the SENDER's tab and frame. Without these two, a `server`/`both` event is refused with
    // "the request has no tab context" before the main server is ever asked.
    equal(sent.context.tabId ?? null, null, 'the frame comes from the session (no page key, so null here)');
    equal(sent.context.frameId, 0, 'and its frame id is the main frame');
  }

  section(4.5, 'a session WITH a page key sends its frame with the event, not a blank one');
  {
    const { bridge, record } = harness({ frame: () => ({ tabId: 7, frameId: 2 }) });
    const answer = await bridge.request({}, request({
      use: 'event.send',
      payload: { type: 'progress', name: 'EVNT-AAAA-BBBB', data: { status: 'working' } }
    }));
    equal(answer.ok, true, 'the event was accepted');
    equal(record.events[0].context.tabId, 7, 'the dispatcher is given the session’s own page key');
    equal(record.events[0].context.frameId, 2, 'and the frame the request came from');
  }

  section(5, 'a proxy is a LAUNCH OPTION: it travels as an `actions` event, never as a request of its own');
  {
    const { bridge, record } = harness();

    // THE DEDICATED REQUEST IS GONE.
    const retired = await bridge.request({}, request({ use: 'proxy.rotate', payload: { reason: 'blocked' } }));
    equal(retired.ok, false, 'proxy.rotate is no longer served');
    equal(retired.code, 'unknown_request', 'and says so by name');
    equal(record.rotations.length, 0, 'nothing reached the session manager');

    // THE REPLACEMENT: one `actions` event, dispatched exactly like any other.
    const rotating = await bridge.request(
      {},
      request({
        use: 'event.send',
        payload: { type: 'actions', data: { lan: 'proxy', action: 'rotation', data: { reason: 'blocked' } } }
      })
    );
    equal(rotating.ok, true, 'an `actions` event is served');
    equal(record.events[0]?.event?.type, 'actions', 'and reaches the dispatcher as that type');
    equal(record.events[0]?.event?.data?.lan, 'proxy', 'with its class');
    equal(record.events[0]?.event?.data?.action, 'rotation', 'its action');
    equal(record.events[0]?.context?.sessionId, 'SESSION-BRIDGE01', 'under this bridge’s session');

    const set = await bridge.request({}, request({ use: 'proxy.set', payload: { proxy: { server: 'http://x' } } }));
    equal(set.ok, false, 'setting a proxy in place is refused');
    equal(set.code, 'not_supported', 'with a clear code');
    const clear = await bridge.request({}, request({ use: 'proxy.clear', payload: {} }));
    equal(clear.ok, false, 'clearing a proxy in place is refused too');
  }

  section(6, 'an SPA route change is REPORTED and the server decides');
  {
    const { bridge, record } = harness();
    const reported = await bridge.request(
      {},
      request({ use: 'navigation.report', payload: { transition: 'spa' }, url: 'https://example.test/step-2' })
    );
    equal(reported.ok, true, 'the report was accepted');
    equal(record.navigations[0].url, 'https://example.test/step-2', 'with the url the document is on');
    equal(record.navigations[0].sessionId, 'SESSION-BRIDGE01', 'for this session');
    equal(reported.data.skipped, true, 'and the server’s own decision is returned');
  }

  section(7, 'an unknown use is refused, and so is an unusable request');
  {
    const { bridge } = harness();
    equal((await bridge.request({}, request({ use: 'fs.read' }))).code, 'unknown_request', 'an unknown use is refused');
    equal((await bridge.request({}, null)).code, 'invalid_request', 'a null request is refused');
  }

  section(8, 'the local authorization gate runs before anything else');
  {
    const { bridge, record } = harness({ authorized: false });
    const denied = await bridge.request({}, request());
    equal(denied.ok, false, 'an unauthorized client is refused');
    equal(denied.code, 'unauthorized', 'with the unauthorized code');
    equal(record.reads.length, 0, 'and nothing was read');
  }

  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((error) => {
  console.log(`  FAIL  the suite crashed: ${error?.message ?? error}`);
  process.exitCode = 1;
});

