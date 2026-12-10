/**
 * Unit tests: the Playwright browser layer.
 *
 *   - the launch options are EXACTLY the documented set (installed Chrome, no automation flag, the one
 *     blink feature disabled, no viewport override, the fixed locale and time zone);
 *   - a proxy is applied when the session has one, and NOTHING is passed when it does not;
 *   - every session owns its own persistent directory, derived from its session id;
 *   - a stop closes the browser and PRESERVES the data; a delete removes one directory and only that one;
 *   - two sessions can run at the same time, each on its own directory;
 *   - one directory can never carry two browsers, and a stale lock is released only when its owner is gone.
 *
 * NO REAL CHROME: the manager takes a `launcher` seam and these tests supply one. What is under test is
 * THIS CLIENT'S behaviour, not Playwright's ability to start a browser. The real-Chrome behaviour lives
 * in `test/integration/browser-live.test.js`.
 *
 * Run with: node test/unit/browser-launch.test.js
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

const {
  LAUNCH_DEFAULTS,
  launchOptions,
  readAgentCache,
  isValidTimeZone,
  resolveTimeZone,
  resolveLocale,
  normaliseGeolocation,
  playwrightProxy,
  releaseStaleLock,
  removeSessionProfile,
  resolveChromeExecutable,
  sessionProfileDir
} = await import('../../src/browser/chrome.js');
const { createBrowserManager } = await import('../../src/browser/manager.js');

const tempRoot = () => mkdtempSync(join(tmpdir(), 'ify-browser-'));

/** A fake persistent context: it records what it was asked to do and answers the calls made on it. */
function fakeLauncher(record) {
  return async (dir, options) => {
    record.launches.push({ dir, options });
    const context = {
      closed: false,
      initScripts: [],
      /** THE OLD MECHANISM, kept as a tripwire: the manager must not use Playwright's binding any more. */
      exposedBindings: [],
      /**
       * A persistent context ALWAYS has one page, and the manager attaches its channel to it. The fake
       * materialises that page on first read, the way Chrome does at launch.
       */
      pages: () => {
        if (record.documents.length === 0) record.documents.push(fakePage(record));
        return record.documents;
      },
      async newPage() {
        const page = fakePage(record);
        record.documents.push(page);
        return page;
      },
      async addInitScript(entry) {
        this.initScripts.push(entry);
      },
      exposeBinding(name, handler) {
        this.exposedBindings.push({ name, handler });
      },
      async close() {
        this.closed = true;
        record.closed.push(dir);
      },
      /** A CDP session that records every command, so a test can assert what the channel asked for. */
      async newCDPSession() {
        const session = {
          sends: [],
          listeners: {},
          async send(method, params) {
            this.sends.push({ method, params: params ?? {} });
            // THE BROWSER'S OWN REPORT, when a test supplies one: the manager reads the agent and the build
            // from here, and nothing about a fingerprint can be asserted without it.
            if (method === 'Browser.getVersion' && record.version) return record.version;
            return { ok: true };
          },
          on(event, listener) {
            (this.listeners[event] = this.listeners[event] ?? []).push(listener);
          },
          off() {},
          async detach() {}
        };
        record.sessions.push(session);
        return session;
      },
      on() {}
    };
    record.context = context;
    return context;
  };
}

/** A fake page: enough of Playwright's surface for the manager and the runtime. */
function fakePage(record) {
  return {
    isClosed: () => false,
    url: () => 'about:blank',
    async goto(target) {
      record.navigations.push(target);
      return null;
    },
    async reload() {
      return null;
    },
    async setInputFiles() {
      return null;
    },
    async evaluate() {
      return null;
    }
  };
}


section(1, 'the launch options are exactly the documented set');
{
  const options = launchOptions({});
  equal(options.headless, false, 'headed by default');
  equal(options.channel, 'chrome', 'the installed Google Chrome');
  // THE BROWSER A PERSON RUNS: Chrome's sandbox stays on, and neither flag that announces control survives.
  equal(options.chromiumSandbox, true, 'Chrome’s own sandbox is ON (no security warning, no unsandboxed renderer)');
  equal(
    JSON.stringify(options.ignoreDefaultArgs),
    JSON.stringify(['--enable-automation', '--no-sandbox']),
    'the automation flag AND --no-sandbox are removed'
  );
  check(
    !options.args.some((arg) => String(arg).startsWith('--no-sandbox')),
    'and nothing re-adds --no-sandbox',
    JSON.stringify(options.args)
  );
  equal(
    JSON.stringify(options.args),
    JSON.stringify(['--lang=en', '--accept-lang=en-MA,en', '--disable-blink-features=AutomationControlled']),
    'only the documented args are added: the UI language, the preference list, and the blink feature that clears `navigator.webdriver`'
  );
  // `navigator.webdriver` IS CLEARED IN THE ENGINE. A CDP-driven Chrome reports `true`, and answering
  // `false` from a document-start script leaves a JAVASCRIPT accessor where a guard expects the platform's
  // own — measured with `tools/probe-guard.mjs`. This switch flips the value natively and keeps the
  // accessor native, so the caller adds it on every launch.
  check(
    options.args.includes('--disable-blink-features=AutomationControlled'),
    'and the blink flag that makes `navigator.webdriver` false WITHOUT patching the page',
    JSON.stringify(options.args)
  );
  // A HEADLESS BROWSER WITH NO WINDOW SHOWS THE SITE'S SMALLEST LAYOUT. It gets a real one instead, which
  // is what makes a login form a headful window fits fit headless too.
  check(
    launchOptions({ headless: true }).args.includes('--window-size=1280,900'),
    'a headless launch gets a real window size',
    JSON.stringify(launchOptions({ headless: true }).args)
  );
  check(
    !options.args.some((arg) => String(arg).startsWith('--window-size')),
    'while a headful launch keeps the window the operator sized',
    JSON.stringify(options.args)
  );
  equal(options.viewport, null, 'no viewport override');
  // THE LANGUAGE IS NOT A PLAYWRIGHT OPTION ANY MORE. `locale` makes Playwright send `Accept-Language: en-MA`
  // with a single-entry navigator.languages — a shape no browser produces, and what the portal's fraud check
  // flagged after some requests. Chrome's own `--accept-lang` sends what a real browser sends.
  check(options.locale === undefined, 'no Playwright locale override');
  equal(options.timezoneId, LAUNCH_DEFAULTS.timezoneId, 'the time zone');
  // THE ZONE IS THE PORTAL'S OWN, by name: the page's clock and every date it formats follow it.
  equal(options.timezoneId, 'Africa/Casablanca', 'and it is Africa/Casablanca');
  check(options.proxy === undefined, 'no proxy option when the session has none');

  // ---- THE REGION SIGNALS, which a site reads just as readily as the clock ----------------------------
  check(options.args.includes('--accept-lang=en-MA,en'), 'the language announces MOROCCO, as a browser does', JSON.stringify(options.args));
  equal(
    `${options.geolocation?.latitude},${options.geolocation?.longitude}`,
    '33.5731,-7.5898',
    'geolocation answers with Casablanca’s coordinates',
    JSON.stringify(options.geolocation)
  );
  check(
    Array.isArray(options.permissions) && options.permissions.includes('geolocation'),
    'and the grant that makes getCurrentPosition() answer is present',
    JSON.stringify(options.permissions)
  );

  equal(launchOptions({ headless: true }).headless, true, 'headless when the session asks for it');
  const configured = launchOptions({ settings: { locale: 'fr-FR', timezoneId: 'Europe/Paris' } });
  check(configured.args.includes('--accept-lang=fr-FR,fr'), 'a configured locale is used', JSON.stringify(configured.args));
  equal(configured.timezoneId, 'Europe/Paris', 'a configured time zone is used');

  // A COORDINATE OUTSIDE MOROCCO IS REFUSED, because the portal's region gate reads it: falling back to
  // Casablanca is the only safe answer, and it never fails the launch.
  const elsewhere = launchOptions({ settings: { geolocation: { latitude: 48.8566, longitude: 2.3522 } } });
  equal(
    `${elsewhere.geolocation.latitude},${elsewhere.geolocation.longitude}`,
    '33.5731,-7.5898',
    'a Paris coordinate falls back to Casablanca',
    JSON.stringify(elsewhere.geolocation)
  );
  for (const bad of [null, 'x', { latitude: 'a', longitude: 'b' }, { latitude: 33.5 }]) {
    equal(normaliseGeolocation(bad), null, `an unusable coordinate (${JSON.stringify(bad)}) is rejected`);
  }
  check(
    normaliseGeolocation({ latitude: 31.6295, longitude: -7.9811, accuracy: 25 }) !== null,
    'a Moroccan coordinate is accepted'
  );
  equal(normaliseGeolocation({ latitude: 34.0209, longitude: -6.8416 }).accuracy, 100, 'accuracy defaults to 100 m');

  // A locale is honoured as given; only the DEFAULT names Morocco.
  equal(resolveLocale('en'), 'en', 'an explicit locale is kept exactly as asked');
  equal(resolveLocale('fr-MA'), 'fr-MA', 'an explicit Moroccan locale is kept');
  equal(resolveLocale('not a locale'), 'en-MA', 'an unusable locale falls back to en-MA');

  // A BADLY SPELLED ZONE MUST NOT COST A SESSION ITS BROWSER: Chrome refuses an unknown zone at launch, so
  // the option falls back to the documented default instead of throwing.
  for (const bad of ['Africa/Casablanca ', 'Casablanca', 'Africa/Nowhere', '', null, 42]) {
    const safe = launchOptions({ settings: { timezoneId: bad } });
    equal(safe.timezoneId, 'Africa/Casablanca', `"${bad}" falls back to Africa/Casablanca`, String(safe.timezoneId));
  }
  equal(isValidTimeZone('Africa/Casablanca'), true, 'the documented zone is a name ICU knows');
  equal(isValidTimeZone('Africa/Nowhere'), false, 'an invented zone is not');
  equal(resolveTimeZone('  Africa/Casablanca  '), 'Africa/Casablanca', 'the value is trimmed before it is judged');

  const proxied = launchOptions({ proxy: { server: 'http://1.2.3.4:8080', username: 'u', password: 'p' } });
  equal(
    JSON.stringify(proxied.proxy),
    JSON.stringify({ server: 'http://1.2.3.4:8080', username: 'u', password: 'p' }),
    'the proxy is passed WITH its authentication'
  );
  check(playwrightProxy(null) === null, 'no proxy record means no proxy options');

  const missing = resolveChromeExecutable({ executable: 'C:\\nowhere\\chrome.exe', exists: () => false });
  equal(missing.error, 'chrome_missing', 'a missing Chrome binary is refused by name');
  equal(
    resolveChromeExecutable({ executable: 'chrome.exe', exists: () => true }).error,
    'chrome_missing',
    'a relative binary path is refused'
  );
  const found = resolveChromeExecutable({ executable: 'C:\\Chrome\\chrome.exe', exists: () => true });
  equal(found.ok, true, 'an existing binary is accepted');
  const explicit = launchOptions({ executablePath: found.executablePath });
  check(
    explicit.channel === undefined && explicit.executablePath === found.executablePath,
    'an explicit binary replaces the channel'
  );
}

section(2, 'the profile directory is derived from the session id, and only from it');
{
  const root = tempRoot();
  equal(
    sessionProfileDir({ root, sessionId: 'SESSION-ABCDEF12' }),
    join(root, 'SESSION-ABCDEF12'),
    'one directory per session'
  );
  equal(sessionProfileDir({ root, sessionId: '../escape' }), null, 'a non-session id has no directory');
  equal(sessionProfileDir({ root, sessionId: 'SESSION-ABCDEF12/../x' }), null, 'a path is not a session id');
  rmSync(root, { recursive: true, force: true });

section(3, 'two sessions launch on two directories, side by side');
{
  const root = tempRoot();
  const record = { launches: [], documents: [], navigations: [], closed: [], context: null, sessions: [] };
  const manager = createBrowserManager({ root, launcher: fakeLauncher(record), agentFile: join(root, 'browser-agent.json') });

  const first = manager.createProfile('SESSION-AAAAAA11');
  const second = manager.createProfile('SESSION-BBBBBB22');
  check(first.ok === true && second.ok === true, 'creating a session establishes its browser profile');
  check(first.dir !== second.dir, 'the two sessions own different directories');
  equal(
    readdirSync(root).sort().join(','),
    'SESSION-AAAAAA11,SESSION-BBBBBB22',
    'both directories exist on disk'
  );

  const opened = await manager.open({ sessionId: 'SESSION-AAAAAA11', headless: true });
  equal(opened.ok, true, 'the first session launches');
  equal(opened.dir, first.dir, 'on ITS OWN directory');
  equal(record.launches[0].options.headless, true, 'with the session mode');

  const again = await manager.open({ sessionId: 'SESSION-AAAAAA11' });
  equal(again.reused, true, 'a second open reuses the running context');
  equal(record.launches.length, 1, 'nothing was launched twice');

  const other = await manager.open({ sessionId: 'SESSION-BBBBBB22' });
  equal(other.ok, true, 'a second session runs AT THE SAME TIME');
  equal(record.launches.length, 2, 'one launch per session');

  await manager.close('SESSION-AAAAAA11');
  check(record.closed.includes(first.dir), 'a stop closes the browser of THAT session');
  check(record.closed.includes(second.dir) === false, 'and leaves the other session running');
  check(
    readdirSync(root).includes('SESSION-AAAAAA11'),
    'a stop PRESERVES the browser data'
  );
  equal(manager.isRunning('SESSION-BBBBBB22'), true, 'the other session is untouched');

  const resumed = await manager.open({ sessionId: 'SESSION-AAAAAA11', headless: true });
  equal(resumed.dir, first.dir, 'starting again reuses the same directory');
  equal(record.launches.length, 3, 'and launches a browser on the preserved profile');

  await manager.closeAll();
  rmSync(root, { recursive: true, force: true });
}

section(4, 'deleting a session removes one directory, and only that one');
{
  const root = tempRoot();
  const record = { launches: [], documents: [], navigations: [], closed: [], context: null, sessions: [] };
  const manager = createBrowserManager({ root, launcher: fakeLauncher(record), agentFile: join(root, 'browser-agent.json') });

  manager.createProfile('SESSION-CCCCCC33');
  manager.createProfile('SESSION-DDDDDD44');
  await manager.open({ sessionId: 'SESSION-CCCCCC33' });

  equal(
    (await manager.removeProfile('SESSION-CCCCCC33')).error,
    'profile_busy',
    'a RUNNING profile cannot be deleted'
  );

  await manager.close('SESSION-CCCCCC33');
  equal((await manager.removeProfile('SESSION-CCCCCC33')).ok, true, 'a stopped profile is deleted');
  check(!readdirSync(root).includes('SESSION-CCCCCC33'), 'its directory is gone');
  check(readdirSync(root).includes('SESSION-DDDDDD44'), 'the other session keeps its data');

  const outside = await removeSessionProfile({ dir: join(root, '..', 'not-a-session'), root });
  equal(outside.error, 'chrome_profile_outside_root', 'removal is guarded to the profile root');
  rmSync(root, { recursive: true, force: true });
}

section(5, 'a stale lock is released only when its owner is gone');
{
  const root = tempRoot();
  const manager = createBrowserManager({
    root,
    launcher: async () => ({ pages: () => [], close: async () => {} }),
    agentFile: join(root, 'browser-agent.json')
  });
  manager.createProfile('SESSION-EEEEEE55');
  const dir = join(root, 'SESSION-EEEEEE55');
  writeFileSync(join(dir, 'SingletonLock'), '');

  const stale = releaseStaleLock({ dir, link: () => 'somehost-999999', alive: () => false });
  equal(stale.released, true, 'a lock from a dead process is released');
  writeFileSync(join(dir, 'SingletonLock'), '');
  const live = releaseStaleLock({ dir, link: () => 'somehost-999999', alive: () => true });
  equal(live.busy, true, 'a lock from a LIVE process is reported');
  equal(live.released, false, 'and nothing is deleted');
  rmSync(root, { recursive: true, force: true });
}

section(6, 'the bridge is a NATIVE binding: no Playwright global, and the answer travels back itself');
{
  const root = tempRoot();
  const record = { launches: [], documents: [], navigations: [], closed: [], context: null, sessions: [] };
  const manager = createBrowserManager({ root, launcher: fakeLauncher(record), agentFile: join(root, 'browser-agent.json') });
  const requests = [];

  const opened = await manager.open({
    sessionId: 'SESSION-EEEEEE55',
    headless: false,
    bridge: async (source, request) => {
      requests.push({ source, request });
      return { ok: true, data: { echoed: request.use } };
    }
  });
  check(opened.ok === true, 'the session browser opens', JSON.stringify(opened).slice(0, 160));

  // WHAT IS *NOT* USED: Playwright's `exposeBinding` is the mechanism that publishes
  // `__playwright__binding__` and its controller in the page — measured as a driver signature.
  equal(record.context.exposedBindings.length, 0, '`exposeBinding` is NOT used (no `__playwright__binding__*` in the page)');

  const session = record.sessions.find((entry) => entry.sends.some((s) => s.method === 'Runtime.addBinding')) ?? null;
  const sends = session?.sends ?? [];
  check(
    sends.some((entry) => entry.method === 'Runtime.addBinding' && entry.params.name === '__ifyBridge'),
    'the binding is installed with `Runtime.addBinding`, which is a NATIVE page function',
    JSON.stringify(sends.map((entry) => entry.method))
  );
  equal(
    (session?.listeners?.['Runtime.bindingCalled'] ?? []).length,
    1,
    'and its calls arrive as CDP events, one listener'
  );

  // THE REQUEST COMES IN as one string (a native binding reports its arguments), and the ANSWER goes back
  // through the delivery hook the page already exposes, addressed by the request id.
  const listened = session?.listeners?.['Runtime.bindingCalled']?.[0] ?? null;
  listened?.({
    name: '__ifyBridge',
    payload: JSON.stringify({ id: 'RQ-TEST-1', request: { use: 'event.send', token: 'tok' } }),
    executionContextId: 7
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  equal(requests.length, 1, 'the bridge received exactly one request');
  equal(requests[0]?.request?.use, 'event.send', 'the request is the one the page sent');
  const answered = sends.filter((entry) => entry.method === 'Runtime.evaluate').at(-1) ?? null;
  check(Boolean(answered), 'an answer was evaluated in the page', JSON.stringify(sends.map((entry) => entry.method)));
  check(
    String(answered?.params?.expression ?? '').includes('__ifyDeliver') &&
      String(answered?.params?.expression ?? '').includes('"RQ-TEST-1"') &&
      String(answered?.params?.expression ?? '').includes('RSP'),
    'through the reserved response channel, naming the request it settles',
    String(answered?.params?.expression ?? '').slice(0, 200)
  );
  equal(answered?.params?.contextId, 7, 'and in the execution context that asked');

  rmSync(root, { recursive: true, force: true });
}

section(7, 'a headless build’s agent is learned once, then passed at LAUNCH — every request, popups included');
{
  // MEASURED WITH `tools/probe-popup.mjs`: the payload opens the consent link in a popup, the link answers
  // 302 back to the portal, and the redirect hop announced `HeadlessChrome/…` while every other request
  // announced `Chrome/…` — Playwright's per-page override cannot reach a request a popup makes before it is
  // attached. The correction that covers it is Chrome’s own `--user-agent`, which needs the agent BEFORE the
  // process starts.
  const headlessAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36';
  const visible = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

  const withAgent = launchOptions({ headless: true, userAgent: visible }).args;
  check(withAgent.includes(`--user-agent=${visible}`), 'a headless launch takes the agent as a browser switch', JSON.stringify(withAgent));
  check(
    !launchOptions({ headless: false, userAgent: visible }).args.some((arg) => String(arg).startsWith('--user-agent')),
    'a windowed browser already reports its own name, so nothing is added for it'
  );
  check(
    !launchOptions({ headless: true }).args.some((arg) => String(arg).startsWith('--user-agent')),
    'and a launch that has not heard the browser yet adds nothing (it must not invent one)'
  );

  const root = tempRoot();
  const agentFile = join(root, 'browser-agent.json');
  const record = {
    launches: [],
    documents: [],
    navigations: [],
    closed: [],
    context: null,
    sessions: [],
    version: { userAgent: headlessAgent, product: 'Chrome/158.0.0.0', revision: 'rev-158' }
  };

  // THE FIRST LAUNCH OF A BUILD: nothing is known yet, so it launches plain and learns what Chrome reports.
  const cold = createBrowserManager({ root, launcher: fakeLauncher(record), agentFile, executable: null });
  cold.createProfile('SESSION-FFFFFF66');
  await cold.open({ sessionId: 'SESSION-FFFFFF66', headless: true });
  check(
    !record.launches[0].options.args.some((arg) => String(arg).startsWith('--user-agent')),
    'the first launch of a build carries no agent switch',
    JSON.stringify(record.launches[0].options.args)
  );
  equal(
    JSON.stringify((readAgentCache({ file: agentFile })['channel:chrome'] ?? null)?.agent),
    JSON.stringify(visible),
    'and what the browser said about itself is cached, under the channel this launch used'
  );
  await cold.closeAll({ reason: 'test' });

  // EVERY LATER LAUNCH — including the first one after a RESTART, because the cache is on disk.
  const warm = createBrowserManager({ root, launcher: fakeLauncher(record), agentFile, executable: null });
  warm.createProfile('SESSION-FFFFFF66');
  await warm.open({ sessionId: 'SESSION-FFFFFF66', headless: true });
  check(
    record.launches[1].options.args.includes(`--user-agent=${visible}`),
    'the next launch announces the windowed name from its very first request, popups and redirects included',
    JSON.stringify(record.launches[1].options.args)
  );
  await warm.closeAll({ reason: 'test' });

  // A CHROME UPDATE: the cached string names the previous version, and only the version token moves.
  const moved = {
    ...record,
    launches: [],
    version: { userAgent: headlessAgent, product: 'Chrome/160.0.0.0', revision: 'rev-160' }
  };
  const updated = createBrowserManager({ root, launcher: fakeLauncher(moved), agentFile, executable: null });
  updated.createProfile('SESSION-FFFFFF66');
  await updated.open({ sessionId: 'SESSION-FFFFFF66', headless: true });
  check(
    moved.launches[0].options.args.includes(`--user-agent=${visible}`),
    'an updated Chrome still launches with the learned agent (the previous version’s name, not a headless one)',
    JSON.stringify(moved.launches[0].options.args)
  );
  equal(
    (readAgentCache({ file: agentFile })['channel:chrome'] ?? null)?.agent,
    visible.replace('158.0.0.0', '160.0.0.0'),
    'and it is re-pointed at the build that answered, for the launch after it'
  );
  await updated.closeAll({ reason: 'test' });
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
}
