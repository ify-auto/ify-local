/**
 * Unit test: the session's EGRESS GUARD — "no proxy" and "a proxy that is gone" must stop being the same thing.
 *
 * THE BUG THIS PINS. `null` used to reach the launch and the relay for both cases, and the relay reads `null` as
 * the deliberate decision to run DIRECT. So a session whose proxy record had been deleted launched anyway, the
 * card kept naming the proxy, and the site saw this machine's own address. Nothing failed loudly.
 *
 * WHAT IS REAL HERE: `src/browser/runtime.js` as the client loads it, and the browser manager stub it is given.
 * WHAT IS NOT: Chrome. The manager records every launch it is asked for and refuses it, which is enough to prove
 * the guard runs BEFORE a browser, a relay or a port exists.
 *
 * Run with: node test/unit/session-egress-guard.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBrowserRuntime } from '../../src/browser/runtime.js';

const here = dirname(fileURLToPath(import.meta.url));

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

const PROXY = Object.freeze({
  id: 'PRX-AAAA1111',
  scheme: 'http',
  host: '10.0.0.1',
  port: 8080,
  username: 'operator',
  password: 'secret'
});

const ACTIVE_PAYLOAD = {
  ok: true,
  id: 'PAYLOAD-1',
  version: '1.0.0',
  record: { manifest: { pages: [{ id: 'home', url: 'https://example.test/' }] } }
};

/**
 * A runtime wired to stubs.
 *
 * `launches` collects every `browser.open()` the runtime asks for, so a refusal can be proved by its ABSENCE —
 * and a direct launch can be proved by the `proxy: null` it carried.
 */
function makeRuntime({ connection = null, selection = null, egress = null } = {}) {
  const launches = [];
  const logs = [];
  const browser = {
    open: (options) => {
      launches.push(options);
      return { ok: false, error: 'launch_refused_by_stub', message: 'the stub does not launch a browser' };
    },
    close: async () => ({ ok: true }),
    contextOf: () => null,
    isRunning: () => false,
    ...(egress ? { egressOf: () => egress } : {})
  };
  const runtime = createBrowserRuntime({
    payloads: {
      active: () => ACTIVE_PAYLOAD,
      status: () => ({ payloadId: 'PAYLOAD-1', version: '1.0.0', ready: true })
    },
    browser,
    bridge: () => ({ request: async () => ({ ok: true }) }),
    mode: 'headless',
    startingTabId: 7,
    sessionId: () => 'SESSION-AAAA1111',
    proxyConnection: () => connection,
    proxySelection: () => selection,
    settings: () => ({}),
    targets: () => [],
    log: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), problem: (...args) => logs.push(args) }
  });
  return { runtime, launches, logs };
}

// ------------------------------------------------------------------ [1] the decision
section(1, 'the egress is a DECISION: direct, resolved, or refused — never a bare null');

const direct = makeRuntime({ connection: null, selection: null });
const directEgress = direct.runtime.status().browser.egress;
check(directEgress.proxyId === null, 'a session with no proxy selects nothing', JSON.stringify(directEgress));
check(directEgress.direct === null && directEgress.healthy === null, 'and claims no relay it does not have');
check(directEgress.upstreamId === null, 'so there is no upstream to report');

const through = makeRuntime({ connection: PROXY, selection: PROXY.id });
const throughEgress = through.runtime.status().browser.egress;
check(throughEgress.proxyId === PROXY.id, 'a session with a proxy reports the one it selected', JSON.stringify(throughEgress));
check(throughEgress.direct === null, 'and does not claim direct while nothing is running');

// ------------------------------------------------------------------ [2] open() refuses first
section(2, 'a proxy that cannot be resolved refuses the LAUNCH: no browser, no relay, no port');

const unresolved = makeRuntime({ connection: null, selection: 'PRX-GONE0000' });
const refused = await unresolved.runtime.open();
check(refused.ok === false, 'the launch is refused', JSON.stringify(refused));
check(refused.error === 'proxy_unavailable', 'with the pool’s own error code', String(refused.error));
check(refused.reason === 'proxy_unresolved', 'and the reason that separates it from a bad request', String(refused.reason));
check(refused.proxyId === 'PRX-GONE0000', 'naming the proxy that is gone', String(refused.proxyId));
check(
  /never run direct/i.test(String(refused.message)),
  'the sentence says the session will not go out direct',
  String(refused.message)
);
check(unresolved.launches.length === 0, 'NO browser was launched', String(unresolved.launches.length));
check(unresolved.runtime.isOpen === false, 'and the runtime is not open');
check(
  unresolved.logs.some((entry) => entry[1]?.step === 'egress-unresolved'),
  'the refusal is logged as such, not swallowed'
);

const unknownSession = makeRuntime({ connection: PROXY, selection: PROXY.id });
const noPayload = createBrowserRuntime({
  payloads: { active: () => ({ ok: false, error: 'no_payload', message: 'no payload is active' }), status: () => ({}) },
  browser: { open: () => ({ ok: true }), isRunning: () => false },
  bridge: () => ({ request: async () => ({ ok: true }) }),
  sessionId: () => 'SESSION-AAAA1111',
  proxyConnection: () => null,
  proxySelection: () => 'PRX-GONE0000'
});
const blocked = await noPayload.open();
check(blocked.error === 'no_payload', 'a payload gate is decided before the egress, and before a browser', String(blocked.error));
check(unknownSession.launches.length === 0, 'nothing was launched for either refusal');

// ------------------------------------------------------------------ [3] applyProxy()
section(3, 'applyProxy() never claims a move it did not make');

const applying = makeRuntime({ connection: null, selection: 'PRX-GONE0000' });
const applyRefused = await applying.runtime.applyProxy();
check(applyRefused.ok === false, 'moving onto a proxy that is gone is refused', JSON.stringify(applyRefused));
check(applyRefused.reason === 'proxy_unresolved', 'with the same reason the launch uses', String(applyRefused.reason));
check(
  applying.runtime.status().browser.proxy === null,
  'and nothing is recorded as applied',
  String(applying.runtime.status().browser.proxy)
);

const resolved = makeRuntime({ connection: PROXY, selection: PROXY.id });
const applied = await resolved.runtime.applyProxy();
check(applied.ok === true && applied.applied === PROXY.id, 'a resolved proxy is recorded', JSON.stringify(applied));
check(applied.scope === 'session-profile', 'and applied by the next launch, since no browser is running', String(applied.scope));

const again = await resolved.runtime.applyProxy();
check(again.unchanged === true, 'applying the same one again is a no-op, not a second move', JSON.stringify(again));

const forced = await resolved.runtime.applyProxy({ force: true });
check(forced.ok === true && forced.unchanged !== true, 'unless the caller forces it', JSON.stringify(forced));

const backToDirect = makeRuntime({ connection: null, selection: null });
const cleared = await backToDirect.runtime.applyProxy();
check(cleared.ok === true && cleared.applied === null, 'a session with no proxy applies DIRECT, deliberately', JSON.stringify(cleared));

// ------------------------------------------------------------------ [4] clearProxy()
section(4, 'clearProxy() cannot turn a proxy session into a direct one');

const stubborn = makeRuntime({ connection: null, selection: 'PRX-GONE0000' });
const clearRefused = await stubborn.runtime.clearProxy();
check(clearRefused.ok === false, 'the clear is refused while a proxy is still selected', JSON.stringify(clearRefused));
check(clearRefused.reason === 'proxy_required', 'with its own reason', String(clearRefused.reason));
check(
  stubborn.logs.some((entry) => entry[1]?.step === 'egress-clear-refused'),
  'and the refusal is logged rather than written into the decision'
);

const empty = makeRuntime({ connection: null, selection: null });
const nothingToClear = await empty.runtime.clearProxy();
check(nothingToClear.ok === true && nothingToClear.unchanged === true, 'a session that never had one has nothing to clear', JSON.stringify(nothingToClear));

// ------------------------------------------------------------------ [5] reveal()
section(5, 'reveal() takes the same guard: a window is never opened on an egress that is gone');

const revealing = makeRuntime({ connection: null, selection: 'PRX-GONE0000' });
const revealRefused = await revealing.runtime.reveal();
check(revealRefused.ok === false, 'showing the browser is refused when there is nothing to show', JSON.stringify(revealRefused));
check(revealRefused.error === 'browser_unavailable', 'with the state it is actually in', String(revealRefused.error));
check(revealing.launches.length === 0, 'and no browser is started', String(revealing.launches.length));

// THE HANDOFF LAUNCHES A NEW PROCESS, so the guard has to sit INSIDE it — before `browser.open()`, not after.
const runtimeSource = readFileSync(join(here, '..', '..', 'src', 'browser', 'runtime.js'), 'utf8');
const revealBody = runtimeSource.slice(runtimeSource.indexOf('async function reveal()'), runtimeSource.indexOf('async function reveal()') + 2400);
check(/const egress = desiredEgress\(\);/.test(revealBody), 'reveal() asks the same egress question a launch does');
check(
  revealBody.indexOf('desiredEgress()') >= 0 && revealBody.indexOf('desiredEgress()') < revealBody.indexOf('browser.open('),
  'and asks it BEFORE it opens the window'
);
check(/egress\.ok !== true/.test(revealBody) && /refusal\(egress\.error/.test(revealBody), 'refusing by the same code and reason');

// ------------------------------------------------------------------ [6] the reported egress
section(6, 'the snapshot reports the egress the relay is really dialling — and shows a disagreement');

const mismatch = makeRuntime({
  connection: PROXY,
  selection: PROXY.id,
  egress: { relay: { listening: true, upstreamId: null, direct: true, port: 41_234, url: 'http://127.0.0.1:41234' } }
});
const mismatched = mismatch.runtime.status().browser.egress;
check(mismatched.proxyId === PROXY.id, 'the configured egress is the selected proxy', JSON.stringify(mismatched));
check(mismatched.upstreamId === null, 'the applied egress is what the relay dials — nothing', JSON.stringify(mismatched));
check(mismatched.direct === true, 'which is DIRECT while a proxy is selected', String(mismatched.direct));
check(mismatched.healthy === false, 'and that disagreement is reported as UNHEALTHY, not hidden', String(mismatched.healthy));
check(mismatched.relay?.port === 41_234, 'with the relay port a surface can name', JSON.stringify(mismatched.relay));

const agreed = makeRuntime({
  connection: PROXY,
  selection: PROXY.id,
  egress: { relay: { listening: true, upstreamId: PROXY.id, direct: false, port: 41_235, url: 'http://127.0.0.1:41235' } }
});
const healthy = agreed.runtime.status().browser.egress;
check(
  healthy.upstreamId === PROXY.id && healthy.direct === false && healthy.healthy === true,
  'when the relay dials the selected proxy, the egress is healthy',
  JSON.stringify(healthy)
);

const directRunning = makeRuntime({
  connection: null,
  selection: null,
  egress: { relay: { listening: true, upstreamId: null, direct: true, port: 41_236, url: 'http://127.0.0.1:41236' } }
});
const directHealthy = directRunning.runtime.status().browser.egress;
check(
  directHealthy.healthy === true && directHealthy.direct === true,
  'and a session that really runs direct is healthy too — the contract, not a broken proxy',
  JSON.stringify(directHealthy)
);

// ------------------------------------------------------------------ summary
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

