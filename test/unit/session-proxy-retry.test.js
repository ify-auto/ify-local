/**
 * Unit test: A START RETRIES ON A PROXY FAILURE — and on nothing else.
 *
 * WHAT IS REAL: the session object, the store, the proxy component and the SQLite file. WHAT IS A SEAM: the
 * runtime and the run coordinator (no Chrome in this suite).
 *
 * The rules this pins, one per block:
 *
 *   1. only a PROXY failure is retried — a site refusal, a blocked browser, a rate limit, a payload problem or
 *      a direct connection's own network error is reported exactly as it always was;
 *   2. a retry takes a DIFFERENT eligible proxy, releases the failed reservation, and never returns to the
 *      proxy that failed;
 *   3. the number of retries is BOUNDED, and when they are spent the ORIGINAL failure is what the operator
 *      sees (never a flattened substitute);
 *   4. when no alternative exists the answer is the structured `no_available_proxy`, with the last real
 *      failure beside it.
 *
 * Run with: node test/unit/session-proxy-retry.test.js
 */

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

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { AutomationSession, isProxyFailure, PROXY_START_RETRIES } = await import('../../src/session/session.js');
const store = await import('../../src/session/store.js');
const { createProxyController } = await import('../../src/proxy/index.js');

const proxy = createProxyController({ log: quiet });
const pool = [];
for (const port of [9601, 9602, 9603, 9604, 9605]) {
  const added = await proxy.add({ url: `http://127.0.0.1:${port}`, label: `Egress ${port}` });
  pool.push(added.proxy);
}

/** A runtime that records the proxy it was asked to apply — and never launches anything. */
function fakeRuntime() {
  const calls = { applies: 0, closes: 0 };
  return {
    calls,
    async applyProxy() {
      calls.applies += 1;
      return { ok: true, applied: 'recorded', scope: 'session-profile' };
    },
    async clearProxy() {
      return { ok: true };
    },
    async close() {
      calls.closes += 1;
      return { ok: true };
    },
    async navigate(url) {
      return { ok: true, url };
    }
  };
}

/**
 * A run coordinator whose `start()` answers whatever `behaviour(attemptNumber)` returns.
 *
 * The attempt counter is how "the first proxy failed, the second worked" becomes a fact instead of a hope.
 */
function fakeControls(behaviour) {
  const calls = { starts: 0, stops: 0 };
  return {
    calls,
    async start({ url }) {
      calls.starts += 1;
      return behaviour(calls.starts, url);
    },
    stop() {
      calls.stops += 1;
      return { ok: true, stopped: 0 };
    },
    status() {
      return { counts: {}, sessions: [], skips: [] };
    },
    hasActive: () => false,
    isStarting: () => false
  };
}

let sequence = 0;
const make = ({ proxyId = null, controls, runtime = fakeRuntime(), proxyRetries } = {}) => {
  sequence += 1;
  const session = new AutomationSession({
    id: `SESSION-RETRY${String(sequence).padStart(4, '0')}`,
    tabId: sequence,
    mode: 'headless',
    browser: runtime,
    controls,
    proxy,
    ...(Number.isFinite(proxyRetries) ? { proxyRetries } : {}),
    defaultTarget: () => 'https://example.test/app',
    log: quiet
  });
  if (proxyId) session.selectProxy(proxyId);
  return session;
};

/** A failure a proxy really produces, in Chrome's own words. */
const PROXY_DOWN = {
  ok: false,
  error: 'navigation_failed',
  message: 'page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://example.test/app'
};

// ------------------------------------------------------------------ [1] the classification
section(1, 'only a proxy connection/availability failure is retried');

check(
  isProxyFailure({ code: 'navigation_failed', message: PROXY_DOWN.message, hasProxy: true }) === true,
  'a Chrome proxy-connection error, with a proxy applied, IS a proxy failure'
);
check(
  isProxyFailure({ code: 'navigation_failed', message: PROXY_DOWN.message, hasProxy: false }) === false,
  'the same error on a DIRECT connection is not: there is no egress to rotate'
);
check(isProxyFailure({ code: 'proxy_unavailable', message: '', hasProxy: true }) === true, '`proxy_unavailable` is');
check(isProxyFailure({ code: 'proxy_not_found', message: '', hasProxy: true }) === true, 'and so is `proxy_not_found`');
for (const code of ['site_blocked', 'site_region_refused', 'site_rate_limited', 'site_unavailable']) {
  check(
    isProxyFailure({ code, message: 'net::ERR_PROXY_CONNECTION_FAILED', hasProxy: true }) === false,
    `a site refusal (${code}) is NEVER retried, even when the message looks like a proxy error`
  );
}
check(
  isProxyFailure({ code: 'payload_not_ready', message: 'no verified payload', hasProxy: true }) === false,
  'and neither is a payload problem'
);

// ------------------------------------------------------------------ [2] a retry moves the egress
section(2, 'a proxy failure releases that proxy and retries on another one');

const retry = make({
  proxyId: pool[0].id,
  controls: fakeControls((attempt) =>
    attempt === 1 ? PROXY_DOWN : { ok: true, url: 'https://example.test/app', state: 'completed' }
  )
});

const retried = await retry.start();
check(retried.ok === true, 'the start eventually succeeds', JSON.stringify(retried.error ?? ''));
check(retried.retried === 1, 'after exactly one retry', String(retried.retried));
check(retry.state === 'OPEN', 'and the session is OPEN', retry.state);
check(retry.proxyId !== pool[0].id, 'on a DIFFERENT proxy', `${retry.proxyId} vs ${pool[0].id}`);
check(retry.consumedProxyIds.includes(pool[0].id), 'the failed proxy is recorded as spent');
check(proxy.ownerOf(pool[0].id) === null, 'and its reservation was released', JSON.stringify(proxy.ownerOf(pool[0].id)));
check(
  proxy.ownerOf(retry.proxyId)?.sessionId === retry.id,
  'the new proxy is reserved by THIS session',
  JSON.stringify(proxy.ownerOf(retry.proxyId))
);

// ------------------------------------------------------------------ [3] bounded retries
section(3, 'the retries are bounded, and the ORIGINAL failure is what is reported');

const bounded = make({
  proxyId: pool[1].id,
  proxyRetries: 1,
  controls: fakeControls(() => PROXY_DOWN)
});

const tried = await bounded.start();
check(bounded.state === 'IDLE', 'the session stays IDLE', bounded.state);
check(tried.ok !== true, 'the start is refused', JSON.stringify(tried.ok));
check(tried.retried === 1, 'one retry was made', String(tried.retried));
check(tried.error === 'navigation_failed', 'and the ORIGINAL error is reported, not a substitute', String(tried.error));
check(/ERR_PROXY_CONNECTION_FAILED/.test(tried.message ?? ''), 'with its original message', String(tried.message));
check(
  bounded.consumedProxyIds.length === 2,
  'exactly two egresses were spent (the first, and the one retry)',
  JSON.stringify(bounded.consumedProxyIds)
);

// ------------------------------------------------------------------ [4] no alternative
section(4, 'when nothing else is available the answer is `no_available_proxy`');

// A session whose whole remaining pool is held by somebody else: there is nothing to rotate into.
const lastFree = pool[4].id;
const heldByOthers = [pool[2].id, pool[3].id];
for (const id of heldByOthers) proxy.claim(id, 'somebody-else', { sessionId: 'SESSION-OTHER' });
// ...and the two egresses this session already spent are its own.
const alone = make({ proxyId: lastFree, controls: fakeControls(() => PROXY_DOWN) });
for (const id of [pool[0].id, pool[1].id]) proxy.claim(id, 'root', { sessionId: retry.id });
const noAlternative = await alone.start();

check(noAlternative.ok !== true, 'the start is refused', JSON.stringify(noAlternative.ok));
check(noAlternative.error === 'no_available_proxy', 'with `no_available_proxy`', String(noAlternative.error));
check(
  /last attempt failed with/.test(noAlternative.message ?? '') &&
    /ERR_PROXY_CONNECTION_FAILED/.test(noAlternative.message ?? ''),
  'naming the real failure it could not get past',
  String(noAlternative.message)
);
check(
  noAlternative.original?.error === 'navigation_failed',
  'and carrying it as `original`',
  JSON.stringify(noAlternative.original)
);
check(proxy.ownerOf(lastFree) === null, 'the failed proxy was released', JSON.stringify(proxy.ownerOf(lastFree)));
check(
  noAlternative.retried === 0,
  'no retry was recorded: nothing was available to retry ON',
  String(noAlternative.retried)
);

// ------------------------------------------------------------------ [5] a site refusal is final
section(5, 'a refusal by the SITE ends the start — the egress is never rotated around it');

// Free one egress so the site-blocked session has a proxy of its own.
proxy.release(heldByOthers[0], 'somebody-else');
const blockedProxy = heldByOthers[0];
const siteBlocked = make({
  proxyId: blockedProxy,
  controls: fakeControls(() => ({
    ok: false,
    error: 'site_blocked',
    message: 'the portal says it detected unusual activity'
  }))
});
const refused = await siteBlocked.start();

check(refused.ok !== true, 'the start is refused', JSON.stringify(refused.ok));
check(refused.error === 'site_blocked', 'with the site’s own code', String(refused.error));
check(refused.retried === 0, 'and NO retry was attempted', String(refused.retried));
check(
  siteBlocked.browser.calls.applies === 1,
  'the proxy was applied exactly once',
  String(siteBlocked.browser.calls.applies)
);
check(
  siteBlocked.proxyId === blockedProxy,
  'the session KEEPS its egress: rotating it would be getting round the site',
  String(siteBlocked.proxyId)
);
check(typeof siteBlocked.blockedUntil === 'string', 'and the site’s cooldown was recorded', String(siteBlocked.blockedUntil));

// ------------------------------------------------------------------ [6] the default budget
section(6, 'the retry budget is a named constant, not a magic number');

check(PROXY_START_RETRIES === 3, 'a start may try three alternatives by default', String(PROXY_START_RETRIES));
check(store.STATE_VALUES.length === 3, 'and the three lifecycle states are unchanged', store.STATE_VALUES.join(','));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
