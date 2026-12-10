/**
 * BROWSER MANAGEMENT — one Playwright context per session, and nothing else knows how a browser starts.
 *
 * WHO OWNS WHAT
 *
 *   the SESSION owns its browser profile  `<profile root>/<session id>` — created with the session,
 *                                          preserved by a stop, removed only by a delete;
 *   the MANAGER owns the RUNNING context  one `launchPersistentContext()` per session, launched with
 *                                          the session's own directory;
 *   the RUNTIME (`./runtime.js`) owns     what happens INSIDE that context: the page, the document,
 *                                          the injection and the payload's bridge.
 *
 * THE INVARIANTS THIS CLASS ENFORCES
 *
 *   - ONE CONTEXT PER SESSION, and one session per directory. Two sessions can never share a
 *     directory, and one session can never have two Chromes on its directory: the second launch is
 *     answered with the first context instead of opening a second browser.
 *   - A STOP CLOSES THE BROWSER AND KEEPS THE DATA. `close()` only disposes the context; the directory
 *     (cookies, storage, cache) stays exactly where it was, so the next start resumes the same browser.
 *   - A DELETE REMOVES ONE DIRECTORY, AND ONLY ONE. `removeProfile()` refuses while a browser is up,
 *     and the path is derived from the session id under the configured root.
 *   - AN ABNORMAL TERMINATION IS SURVIVED. A stale Chrome single-instance lock is released before a
 *     launch, and only when its recorded owner is gone.
 *
 * AND ONE EGRESS RULE, which is why this file knows `relay.js` at all:
 *
 *   THE BROWSER IS LAUNCHED AT ITS OWN RELAY, NOT AT THE PROXY. Chrome can only be told a proxy when its
 *   process starts, so a launch that named the proxy directly could only ever be rotated by starting a
 *   second browser. Each running context therefore gets ONE relay — bound to loopback on a port the
 *   operating system assigns — and the session's real proxy is the relay's UPSTREAM. `setEgress()` moves
 *   that upstream, which is what makes a rotation take effect immediately: no stop, no restart, no window
 *   closed, in headless and headful alike. The relay is created with the context and closed with it, so it
 *   can never outlive the browser it serves (or outlive a STOP that freed its port).
 *
 * NO DECISION ABOUT A PAYLOAD, A PROXY POLICY, A RUN OR AN EVENT LIVES HERE.
 */

import { chromium } from 'playwright';

import {
  CHROME_ERRORS,
  agentCacheFile,
  discardSessionProfile,
  ensureSessionProfile,
  launchOptions,
  readAgentCache,
  releaseStaleLock,
  removeSessionProfile,
  resolveChromeExecutable,
  resolveProfileRoot,
  sessionProfileDir,
  writeAgentCache
} from './chrome.js';
import { BRIDGE_BINDING, DELIVERY_HOOK, RESPONSE_CHANNEL } from './facade.js';
import { agentForBuild, isHeadlessAgent, visibleAgent } from './fingerprint.js';
import { RELAY_ERRORS, createEgressRelay } from './relay.js';

const quiet = { info() {}, warn() {}, problem() {} };

/**
 * WHAT EACH CHROME BUILD CALLS ITSELF — learned from the browser, never assumed.
 *
 * A headless Chrome announces itself as `HeadlessChrome/…` in the header of requests issued before
 * Playwright's per-page override can reach the page — a popup's server redirect above all, which is exactly
 * how the payload's consent link comes back (`tools/probe-popup.mjs` measured it). The correction that
 * covers EVERY request is Chrome's own `--user-agent`, and its value must exist BEFORE the process starts:
 * so the first launch of a build records what the browser said about itself (`Browser.getVersion`), keeps it
 * on disk (`agentCacheFile`), and every later launch of that same build passes it — including the first
 * launch after a restart.
 *
 * KEYED BY THE BINARY (or the `chrome` channel), STAMPED WITH THE BUILD THE BROWSER REPORTS: `product` and
 * `revision` change when Chrome updates, so a learned value is re-pointed at the new build instead of
 * freezing one version for ever.
 */
const launchIdentity = (executablePath) => executablePath ?? 'channel:chrome';

/** The three page-world names the bridge is wired through (see `facade.js` for the page side). */
const BINDING = BRIDGE_BINDING;
const DELIVER = DELIVERY_HOOK;

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * Builds the browser manager.
 *
 * @param {object} [options]
 * @param {string} [options.root] - the profile root (defaults to `CHROME_PROFILE_ROOT` / `<data>`)
 * @param {(dir: string, options: object) => Promise<object>} [options.launcher] - the Playwright seam
 *   (`launchPersistentContext`); a test supplies its own, production never does
 * @param {string|undefined} [options.executable] - an explicit Chrome binary (defaults to the environment)
 * @param {object|(() => object)} [options.settings] - `browser` settings (`locale`, `timezoneId`)
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
/**
 * THE PAGE CHANNEL — one CDP session per page, for what must not be done in JavaScript.
 *
 * WHY IT EXISTS AT ALL. Playwright's `exposeBinding` implements the binding by injecting a
 * `__playwright__binding__controller__` object and a `__playwright__binding__` global into the page's MAIN
 * world, and by delivering each result with an expression that looks that controller up BY NAME. Measured
 * with `tools/probe-guard.mjs`: those two globals are visible to any script on the page, and a bot guard
 * reads them as a driver signature. `Runtime.addBinding` is the primitive underneath — it installs the
 * function natively (Chrome's own `toString`) and reports each call as a CDP event — so the page gets ONE
 * global we chose the name of, and nothing that says "Playwright".
 *
 * THE REQUEST/RESPONSE SHAPE. A native binding cannot return a value: the page calls it and gets
 * `undefined`. So the page sends `{ id, request }`, and the answer is pushed back through the delivery hook
 * the page already exposes for server→page pushes (`__ifyDeliver`), on a reserved channel — the same
 * mechanism the action triggers use. The facade keeps one promise per id.
 *
 * @param {object} input
 * @param {object} input.context - the Playwright persistent context
 * @param {((source: object, request: object) => Promise<object>)|null} input.bridge - the session bridge
 * @param {string|null} input.userAgent - the visible agent for a headless browser, or null
 * @param {object} input.log
 * @param {string} input.sessionId
 */
function createPageChannel({ context, bridge = null, userAgent = null, log = quiet, sessionId = null } = {}) {
  const attached = new Map();

  /** Delivers ONE answer to the document that asked, in the execution context it asked from. */
  async function answer(cdp, executionContextId, id, payload) {
    const expression =
      `window.${DELIVER} && window.${DELIVER}(${JSON.stringify(RESPONSE_CHANNEL)}, 'response', ` +
      `{ id: ${JSON.stringify(id)}, answer: ${JSON.stringify(payload ?? null)} })`;
    await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
      ...(Number.isInteger(executionContextId) && executionContextId > 0 ? { contextId: executionContextId } : {})
    });
  }

  /** ONE page: the binding, the UA override, and the answer path. */
  async function attach(page) {
    if (!page || attached.has(page)) return;
    const cdp = await context.newCDPSession(page);
    attached.set(page, cdp);

    // `bindingCalled` is a Runtime event, so the domain has to be on for this session.
    await cdp.send('Runtime.enable').catch(() => {});
    if (bridge) await cdp.send('Runtime.addBinding', { name: BINDING }).catch(() => {});
    if (userAgent) {
      // NATIVE: `navigator.userAgent` keeps its real accessor; only the string changes.
      await cdp.send('Emulation.setUserAgentOverride', { userAgent }).catch(() => {});
    }

    cdp.on('Runtime.bindingCalled', (event) => {
      if (!event || event.name !== BINDING || typeof bridge !== 'function') return;
      let message = null;
      try {
        message = JSON.parse(String(event.payload ?? ''));
      } catch {
        return;
      }
      const id = typeof message?.id === 'string' ? message.id : null;
      if (!id) return;
      const request = message?.request && typeof message.request === 'object' ? message.request : {};
      Promise.resolve()
        .then(() => bridge({}, request))
        .catch((error) => ({
          ok: false,
          code: 'request_failed',
          message: String(error?.message ?? error).slice(0, 200)
        }))
        .then((reply) => answer(cdp, event.executionContextId, id, reply))
        .catch((error) => {
          // The document is gone; its promise died with it.
          log.warn('browser', {
            step: 'answer-lost',
            sessionId,
            message: String(error?.message ?? error).slice(0, 160)
          });
        });
    });
  }

  return {
    /** The page that exists at launch, and every page the browser creates afterwards. */
    async attachAll() {
      for (const page of context.pages()) {
        await attach(page).catch(() => {});
      }
      context.on('page', (page) => {
        attach(page).catch((error) => {
          log.warn('browser', {
            step: 'channel-failed',
            sessionId,
            message: String(error?.message ?? error).slice(0, 160)
          });
        });
      });
      return true;
    },
    async detach() {
      for (const cdp of attached.values()) {
        try {
          await cdp.detach();
        } catch {
          // Already gone.
        }
      }
      attached.clear();
    }
  };
}

export function createBrowserManager({
  root = resolveProfileRoot(),
  launcher = null,
  executable = undefined,
  settings = () => ({}),
  now = () => new Date(),
  log = quiet,
  agentFile = agentCacheFile()
} = {}) {
  /** What each launch identity called itself, read once from disk and kept current (see `launchIdentity`). */
  const agents = readAgentCache({ file: agentFile });

  /** Remembers one build's agent: in memory for the next launch, on disk for the next process. */
  function rememberAgent(identity, entry, sessionId = null) {
    agents[identity] = entry;
    if (!writeAgentCache({ agents, file: agentFile })) {
      log.warn('browser', { step: 'agent-cache-failed', sessionId, file: agentFile });
    }
  }

  /**
 * WHAT THE LAUNCHED BROWSER SAYS ABOUT ITSELF: its agent, and the build it is.
 *
 * Read from Chrome over CDP on the page it creates at launch, because these are the ONE answers that cannot
 * drift from the browser: a template with a version number in it would be a guess, and it would become a
 * lie the day Chrome updates. In headless mode the agent contains `HeadlessChrome/…`, which the caller
 * replaces — see `fingerprint.js`. The BUILD (`product` + `revision`) is what a learned agent is stamped
 * with, and neither token is affected by `--user-agent`.
 */
async function reportedBrowser(context) {
  const page = context.pages()[0] ?? null;
  if (!page) return { agent: null, product: null, build: null };
  try {
    const session = await context.newCDPSession(page);
    try {
      const version = await session.send('Browser.getVersion');
      const agent = typeof version?.userAgent === 'string' ? version.userAgent : null;
      const product = typeof version?.product === 'string' ? version.product : null;
      const revision = typeof version?.revision === 'string' ? version.revision : null;
      const build = product || revision ? `${product ?? ''}@${revision ?? ''}` : null;
      return { agent, product, build };
    } finally {
      await session.detach().catch(() => {});
    }
  } catch {
    return { agent: null, product: null, build: null };
  }
}


  const live = new Map();
  /** dir -> sessionId, so one directory can never carry two contexts. */
  const byDir = new Map();

  const iso = () => now().toISOString();

  const configured = () => {
    const value = typeof settings === 'function' ? settings() : settings;
    return value && typeof value === 'object' ? value : {};
  };

  /** The Playwright entry point. Injected by a test, `playwright` in production. */
  const launch = launcher ?? ((dir, options) => chromium.launchPersistentContext(dir, options));

  /** The directory ONE session owns, or null when the id is not one this client issues. */
  function profileDir(sessionId) {
    return sessionProfileDir({ root, sessionId });
  }

  /**
   * CREATING A SESSION ESTABLISHES ITS BROWSER PROFILE.
   *
   * The directory is created here, before any start, so a session's browser storage has a home from the
   * moment the session exists.
   */
  function createProfile(sessionId) {
    const made = ensureSessionProfile({ root, sessionId });
    if (made.ok !== true) return made;
    log.info('browser', { step: 'profile-ready', sessionId, dir: made.dir });
    return made;
  }

  /** The running browser of one session, or null. */
  function running(sessionId) {
    return live.get(String(sessionId ?? '')) ?? null;
  }

  /** Whether the session's browser is up. */
  function isRunning(sessionId) {
    return live.has(String(sessionId ?? ''));
  }

  /** The context of one session, or null. */
  function contextOf(sessionId) {
    return running(sessionId)?.context ?? null;
  }

  /**
   * LAUNCHES THE SESSION'S BROWSER, or returns the one that is already up.
   *
   * `initScripts` are registered on the context BEFORE the first navigation, which is what makes the
   * payload run at document_start of the page the caller opens next.
   *
   * @param {object} input
   * @param {string} input.sessionId
   * @param {boolean} [input.headless]
   * @param {object|null} [input.proxy] - the session's proxy record, or null (no `proxy` option then)
   * @param {string[]} [input.initScripts] - the document-start sources
   * @param {string|null} [input.token] - the bridge token this context's binding validates
   * @param {(source: object, request: object) => Promise<object>} [input.bridge] - the page bridge
   */
  async function open({ sessionId, headless = false, proxy = null, initScripts = [], token = null, bridge = null } = {}) {
    const key = String(sessionId ?? '');
    const existing = live.get(key);
    if (existing) {
      return {
        ok: true,
        reused: true,
        sessionId: key,
        context: existing.context,
        dir: existing.dir,
        headless: existing.headless,
        proxyId: existing.relay?.upstreamId ?? existing.proxyId ?? null,
        relayPort: existing.relay?.port ?? null
      };
    }

    const dir = profileDir(key);
    if (!dir) {
      return refusal(CHROME_ERRORS.invalid_session_id, `not a session id: ${key || '(none)'}`, { sessionId: key || null });
    }
    if (byDir.has(dir)) {
      return refusal(CHROME_ERRORS.profile_busy, 'another session already holds that browser profile directory', {
        dir,
        sessionId: byDir.get(dir)
      });
    }

    const made = ensureSessionProfile({ root, sessionId: key });
    if (made.ok !== true) return made;

    // A LOCK LEFT BY A CRASHED BROWSER IS CLEARED HERE, and only when its owner is gone.
    const lock = releaseStaleLock({ dir });
    if (lock.released === true) {
      log.warn('browser', { step: 'stale-lock-released', sessionId: key, owner: lock.owner ?? null });
    }
    if (lock.busy === true) {
      return refusal(CHROME_ERRORS.profile_busy, 'that browser profile is locked by a running Chrome', {
        dir,
        owner: lock.owner ?? null
      });
    }

    const resolved = resolveChromeExecutable({ executable });
    if (resolved.ok !== true) return resolved;

    // WHAT THIS BUILD OF CHROME CALLS ITSELF, if an earlier launch already heard it (see `launchIdentity`).
    const identity = launchIdentity(resolved.executablePath);
    const learned = headless === true ? agents[identity] ?? null : null;

    /**
     * THE SESSION'S OWN EGRESS, BEFORE THE BROWSER EXISTS.
     *
     * The relay is bound FIRST, because its address is what the launch is given and a launch without one
     * would be a browser that can never be rotated. Its upstream is the proxy the session selected (`null`
     * for a direct session), so the very first request already leaves through the right egress, and any
     * later `setEgress()` moves it without a relaunch.
     */
    const relay = createEgressRelay({ sessionId: key, upstream: proxy ?? null, log });
    const bound = await relay.listen();
    if (bound.ok !== true) {
      // A relay that cannot start is a browser that must not: without it the egress could not be moved, and a
      // launch on the wrong address is worse than no launch at all.
      return refusal(
        bound.error ?? RELAY_ERRORS.listen_failed,
        bound.message ?? 'the session could not be given an egress relay, so its proxy could not be applied',
        { sessionId: key, cause: bound.cause ?? null }
      );
    }

    const options = launchOptions({
      headless: headless === true,
      // THE RELAY, NOT THE PROXY: this address never changes, so a rotation never needs a new process.
      proxy: { server: bound.url },
      executablePath: resolved.executablePath,
      settings: configured(),
      userAgent: learned?.agent ?? null
    });

    let context = null;
    try {
      context = await launch(dir, options);
    } catch (error) {
      await relay.close();
      log.problem('browser', {
        step: 'launch-failed',
        sessionId: key,
        message: String(error?.message ?? error).slice(0, 240)
      });
      return refusal(
        CHROME_ERRORS.launch_failed,
        `the browser could not start: ${String(error?.message ?? error).slice(0, 200)}`,
        { dir, headless: options.headless }
      );
    }

    // ---- THE PAGE CHANNEL -----------------------------------------------------
    //
    // ONE CDP SESSION PER PAGE, for the two things that must not be done in JavaScript:
    //
    //   1. THE BINDING. Playwright's own `exposeBinding` leaves `__playwright__binding__` and
    //      `__playwright__binding__controller__` in the page's global object — measured, and a bot guard
    //      reads exactly that. `Runtime.addBinding` installs the SAME function natively (its `toString` is
    //      Chrome's, not a script's) and reports calls as CDP events, so the page sees one innocuous global
    //      and no Playwright artifact at all.
    //   2. THE USER AGENT of a headless browser. `Emulation.setUserAgentOverride` replaces it in the
    //      browser, so `navigator.userAgent` is the real accessor with a different string, instead of a
    //      JavaScript getter sitting where a guard expects a native one.
    const reported = await reportedBrowser(context);
    const headlessAgent = isHeadlessAgent(reported.agent);
    const agent = visibleAgent(reported.agent);

    // LEARNED ONCE PER BUILD, so the NEXT launch of this same Chrome starts with `--user-agent` and no
    // request can announce itself as headless at all (see `launchOptions`). The launch that learns is the one
    // that pays for it: the popup's redirect hop left before the page override could land.
    if (headless === true && reported.build) {
      if (!learned && headlessAgent) {
        rememberAgent(identity, { build: reported.build, agent }, key);
        log.info('browser', { step: 'agent-learned', sessionId: key, build: reported.build });
      } else if (learned && learned.build !== reported.build) {
        // CHROME UPDATED between two launches. Only the version token differs between two builds of the same
        // browser, so the learned agent is re-pointed at the build that just answered — never rebuilt from a
        // template. The requests of THIS launch already left with the previous one, which is why the new
        // value is stored for the next.
        const repaired = agentForBuild(learned.agent, reported.product);
        if (repaired) {
          rememberAgent(identity, { build: reported.build, agent: repaired }, key);
          log.info('browser', { step: 'agent-relearned', sessionId: key, build: reported.build });
        } else {
          delete agents[identity];
          writeAgentCache({ agents, file: agentFile });
        }
      }
    }

    const channel = createPageChannel({
      context,
      // The same function the bridge exposed before: `(source, request) => answer`.
      bridge: typeof bridge === 'function' ? bridge : null,
      userAgent: headlessAgent ? agent : null,
      log,
      sessionId: key
    });
    await channel.attachAll();

    if (headlessAgent) {
      try {
        // THE HEADER, so the wire agrees with the page. The PAGE value is the CDP override above.
        await context.setExtraHTTPHeaders({ 'User-Agent': agent });
      } catch (error) {
        log.warn('browser', { step: 'ua-header-failed', sessionId: key, message: String(error?.message ?? error).slice(0, 160) });
      }
    }

    // THE DOCUMENT-START LANE. `addInitScript` applies to every document this context creates.
    for (const source of Array.isArray(initScripts) ? initScripts : []) {
      if (typeof source === 'string' && source) await context.addInitScript({ content: source });
    }

    const entry = {
      sessionId: key,
      context,
      dir,
      headless: options.headless === true,
      proxyId: proxy?.id ?? null,
      /** THE SESSION'S OWN RELAY — its address is what Chrome was launched at. Closed with the context. */
      relay,
      token,
      startedAt: iso()
    };
    live.set(key, entry);
    byDir.set(dir, key);
    log.info('browser', {
      step: 'launched',
      sessionId: key,
      dir,
      headless: entry.headless,
      proxyId: entry.proxyId,
      // THE PORT THE BROWSER IS ACTUALLY POINTED AT. It is the relay, and it never changes for this context:
      // a rotation moves the relay's upstream, so this number stays the same from launch to close.
      relayPort: relay.port,
      // WHICH LANGUAGE PROFILE THE PAGE WILL PRESENT. Read back from the launch args, because that is what
      // Chrome actually sends: `en-MA,en` becomes `Accept-Language: en-MA,en;q=0.9` and
      // `navigator.languages = ['en-MA','en']`. A stored value ICU rejected falls back to the default here.
      language: (options.args ?? [])
        .filter((arg) => typeof arg === 'string' && arg.startsWith('--accept-lang='))
        .map((arg) => arg.slice('--accept-lang='.length))[0] ?? null,
      // `Africa/Casablanca` is the default; the value here is the one the page's clock will use.
      timezoneId: options.timezoneId
    });
    return {
      ok: true,
      reused: false,
      sessionId: key,
      context,
      dir,
      headless: entry.headless,
      proxyId: entry.proxyId,
      relayPort: relay.port
    };
  }


  /**
   * STOPS ONE SESSION'S BROWSER — and deletes nothing.
   *
   * The context is disposed (Chrome exits, its profile is flushed to disk), its RELAY is closed (the port it
   * held is released, and no tunnel outlives the browser that opened it), the maps are cleared, and the
   * directory stays exactly where it was. That is the whole reason a stopped session can be started again as
   * the same browser, with its cookies and its storage intact.
   */
  async function close(sessionId, { reason = 'stopped' } = {}) {
    const key = String(sessionId ?? '');
    const entry = live.get(key) ?? null;
    if (!entry) return { ok: true, closed: false, reason, sessionId: key };

    live.delete(key);
    if (byDir.get(entry.dir) === key) byDir.delete(entry.dir);
    try {
      await entry.context.close();
    } catch (error) {
      log.warn('browser', { step: 'close-failed', sessionId: key, message: String(error?.message ?? error).slice(0, 200) });
    }
    // THE RELAY GOES WITH THE BROWSER. A port left listening would be an egress nothing can reach, and the
    // next launch of this session binds a fresh one.
    try {
      await entry.relay?.close?.();
    } catch (error) {
      log.warn('browser', { step: 'relay-close-failed', sessionId: key, message: String(error?.message ?? error).slice(0, 160) });
    }
    log.info('browser', { step: 'closed', sessionId: key, reason, dir: entry.dir });
    return { ok: true, closed: true, sessionId: key, dir: entry.dir, reason };
  }

  /**
   * MOVES ONE RUNNING SESSION'S EGRESS — the rotation, from the browser's side.
   *
   * WHAT IT IS NOT: a stop, a restart or a relaunch. The browser keeps running, keeps its window, keeps its
   * document and keeps the proxy address it was launched at; only the RELAY's upstream changes, so the next
   * connection leaves through `connection` and anything already in flight finishes where it started.
   *
   * A session with no browser has nothing to move: the answer is `live: false`, and the caller records the
   * choice for the next launch (which is what an operator's pick on a stopped session means).
   *
   * An UNREADABLE record is refused rather than applied, because "the egress moved" is exactly the claim a
   * silent fall back to direct would make false.
   *
   * @param {string} sessionId
   * @param {object|null} connection - a proxy connection record, or `null` for direct
   * @returns {{ok: boolean, live: boolean, applied?: string|null, previous?: string|null, port?: number|null, error?: string, message?: string}}
   */
  function setEgress(sessionId, connection = null) {
    const key = String(sessionId ?? '');
    const entry = live.get(key) ?? null;
    if (!entry || !entry.relay) return { ok: true, live: false, applied: null, previous: null, port: null };

    const applied = entry.relay.set(connection ?? null);
    if (applied.ok !== true) return applied;

    entry.proxyId = applied.proxyId;
    log.info('browser', {
      step: 'egress-moved',
      sessionId: key,
      from: applied.previousId ?? null,
      to: applied.proxyId,
      direct: applied.direct === true,
      relayPort: entry.relay.port
    });
    return {
      ok: true,
      live: true,
      applied: applied.proxyId,
      previous: applied.previousId ?? null,
      direct: applied.direct === true,
      port: entry.relay.port
    };
  }

  /** The egress of ONE session, for a diagnostic: is a relay up, and which upstream does it dial? */
  function egressOf(sessionId) {
    const entry = live.get(String(sessionId ?? '')) ?? null;
    if (!entry?.relay) return { ok: true, running: false, live: false, relay: null };
    return { ok: true, running: true, live: true, relay: entry.relay.status() };
  }

  /**
   * DELETES ONE SESSION'S BROWSER PROFILE.
   *
   * Only a session that is NOT running may lose its directory (a live Chrome owns it, and removing it
   * would corrupt that browser instead of cleaning up after it). The path is the one `profileDir()`
   * derives, and `removeSessionProfile()` re-checks it before anything is touched — so one session's
   * delete can never reach another session's data, or anything outside the root.
   */
  async function removeProfile(sessionId) {
    const key = String(sessionId ?? '');
    if (live.has(key)) {
      return refusal(CHROME_ERRORS.profile_busy, 'stop the session before deleting its browser profile', {
        sessionId: key
      });
    }
    const dir = profileDir(key);
    if (!dir) {
      return refusal(CHROME_ERRORS.invalid_session_id, `not a session id: ${key || '(none)'}`, { sessionId: key || null });
    }
    const removed = await removeSessionProfile({ dir, root });
    if (removed.ok === true) log.info('browser', { step: 'profile-removed', sessionId: key, dir });
    return { ...removed, sessionId: key };
  }

  /**
   * DISCARDS A DIRECTORY A CREATION ALLOCATED BUT NEVER USED (a refusal after `createProfile`).
   *
   * Synchronous, because creating a session is synchronous and must not leave an orphan directory
   * behind. It is guarded exactly like the asynchronous removal.
   */
  function discardProfile(sessionId) {
    const dir = profileDir(sessionId);
    if (!dir) return refusal(CHROME_ERRORS.invalid_session_id, `not a session id: ${String(sessionId ?? '')}`);
    return discardSessionProfile({ dir, root });
  }

  /**
   * BRINGS THE MANAGER BACK TO REALITY AFTER A PROCESS RESTART.
   *
   * Nothing it reports was running any more: the contexts died with the previous process, so the maps
   * are emptied (they are empty in a fresh process anyway) and every stale lock under the root is
   * released before the next launch needs it. No directory is deleted, and no session record changes.
   */
  function reconcile({ sessionIds = [] } = {}) {
    const released = [];
    for (const sessionId of Array.isArray(sessionIds) ? sessionIds : []) {
      const dir = profileDir(sessionId);
      if (!dir) continue;
      const lock = releaseStaleLock({ dir });
      if (lock.released === true) released.push(sessionId);
    }
    return { ok: true, live: live.size, released };
  }

  /** The non-secret snapshot a surface or a diagnostic may show. Never a credential, never a cookie. */
  function status() {
    return {
      ok: true,
      browser: 'chrome',
      channel: 'chrome',
      root,
      running: [...live.values()].map((entry) => ({
        sessionId: entry.sessionId,
        dir: entry.dir,
        headless: entry.headless,
        proxyId: entry.relay?.upstreamId ?? entry.proxyId ?? null,
        startedAt: entry.startedAt,
        /**
         * THE EGRESS THE BROWSER REALLY USES. The port is the relay the context was launched at — a constant
         * for the life of that context, which is what makes a rotation invisible to the browser — and the
         * `upstreamId` beside it is the proxy the relay dials RIGHT NOW. Credential-free, always.
         */
        egress: entry.relay?.status?.() ?? null
      })),
      online: live.size
    };
  }

  /** Closes every context (a shutdown). The directories are untouched, and every relay goes with its browser. */
  async function closeAll({ reason = 'shutdown' } = {}) {
    const ids = [...live.keys()];
    for (const id of ids) await close(id, { reason });
    return { ok: true, closed: ids.length, reason };
  }

  return {
    open,
    close,
    closeAll,
    createProfile,
    discardProfile,
    removeProfile,
    profileDir,
    contextOf,
    running,
    isRunning,
    setEgress,
    egressOf,
    reconcile,
    status,
    /** The root every session directory lives under (a diagnostic; never a secret). */
    get root() {
      return root;
    }
  };
}
