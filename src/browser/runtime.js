/**
 * THE SESSION RUNTIME, BACKED BY PLAYWRIGHT.
 *
 * One object per session, and the SAME surface the run coordinator already drives (`open`, `navigate`,
 * `inject`, `execute`, `inspect`, `applyProxy`, `clearProxy`, `status`, `close`), so nothing above it
 * had to learn a new vocabulary when the browser control changed from an extension to Playwright.
 *
 * WHAT IT OWNS
 *   - the session's persistent Chrome context, through `./manager.js` (one profile per session);
 *   - the document-start injection, through `./inject.js` (before the site's own JavaScript);
 *   - the payload's bridge, through `./bridge.js` (one binding per context);
 *   - the run's own identity: the execution id the local server mints, stamped onto the document;
 *   - the CDP session a payload's `IFY.cdp` needs, attached lazily and released on close.
 *
 * WHAT IT DOES NOT OWN
 *   - whether a navigation may run (the session controller decides, against the ACTIVE manifest);
 *   - which proxy a session uses (the proxy component chooses; this object applies the session's).
 *
 * THE EGRESS MOVES UNDER THE BROWSER. The context is launched at the session's own RELAY (`./relay.js`), not
 * at the proxy, so `applyProxy()` is a LIVE move: it swaps the relay's upstream (`manager.setEgress`) and the
 * next connection leaves through the new proxy — no stop, no restart, no window closed, and the document that
 * asked keeps running. With no browser up, the same call records the choice for the next launch. Only a
 * browser whose egress cannot be moved is reported as `restartRequired`, because claiming an egress that is
 * not in effect is the one thing this object must never do.
 */

import { randomBytes } from 'node:crypto';

import { matchPage, resolvePage } from '../payload/pages.js';
import { createSessionBridge } from './bridge.js';
import { ACTIONS_CHANNEL } from './facade.js';
import { AWAIT, PROBE, initScript, planFor, stampScript } from './inject.js';
import { classifyDocument, originOf, CLEARANCE_COOKIES } from './signals.js';

/** The client-owned execution id shape (`EXEC-XXXX-XXXX-XXXX`), unchanged from the extension era. */
export const EXECUTION_ID_PATTERN = /^EXEC-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * HOW LONG AN INSTALL WAITS FOR THE PAYLOAD'S OWN OUTCOME before it reports "installed and running".
 *
 * A payload that fails to LOAD settles its document promise at once (a script throwing during evaluation), and
 * that refusal must survive. A payload that is still running after this grace period is a RUN, not a load: a
 * team member waits for assignments until the main session ends (organizer-contract §17), so waiting for it here
 * would hold `POST /sessions/:id/start` for hours. Two seconds is enough for an evaluation throw to surface and
 * far too short to be confused with a run.
 */
const LOAD_GRACE_MS = 2000;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** A fresh execution id: the correlation value this server mints for one document's run. */
export function newExecutionId(random = Math.random) {
  const segment = () => {
    let out = '';
    for (let index = 0; index < 4; index += 1) {
      out += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length) % ID_ALPHABET.length];
    }
    return out;
  };
  return `EXEC-${segment()}-${segment()}-${segment()}`;
}

/** The per-context secret a document carries so the binding can tell its requests from the site's. */
export function newBridgeToken(bytes = () => randomBytes(24)) {
  return bytes().toString('hex');
}

/** The urls this runtime will ask a browser to open. Never `javascript:`, never a file. */
function isUsableUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}


/**
 * Builds one session's Playwright runtime.
 *
 * @param {object} options
 * @param {object} options.payloads - the payload pipeline (gate, active record, scripts).
 * @param {object} options.browser - the browser manager (`open`, `close`, `contextOf`, `isRunning`).
 * @param {(input: object) => object} options.bridge - the bridge factory (see `../app.js`); it receives
 *   `{ sessionId, token, executionId, url, page, ops }` and answers `{ request }`.
 * @param {string} options.mode - `headful` or `headless`
 * @param {number} options.startingTabId - the local page key this session owns
 * @param {() => (string|null)} [options.sessionId] - the local session id
 * @param {() => (object|null)} [options.proxyConnection] - the proxy record this session selected
 * @param {() => (string|null)} [options.proxySelection] - the proxy ID this session selected, EVEN when the
 *   record behind it cannot be resolved. This is what lets "no proxy, so run direct" and "a proxy was selected
 *   and is gone" stop being the same value: the second one must never launch a browser. See `desiredEgress`.
 * @param {() => object} [options.settings] - `{ payloadTimeoutMs, navigationTimeoutMs, headless }`
 * @param {() => object[]} [options.targets] - the ACTIVE manifest's pages that declare a `target`
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createBrowserRuntime({
  payloads,
  browser,
  bridge = null,
  mode = 'headful',
  startingTabId = 0,
  sessionId = () => null,
  proxyConnection = () => null,
  proxySelection = () => null,
  settings = () => ({}),
  targets = () => [],
  now = () => new Date(),
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!payloads || typeof payloads.active !== 'function') {
    throw new Error('the browser runtime needs the payload pipeline');
  }
  if (!browser || typeof browser.open !== 'function') throw new Error('the browser runtime needs the browser manager');

  /** The tab key this session's runs are recorded under (the local page key, never a Chrome id). */
  const localTabId = Number.isInteger(startingTabId) ? startingTabId : 0;
  /** The document-start secret, regenerated with every launch. */
  let token = null;
  /**
   * WHETHER THE OPERATOR HAS ASKED TO SEE THIS SESSION'S BROWSER — the one thing `reveal()` changes.
   *
   * `mode` is the session's own configuration (`headful` or `headless`), decided at creation and used by every
   * ordinary start. `visible` is about the browser that is open RIGHT NOW: a completed session that runs headless can
   * be PRESENTED in a window without becoming a headful session. It is reset by `close()`, so a later start launches
   * the configured mode again — a look is not a setting.
   */
  let visible = false;
  /** The bridge instance the page binding calls. */
  let pageBridge = null;
  /** The Playwright context and the primary page of this session, or null. */
  let context = null;
  let page = null;
  /** pageId -> the page opened for that manifest page, so a retry reuses it. */
  const openedPages = new Map();
  /** The run this session last started, and what it produced. */
  let executionId = null;
  let installed = null;
  let lastPayload = null;
  /** The url the document is on, as the browser reports it. */
  let currentUrl = null;
  /** The proxy id the NEXT launch must use (the session's own selection lives in `proxyConnection`). */
  let appliedProxyId = null;
  /** The CDP session `IFY.cdp` needs, created on first use and released on close. */
  let cdpSession = null;
  /** CDP subscription id -> { method, listener }. */
  const subscriptions = new Map();

  const iso = () => now().toISOString();

  const localSession = () => {
    const value = typeof sessionId === 'function' ? sessionId() : sessionId;
    return typeof value === 'string' && value ? value : null;
  };

  /**
   * THE PAGE'S OWN VOICE — its console, its uncaught errors and its failed requests, in this server's log.
   *
   * WHY THIS EXISTS. A payload's step failure used to arrive here as `APPLICATION — fail` and nothing else: the
   * reason existed only inside the document (`Flow` prints it and reports `fail` without it), and a document's
   * console is not something this server ever read. Diagnosing a real run therefore meant guessing, and a run that
   * failed on the website could not be told apart from a run whose proxy was dead, whose navigation timed out, or
   * whose applicant row the site refused.
   *
   * WHAT IT IS NOT. Not a transport and not a surface: the lines go to the log this process already writes, tagged
   * with the session and the execution they belong to, bounded per line. Nothing here reads the page, changes it, or
   * stores anything the payload did not print itself.
   */
  const CONSOLE_LINE_LIMIT = 800;

  function noteConsole(type, text, extra = null) {
    const line = typeof text === 'string' ? text.trim() : String(text ?? '').trim();
    if (!line) return;
    log.info('browser', {
      step: 'payload-console',
      sessionId: localSession(),
      executionId,
      type,
      text: line.length > CONSOLE_LINE_LIMIT ? `${line.slice(0, CONSOLE_LINE_LIMIT)}…` : line,
      ...(extra && typeof extra === 'object' ? extra : {})
    });
  }

  /** Wires one page's diagnostics. A Playwright page only; anything else is returned untouched. */
  function watchPage(target) {
    if (!target || typeof target.on !== 'function') return target;
    target.on('console', (message) => {
      try {
        const kind = typeof message?.type === 'function' ? message.type() : 'log';
        noteConsole(kind, typeof message?.text === 'function' ? message.text() : '');
      } catch {
        // A page that lost its own console is not this runtime's failure.
      }
    });
    target.on('pageerror', (error) => noteConsole('pageerror', error?.stack || error?.message || error));
    /**
     * A DIALOG BLOCKS THE DOCUMENT IT BELONGS TO, and a site that says "you are blocked" or "your session ended"
     * through `alert()` says it nowhere else. It is logged and then dismissed, which is what Playwright does when no
     * handler is attached — recorded, and never a reason for the page to hang.
     */
    target.on('dialog', async (dialog) => {
      try {
        noteConsole(`dialog:${typeof dialog?.type === 'function' ? dialog.type() : 'dialog'}`, dialog?.message?.() ?? '');
        await dialog?.dismiss?.();
      } catch {
        // A dialog that closed itself is already dismissed.
      }
    });
    target.on('requestfailed', (request) => {
      let method = null;
      let url = null;
      let failure = null;
      try {
        method = typeof request?.method === 'function' ? request.method() : null;
        url = typeof request?.url === 'function' ? request.url() : null;
        const detail = typeof request?.failure === 'function' ? request.failure() : null;
        failure = detail?.errorText ?? (detail ? String(detail) : null);
      } catch {
        // A request that is already gone has nothing to report.
      }
      noteConsole('requestfailed', `${method ?? 'GET'} ${url ?? ''} — ${failure ?? 'failed'}`, {
        requestMethod: method,
        requestUrl: url,
        requestFailure: failure
      });
    });
    /**
     * AN ANSWER THE PAGE WAS REFUSED, WITH THE STATUS AND THE CORS HEADER IT CAME WITH.
     *
     * The console says "blocked by CORS policy" and nothing else, which leaves the question open: did the site send
     * `401` (the session is gone), was the egress answered by a challenge page, or is the API genuinely refusing this
     * origin? The status and the presence of `access-control-allow-origin` answer it, and they are exactly what a
     * proxy challenge changes. Only refusals are logged, so a healthy run is not a log flood.
     */
    target.on('response', async (response) => {
      try {
        const status = typeof response?.status === 'function' ? response.status() : 0;
        if (status < 400) return;
        const request = typeof response.request === 'function' ? response.request() : null;
        const headers = typeof response.allHeaders === 'function' ? await response.allHeaders() : {};
        let method = null;
        let url = null;
        let origin = null;
        try {
          method = typeof request?.method === 'function' ? request.method() : null;
          url = typeof request?.url === 'function' ? request.url() : null;
          const sent = typeof request?.headers === 'function' ? request.headers() : {};
          origin = sent?.origin ?? null;
        } catch {
          // A request that has already been released has no headers left.
        }
        noteConsole('response', `${status} ${method ?? 'GET'} ${url ?? ''}`, {
          status,
          responseStatus: status,
          requestMethod: method,
          requestUrl: url,
          requestOrigin: origin,
          allowOrigin: headers?.['access-control-allow-origin'] ?? null,
          contentType: headers?.['content-type'] ?? null,
          /**
           * THE SITE'S OWN REFUSAL, BOUNDED. A `400` on a booking is the site saying why in JSON, and a status alone
           * cannot be acted on: the payload reports `book — 4 request(s)` and the reason stays inside a body nobody
           * kept. Only refusals are read, and only the first few hundred characters.
           */
          body: typeof response.text === 'function' ? String(await response.text().catch(() => '')).slice(0, 400) : null
        });
      } catch {
        // A response that cannot be read is not worth a second failure.
      }
    });
    return target;
  }

  const configured = () => {
    const value = typeof settings === 'function' ? settings() : settings;
    const settings_ = isPlainObject(value) ? value : {};
    return {
      payloadTimeoutMs: Number.isFinite(settings_.payloadTimeoutMs) ? settings_.payloadTimeoutMs : 600000,
      navigationTimeoutMs: Number.isFinite(settings_.navigationTimeoutMs) ? settings_.navigationTimeoutMs : 45000
    };
  };

  /** The proxy record the session selected, or null (no proxy option is passed then). */
  const desiredProxy = () => {
    const value = typeof proxyConnection === 'function' ? proxyConnection() : proxyConnection;
    return value && typeof value === 'object' ? value : null;
  };

  /** The proxy ID the session SELECTED — even when the record behind it can no longer be resolved. */
  const selectedProxyId = () => {
    const value = typeof proxySelection === 'function' ? proxySelection() : proxySelection;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };

  /**
   * THE SESSION'S EGRESS, AS A DECISION — the one place `null` stops meaning two things.
   *
   * `null` used to reach the launch (and the relay) for BOTH "this session runs direct" and "this session has a
   * proxy that could not be resolved". The relay reads `null` as the deliberate decision to run direct, so a
   * deleted or unreadable proxy record turned a proxy session into a direct one **silently**: the card still
   * named the proxy, the session still reported it, and the target site saw this machine's own address.
   * Those are different facts and they are answered differently here:
   *
   *   `{ ok: true,  connection: null }`  no proxy selected — DIRECT is what this session is (allowed, and it is
   *                                      what a session created without a proxy means);
   *   `{ ok: true,  connection: {...} }` the selected proxy, resolved — the only egress it may use;
   *   `{ ok: false, reason: 'proxy_unresolved' }` a proxy IS selected and cannot be resolved — a refusal. A
   *                                      session that must use a proxy never goes out direct, and never claims
   *                                      it did: the caller refuses the launch (or the move) by name.
   */
  const desiredEgress = () => {
    const connection = desiredProxy();
    if (connection) {
      return { ok: true, connection, id: connection.id ?? selectedProxyId(), direct: false };
    }
    const selected = selectedProxyId();
    if (selected) {
      return {
        ok: false,
        error: 'proxy_unavailable',
        reason: 'proxy_unresolved',
        proxyId: selected,
        message: `the proxy this session selected (${selected}) is no longer configured, and a session that must use a proxy is never run direct`
      };
    }
    return { ok: true, connection: null, id: null, direct: true };
  };

  /** The manifest page a url belongs to, read from the ACTIVE payload every time. */
  function manifestPage(url) {
    const active = payloads.active();
    if (active.ok !== true) return null;
    return matchPage(url, active.record?.manifest?.pages ?? null);
  }

/** A url without its fragment: two documents that differ only by `#…` are the same page. */

  /** The one live page of this session, or null. */
  const requirePage = () => page ?? null;

  /** The origins whose clearance cookie this launch has already dropped (the recovery happens ONCE). */
  const clearanceCleared = new Set();

  /** The visible text of a document, bounded — what the classifier reads. A gone page answers ''. */
  async function visibleText(target, limit = 4000) {
    try {
      return String(
        await target.evaluate((size) => (document.body ? document.body.innerText : '').slice(0, size), limit)
      );
    } catch {
      return '';
    }
  }

  /**
   * WHETHER THE SITE REFUSED THIS DOCUMENT (see `./signals.js`).
   *
   * Read after EVERY navigation the client performs and BEFORE the payload is allowed to run, because a
   * block page is not a page to automate: running the payload on it means the site sees more requests from
   * a browser it has just refused, which is precisely how a soft block becomes a hard one.
   */
  async function verdictFor(target, response = null) {
    const status = response && typeof response.status === 'function' ? response.status() : null;
    const url = typeof target?.url === 'function' ? target.url() : null;
    return classifyDocument({ status, url, text: await visibleText(target) });
  }

  /**
   * CLEARS THE STALE CHALLENGE ARTIFACT, ONCE PER ORIGIN AND LAUNCH — and nothing else.
   *
   * `cf_clearance` is bound to the address and fingerprint that earned it, so after a block it may simply be
   * stale, and dropping it lets the CDN issue a new challenge. `__cf_bm` is deliberately NOT touched: it is
   * the CDN's record that this client already behaved, and deleting it turns the next request into one from
   * an unknown browser — the pattern a bot check scores worst, which is why a block used to come back.
   *
   * The retry that follows waits `RETRY_AFTER_BLOCK_MS` first. A refusal is a rate signal; answering it
   * within milliseconds doubles the request rate at exactly the moment the site asked for less.
   */
  async function dropClearance(url) {
    const origin = originOf(url);
    if (!origin || clearanceCleared.has(origin) || !context) return false;
    clearanceCleared.add(origin);
    try {
      for (const name of CLEARANCE_COOKIES) await context.clearCookies({ name });
    } catch (error) {
      log.warn('browser', {
        step: 'clearance-failed',
        sessionId: localSession(),
        message: String(error?.message ?? error).slice(0, 160)
      });
      return false;
    }
    log.info('browser', { step: 'clearance-cleared', sessionId: localSession(), origin, cookies: [...CLEARANCE_COOKIES] });
    return true;
  }

  /** How long the ONE retry after a cleared challenge waits, so it is not a burst. */
  const RETRY_AFTER_BLOCK_MS = 2000;

  /**
   * NAVIGATES ONE PAGE AND READS THE ANSWER.
   *
   * Every navigation in this runtime goes through here, because the status of a document is part of what
   * happened: `goto` resolves for a 403 exactly as it does for a 200, so without this a block page looks
   * like a successful load. A recoverable CDN block is retried ONCE after dropping the clearance cookie
   * that no longer matches; anything still refused is returned as the verdict, for the caller to refuse.
   */
  async function openDocument(target, url) {
    const go = async () => {
      const response = await target.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: configured().navigationTimeoutMs
      });
      return { response, verdict: await verdictFor(target, response) };
    };

    let attempt = await go();
    if (attempt.verdict.blocked === true && attempt.verdict.recoverable === true && (await dropClearance(url))) {
      // A REFUSAL IS A RATE SIGNAL. Retrying inside the same millisecond answers "less" with "more", so the
      // one retry waits first. Nothing loops: this happens at most once per launch and origin.
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_BLOCK_MS));
      attempt = await go();
    }
    if (attempt.verdict.blocked === true) {
      log.warn('browser', {
        step: 'site-refused',
        sessionId: localSession(),
        code: attempt.verdict.code,
        status: attempt.verdict.status,
        url: target.url()
      });
    }
    return attempt;
  }

  /**
   * THE SESSION'S BROWSER OPERATIONS, as the bridge sees them.
   *
   * Everything a payload asks the browser to do lands here — on THIS session's page, in THIS session's
   * context. A document cannot address another session's browser because the object it talks to is
   * bound to one session at construction.
   */
  const ops = {
    /**
     * WHICH PROXY THIS DOCUMENT LEAVES BY — read at call time, so a rotation is reflected at once.
     *
     * The answer is an id and a shape, never a credential: the session's applied proxy, the upstream the relay is
     * really dialling, whether that is direct, and the relay's own address. A payload records it beside the appointment
     * it creates, which is what lets a rotation KEEP that appointment instead of deleting and re-creating it.
     */
    async proxyStatus() {
      const egress = egressStatus();
      return {
        ok: true,
        data: {
          ok: true,
          proxyId: appliedProxyId,
          upstreamId: egress.upstreamId,
          direct: egress.direct,
          relay: egress.relay
        }
      };
    },

    async cdpCommand(method, params) {
      if (typeof method !== 'string' || !method.includes('.')) {
        return { ok: false, code: 'invalid_request', message: 'cdp.command(method, params) takes a CDP method name' };
      }
      const session = await cdp();
      if (!session) return { ok: false, code: 'cdp_unavailable', message: 'no page is open for this session' };
      try {
        const result = await session.send(method, isPlainObject(params) ? params : {});
        return { ok: true, data: result ?? null };
      } catch (error) {
        return { ok: false, code: 'cdp_failed', message: String(error?.message ?? error).slice(0, 300) };
      }
    },

    async cdpSubscribe(method, id) {
      if (typeof method !== 'string' || !method.includes('.')) {
        return { ok: false, code: 'invalid_request', message: 'cdp.on() takes a CDP event name' };
      }
      const tag = typeof id === 'string' && id.trim() ? id.trim() : null;
      if (!tag) return { ok: false, code: 'invalid_request', message: 'a subscription needs an id' };

      const session = await cdp();
      if (!session) return { ok: false, code: 'cdp_unavailable', message: 'no page is open for this session' };

      // A domain must be enabled before its events are emitted. A domain that refuses is not an error
      // here — some are enabled implicitly, and the payload may own the domain itself.
      const domain = method.slice(0, method.indexOf('.'));
      try {
        await session.send(`${domain}.enable`, {});
      } catch {
        // Not every domain has an `enable`.
      }

      const previous = subscriptions.get(tag);
      if (previous && previous.listener) {
        try {
          session.off(previous.method, previous.listener);
        } catch {
          // A listener that is already gone needs no removal.
        }
      }

      const listener = (params) => deliver(tag, method, params);
      session.on(method, listener);
      subscriptions.set(tag, { method, listener, domain });
      return { ok: true, data: { ok: true, id: tag, method, domain } };
    },

    async cdpUnsubscribe(id) {
      const tag = typeof id === 'string' ? id.trim() : '';
      const entry = tag ? subscriptions.get(tag) : null;
      if (!entry) return { ok: true, data: { ok: true, removed: false } };
      subscriptions.delete(tag);
      if (cdpSession) {
        try {
          cdpSession.off(entry.method, entry.listener);
        } catch {
          // Already detached.
        }
      }
      return { ok: true, data: { ok: true, removed: true, method: entry.method } };
    },

    cdpEnabled(domain) {
      const wanted = typeof domain === 'string' ? domain.trim() : '';
      const enabled = [...subscriptions.values()].some((entry) => entry.domain === wanted);
      return { ok: true, data: { ok: true, domain: wanted, enabled } };
    },

    async upload(selector, file) {
      const target = requirePage();
      if (!target) return { ok: false, code: 'frame_unreachable', message: 'no page is open for this session' };
      const wanted = typeof selector === 'string' ? selector.trim() : '';
      const path = file && typeof file.path === 'string' ? file.path : '';
      if (!wanted) return { ok: false, code: 'invalid_request', message: 'a DOM operation needs a selector' };
      if (!path) {
        return {
          ok: false,
          code: 'invalid_request',
          message: 'dom.upload() takes a file variable (IFY.variables.get of a type:file declaration)'
        };
      }
      try {
        await target.setInputFiles(wanted, path, { timeout: configured().navigationTimeoutMs });
        return {
          ok: true,
          data: {
            ok: true,
            selector: wanted,
            uploaded: true,
            name: typeof file.name === 'string' ? file.name : null,
            size: Number.isInteger(file.size) ? file.size : null,
            fileType: typeof file.fileType === 'string' ? file.fileType : null
          }
        };
      } catch (error) {
        return { ok: false, code: 'upload_failed', message: String(error?.message ?? error).slice(0, 300) };
      }
    },

    async open(url) {
      const wanted = typeof url === 'string' ? url.trim() : '';
      if (!isUsableUrl(wanted)) {
        return { ok: false, code: 'invalid_request', message: 'browser.open() takes an http(s) url' };
      }
      if (!context) return { ok: false, code: 'browser_unavailable', message: 'the browser is not open' };
      try {
        const created = watchPage(await context.newPage());
        const { verdict } = await openDocument(created, wanted);
        if (verdict.blocked === true) {
          return { ok: false, code: verdict.code, message: verdict.message, url: created.url(), status: verdict.status };
        }
        return { ok: true, data: { ok: true, url: created.url() } };
      } catch (error) {
        return { ok: false, code: 'navigation_failed', message: String(error?.message ?? error).slice(0, 300) };
      }
    },

    async navigate(url) {
      const outcome = await navigate(url);
      return outcome.ok === true
        ? { ok: true, data: { ok: true, url: outcome.url, tabId: localTabId } }
        : { ok: false, code: outcome.error ?? 'navigation_failed', message: outcome.message ?? null };
    },

    async reload(ignoreCache = false) {
      const target = requirePage();
      if (!target) return { ok: false, code: 'frame_unreachable', message: 'no page is open for this session' };
      try {
        await target.reload({ waitUntil: 'domcontentloaded', timeout: configured().navigationTimeoutMs });
        return { ok: true, data: { ok: true, url: target.url(), ignoreCache: ignoreCache === true } };
      } catch (error) {
        return { ok: false, code: 'navigation_failed', message: String(error?.message ?? error).slice(0, 300) };
      }
    }
  };

  /**
   * OPENS THE SESSION'S BROWSER, AND ITS MANIFEST'S TARGETS.
   *
   * ORDER, and every step of it matters:
   *   1. the ACTIVE payload is read (never a cached copy), and its `pages`/scripts become the plan;
   *   2. the persistent context is launched with that plan registered as a document-start script, so
   *      the very first document the browser creates already runs the payload;
   *   3. the binding is exposed (by the manager) before any document exists;
   *   4. the manifest's own `target` is opened immediately — this architecture launches ON the target
   *      the manifest declares, not on a blank page waiting for an instruction.
   *
   * A session whose manifest declares no target is still a valid browser: it binds, and opening is
   * left to an explicit `navigate()`, which refuses a url no page declares.
   *
   * THE RUN IS NAMED HERE, BEFORE THE FIRST DOCUMENT EXISTS. The payload starts at document-start, so
   * its very FIRST request already has to belong to a run; naming it in `inject()` (after the document
   * has run) would leave that request nameless and the shared authorization rule would refuse it —
   * which is exactly what "the request does not name the run it belongs to" was. `onExecution` is how
   * the caller (the run coordinator) hears the name in time to record it under the frame.
   *
   * @param {object} [options]
   * @param {(execution: object) => void} [options.onExecution] - called with the minted run identity
   *   BEFORE the browser navigates anywhere.
   */
  async function open({ onExecution = null } = {}) {
    const key = localSession();
    if (!key) return refusal('session_unknown', 'this runtime does not know its session');

    const active = payloads.active();
    if (active.ok !== true) {
      return refusal(
        active.error ?? 'no_payload',
        active.message ?? 'no payload is active, so the browser cannot start',
        { blocked: active.blocked ?? null }
      );
    }

    /**
     * THE EGRESS MUST BE DECIDED BEFORE ANYTHING IS ALLOCATED.
     *
     * A session with a proxy that cannot be resolved is a BROWSER THAT MUST NOT START: launching it would dial
     * the relay with no upstream — a direct connection that the session, its card and its snapshot would all
     * keep reporting as "through PRX-…". The refusal comes before the relay is bound and before Chrome exists,
     * so a refused launch leaves no browser, no relay and no port behind.
     */
    const egress = desiredEgress();
    if (egress.ok !== true) {
      log.problem('browser', {
        step: 'egress-unresolved',
        sessionId: key,
        proxyId: egress.proxyId,
        reason: egress.reason
      });
      return refusal(egress.error, egress.message, {
        sessionId: key,
        proxyId: egress.proxyId,
        reason: egress.reason
      });
    }

    // THE PROXY IS A LAUNCH OPTION: it is read here, once, and applied by the launch below.
    const proxy = egress.connection;
    const plan = planFor(active);
    token = newBridgeToken();

    // THE RUN'S OWN NAME, MINTED BEFORE ANY DOCUMENT CAN RUN THE PAYLOAD (see the note above). From
    // here on the bridge answers every request with it, and the coordinator records it under the frame
    // — so the payload's first line is already authorized.
    const runId = newExecutionId();
    executionId = runId;
    if (typeof onExecution === 'function') {
      try {
        onExecution({ executionId: runId, tabId: localTabId, frameId: 0, url: null, pageId: null });
      } catch (error) {
        log.problem('browser', { step: 'execution-hook', message: String(error?.message ?? error).slice(0, 160) });
      }
    }
    log.info('browser', { step: 'run-named', sessionId: key, executionId: runId });

    const source = initScript({ plan, sessionId: key, token, timeoutMs: configured().payloadTimeoutMs });

    if (typeof bridge !== 'function') {
      return refusal('bridge_unavailable', 'this runtime has no payload bridge, so nothing could run');
    }
    pageBridge = bridge({
      sessionId: key,
      token,
      executionId: () => executionId,
      url: () => (page ? page.url() : currentUrl),
      page: (url) => manifestPage(url),
      // THE PAGE KEY THIS SESSION'S RUNS ARE RECORDED UNDER. Playwright's binding source carries the frame
      // object but no tab id, and every authorization check asks for one.
      frame: () => ({ tabId: localTabId, frameId: 0 }),
      ops
    });

    const launched = await browser.open({
      sessionId: key,
      headless: mode === 'headless',
      proxy,
      initScripts: [source],
      token,
      bridge: (bindingSource, request) => pageBridge.request(bindingSource, request)
    });
    if (launched.ok !== true) return launched;

    context = launched.context;
    // THE WINDOW THE BROWSER ALREADY SHOWS, never a second one.
    page = watchPage(context.pages()[0] ?? (await context.newPage()));
    appliedProxyId = proxy?.id ?? null;

    const opened = [];
    const declared = typeof targets === 'function' ? targets() : [];
    for (const entry of Array.isArray(declared) ? declared : []) {
      const opened_ = await openTarget(entry, { primary: opened.length === 0 });
      if (opened_.ok !== true) return opened_;
      opened.push(opened_);
    }

    const egressNow = egressStatus();
    log.info('browser', {
      step: 'open',
      sessionId: key,
      headless: mode === 'headless',
      proxyId: appliedProxyId,
      // WHERE IT REALLY LEAVES, logged at the moment it starts: the relay's own upstream, never the selection.
      upstreamId: egressNow.upstreamId,
      direct: egressNow.direct,
      relayPort: egressNow.relay?.port ?? null,
      targets: opened.length,
      reused: launched.reused === true
    });

    return {
      ok: true,
      tabId: localTabId,
      headless: mode === 'headless',
      reused: launched.reused === true,
      proxyId: appliedProxyId,
      targets: opened,
      url: opened[0]?.url ?? (page ? page.url() : null)
    };
  }

  /**
   * Opens ONE manifest page. The FIRST target uses the window the browser already created; any further
   * target gets its own page, which is what "open the manifest's targets" has always meant.
   */
  async function openTarget(entry, { primary = false } = {}) {
    const url = typeof entry?.target === 'string' ? entry.target.trim() : '';
    if (!isUsableUrl(url)) return refusal('invalid_target', 'a manifest target must be an http(s) url', { target: entry });

    const pageId = typeof entry?.pageId === 'string' && entry.pageId ? entry.pageId : null;
    if (pageId && openedPages.has(pageId)) {
      const known = openedPages.get(pageId);
      if (withoutHash(known.url) === withoutHash(url)) {
        if (primary) page = known.page;
        currentUrl = known.page.url();
        return { ok: true, url: currentUrl, pageId, reused: true };
      }
    }

    const target = primary && page ? page : await context.newPage();
    try {
      const { verdict } = await openDocument(target, url);
      if (verdict.blocked === true) {
        return refusal(verdict.code, verdict.message, { pageId, url: target.url(), status: verdict.status });
      }
    } catch (error) {
      return refusal(
        'navigation_failed',
        `the target could not be opened: ${String(error?.message ?? error).slice(0, 200)}`,
        { pageId, url }
      );
    }
    currentUrl = target.url();
    if (primary) page = target;
    if (pageId) openedPages.set(pageId, { page: target, url: currentUrl });
    log.info('browser', { step: 'target-opened', sessionId: localSession(), pageId, url: currentUrl });
    return { ok: true, url: currentUrl, pageId, opened: true, reused: false };
  }

  /**
   * NAVIGATES THE SESSION'S PAGE TO A URL THE MANIFEST DECLARES.
   *
   * A url no page matches is refused with the routing code (`page_not_found`) instead of being opened
   * anyway, and a page this session already has at that url is REUSED — which is what makes the start
   * path (`open()` opens the target, `start` then navigates to it) a single navigation, not a reload.
   */
  async function navigate(url) {
    if (!isUsableUrl(url)) return refusal('invalid_target', 'a session navigates to an http(s) url');

    if (!context) {
      const binding = await open();
      if (binding.ok !== true) return binding;
    }

    const active = payloads.active();
    if (active.ok !== true) {
      return refusal(active.error ?? 'no_payload', active.message ?? 'no payload is active, so nothing may open');
    }

    const landed = url.trim();
    const routed = resolvePage(landed, active.record.manifest?.pages, active.record.scripts);
    if (routed.ok !== true) return refusal(routed.error, routed.message, { url: landed });

    const pageId = routed.page.id;
    const known = openedPages.get(pageId) ?? null;
    if (known && withoutHash(known.url) === withoutHash(landed) && known.page.isClosed?.() !== true) {
      page = known.page;
      currentUrl = page.url();
      return { ok: true, url: currentUrl, pageId, tabId: localTabId, reused: true };
    }

    const target = known && known.page.isClosed?.() !== true ? known.page : page;
    if (!target) return refusal('browser_unavailable', 'this session has no page to navigate');

    try {
      const { verdict } = await openDocument(target, landed);
      if (verdict.blocked === true) {
        return refusal(verdict.code, verdict.message, {
          url: target.url(),
          pageId,
          status: verdict.status,
          quote: verdict.quote
        });
      }
    } catch (error) {
      return refusal('navigation_failed', `the page did not open: ${String(error?.message ?? error).slice(0, 200)}`, {
        url: landed
      });
    }

    page = target;
    currentUrl = target.url();
    openedPages.set(pageId, { page: target, url: currentUrl });
    return { ok: true, url: currentUrl, pageId, tabId: localTabId, reused: false };
  }

  /** Evaluates one expression in the session's page, or answers null when the page is gone. */
  async function evaluate(expression, timeoutMs = 20000) {
    const target = requirePage();
    if (!target) return null;
    const budget = Number.isFinite(timeoutMs) ? timeoutMs : 20000;
    let timer = null;
    try {
      return await Promise.race([
        target.evaluate(expression),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), budget);
          timer.unref?.();
        })
      ]);
    } catch (error) {
      log.warn('browser', {
        step: 'evaluate-failed',
        sessionId: localSession(),
        message: String(error?.message ?? error).slice(0, 200)
      });
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * THE RUN OF ONE DOCUMENT.
   *
   * The payload ALREADY STARTED: the document-start script ran it before the site's own JavaScript, and
   * the document kept a record of it. This method therefore:
   *
   *   1. reads that record (a document that never ran it — a page that predates the launch, or a
   *      payload that arrived after the context was built — is injected NOW with the same plan);
   *   2. STAMPS the execution id this server just minted onto the record, so the document is now a
   *      named run and its later requests are correlated;
   *   3. AWAITS the scripts' own outcome, so a script that threw is reported by NAME — and a script
   *      that already finished is not run a second time.
   *
   * `onExecution` is called before the wait, because the payload's first request may arrive while the
   * scripts are still running: the run must have a name by then.
   */
  async function inject({ tabId: localId = localTabId, frameId = 0, onExecution = null } = {}) {
    if (!context) {
      const resolved = await open();
      if (resolved.ok !== true) return resolved;
    }

    const gate = payloads.gate();
    if (gate.ready !== true) {
      return refusal(gate.blocked ?? 'no_payload', gate.reason ?? 'the payload is not ready', {
        blocked: gate.blocked ?? 'no_payload'
      });
    }
    const active = payloads.active();
    if (active.ok !== true) return refusal(active.error, active.message, { blocked: active.blocked ?? active.error });

    const target = requirePage();
    if (!target) return refusal('browser_unavailable', 'this session has no page open');

    const url = target.url();
    const routed = resolvePage(url, active.record.manifest?.pages, active.record.scripts);
    if (routed.ok !== true) return refusal(routed.error, routed.message, { url });

    // A BLOCK PAGE IS NOT A PAGE TO AUTOMATE. The site has already refused this browser; running the
    // payload here would send it MORE requests from a session it just rejected, which is exactly how a soft
    // block becomes a hard one. The refusal is returned before the document is touched.
    const verdict = await verdictFor(target, null);
    if (verdict.blocked === true) {
      log.warn('browser', {
        step: 'payload-refused',
        sessionId: localSession(),
        code: verdict.code,
        status: verdict.status,
        url
      });
      return refusal(verdict.code, verdict.message, { url, status: verdict.status, quote: verdict.quote });
    }

    // THE DOCUMENT'S OWN RUN, ADOPTED — never renamed. `open()` mints the name BEFORE the document
    // exists, because the payload starts at document-start and its first request is already on the wire
    // by the time this method runs; minting a second name here would leave every request it already
    // sent belonging to an id no session recorded ("the request does not name the run it belongs to").
    // A document injected into a runtime that never opened a browser is the one case that mints here.
    const runId = executionId ?? newExecutionId();
    executionId = runId;

    if (typeof onExecution === 'function') {
      try {
        onExecution({
          executionId: runId,
          pageId: routed.page.id,
          payloadId: active.id,
          payloadVersion: active.version,
          url,
          tabId: localTabId,
          frameId
        });
      } catch (error) {
        log.problem('browser', { step: 'execution-hook', message: String(error?.message ?? error).slice(0, 160) });
      }
    }

    const key = localSession();
    let probe = await evaluate(PROBE);
    let record = probe?.installed ?? null;
    let already = record !== null && record.sessionId === key && record.pageId === routed.page.id;

    if (!already) {
      // A DOCUMENT THAT NEVER RAN THE PAYLOAD IS INJECTED NOW — with the SAME plan, so the manifest
      // contract and the script order are decided by one implementation only.
      const source = initScript({
        plan: planFor(active),
        sessionId: key,
        token,
        timeoutMs: configured().payloadTimeoutMs
      });
      await evaluate(source);
      probe = await evaluate(PROBE);
      record = probe?.installed ?? null;
      already = record !== null && record.sessionId === key && record.pageId === routed.page.id;
      if (!already) {
        return refusal('injection_failed', 'the payload could not be installed in this document', { url });
      }
    }

    await evaluate(stampScript(runId));

    /**
     * THE RUN IS NOT THE LOAD.
     *
     * `AWAIT` resolves the document's own `__ifyDocument.done` — the promise the payload's entry settles when the
     * RUN ends. For a chain that is minutes, and for a TEAM MEMBER it may be hours: a member that authenticated
     * waits for assignments until the main session is over (organizer-contract §14–§21). Awaiting that here held
     * the whole `POST /sessions/:id/start` response — and the cPanel's Start with it — for the payload's lifetime
     * (the 10-minute `payloadTimeoutMs` was the only thing that ever ended it). A live three-child run proved it:
     * the page opened, the payload ran, the plan was declared, and the request never came back.
     *
     * So the wait is BOUNDED: a payload that fails to LOAD settles `done` at once (a throw during evaluation), and
     * that refusal is preserved exactly as it was. A payload that is still running after the grace period is
     * INSTALLED AND RUNNING — which is what this call is about — and its outcome is left to the run itself (its
     * own log, its own progress and its own Organizer reports). Nothing about the release of the browser, the
     * execution identity or the injection is shortened: those all happened above.
     */
    const awaited = evaluate(AWAIT, configured().payloadTimeoutMs).then((outcome) => ({ settled: true, outcome }));
    /** A run that never settles must not become an unhandled rejection when the page closes. */
    awaited.catch(() => {});
    const outcome = await Promise.race([
      awaited,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ settled: false, outcome: null }), LOAD_GRACE_MS);
        if (typeof timer.unref === 'function') timer.unref();
      })
    ]);
    if (outcome.settled === true && outcome.outcome && outcome.outcome.ok === false) {
      return refusal(
        outcome.outcome.code ?? 'script_failed',
        outcome.outcome.message ?? 'a payload script failed',
        { script: outcome.outcome.script ?? null, stage: 'PAYLOAD' }
      );
    }

    currentUrl = target.url() || url;
    installed = {
      executionId: runId,
      pageId: routed.page.id,
      payloadId: active.id,
      payloadVersion: active.version,
      state: 'completed',
      installedAt: iso()
    };
    lastPayload = {
      ok: true,
      executionId: runId,
      pageId: routed.page.id,
      payloadId: active.id,
      payloadVersion: active.version,
      url: currentUrl,
      tabId: localTabId,
      scripts: Array.isArray(outcome?.outcome?.scripts) ? outcome.outcome.scripts : routed.names,
      at: iso()
    };

    log.info('browser', {
      step: 'payload-ran',
      sessionId: key,
      pageId: routed.page.id,
      executionId: runId,
      payloadVersion: active.version,
      scripts: lastPayload.scripts.length,
      documentStart: true
    });

    return {
      ok: true,
      injected: true,
      confirmed: true,
      executionId: runId,
      pageId: routed.page.id,
      payloadId: active.id,
      payloadVersion: active.version,
      url: currentUrl,
      tabId: localTabId,
      frameId,
      localTabId,
      scripts: lastPayload.scripts,
      /** True when the document had already started the payload before this call (the normal case). */
      already,
      facade: 'playwright'
    };
  }

  /**
   * THE OUTCOME of the run `inject()` already performed.
   *
   * Nothing is executed here — the payload ran in the page, at document_start — and nothing is reported
   * as completed that the document did not confirm.
   */
  async function execute({ tabId: localId = localTabId, frameId = 0 } = {}) {
    if (!lastPayload) return refusal('not_injected', 'no payload has run in this session yet');
    return {
      ok: true,
      state: 'completed',
      pageId: lastPayload.pageId,
      executionId: lastPayload.executionId,
      localTabId,
      frameId,
      outcome: {
        pageId: lastPayload.pageId,
        payloadVersion: lastPayload.payloadVersion,
        url: lastPayload.url,
        tabId: lastPayload.tabId,
        scripts: lastPayload.scripts,
        at: lastPayload.at
      }
    };
  }

  /**
   * WHAT THE DOCUMENT ITSELF SAYS IT IS RUNNING.
   *
   * It never asks this process's memory: a frame id is reused by every document that ever occupies it,
   * so the only honest answer is the one the current document carries. A document with no record has
   * run nothing; a document whose record names an execution HAS run — which is what stops a replayed
   * navigation from doubling a run.
   */
  async function inspect({ tabId: localId = localTabId, frameId = 0 } = {}) {
    const probe = await evaluate(PROBE, 5000);
    if (!probe) return refusal('frame_unreachable', 'this session has no reachable page');
    const record = probe.installed ?? null;
    return {
      ok: true,
      url: probe.href ?? currentUrl,
      tabId: localTabId,
      localLocalTabId: localTabId,
      localTabId,
      frameId,
      installed: record,
      /** Whether THIS document has already run a payload (its record names an execution). */
      ran: Boolean(record && record.executionId),
      at: iso()
    };
  }

  /**
   * APPLIES THE SELECTED PROXY — LIVE when a browser is up.
   *
   * THE BROWSER IS POINTED AT THIS SESSION'S OWN RELAY (`relay.js`), not at the proxy, so a change is a move
   * of the relay's upstream and takes effect for the next connection. Nothing is stopped, restarted or
   * relaunched: the document keeps running, the window (when there is one) stays open, and a request already
   * in flight finishes on the egress it started on.
   *
   * WHEN THERE IS NO BROWSER the answer is the same as it has always been — the choice is RECORDED
   * (`scope: 'session-profile'`) and the next launch dials it. And if a manager has no relay to move (an
   * older wiring, a launch that predates this rule) the change is reported as `restartRequired` rather than
   * claimed as applied, because claiming an egress that is not in effect is the one thing this method must
   * never do.
   */
  async function applyProxy({ force = false } = {}) {
    /**
     * A MOVE THAT WOULD GO DIRECT IS NOT A MOVE. `setEgress(key, null)` means "run direct" to the relay, so it
     * may only be reached by a session that really has no proxy. A selected proxy that cannot be resolved is a
     * refusal — the relay keeps the upstream it has, and the caller is told why instead of being told it moved.
     */
    const egress = desiredEgress();
    if (egress.ok !== true) {
      log.problem('browser', {
        step: 'egress-unresolved',
        sessionId: localSession(),
        proxyId: egress.proxyId,
        reason: egress.reason
      });
      return {
        ok: false,
        error: egress.error,
        reason: egress.reason,
        message: egress.message,
        proxyId: egress.proxyId
      };
    }

    const connection = egress.connection;
    const wanted = connection?.id ?? null;
    const running = context !== null;

    if (!force && wanted === appliedProxyId) return { ok: true, applied: appliedProxyId, unchanged: true };
    if (!running) {
      appliedProxyId = wanted;
      return { ok: true, applied: appliedProxyId, scope: 'session-profile' };
    }

    // THE LIVE PATH. `setEgress` swaps the relay's upstream; a refusal there is the answer, never a guess.
    const key = localSession();
    const moved =
      key && typeof browser.setEgress === 'function' ? browser.setEgress(key, connection ?? null) : null;

    if (moved && moved.ok !== true) {
      return {
        ok: false,
        error: moved.error ?? 'proxy_unavailable',
        message: moved.message ?? 'the session egress could not be moved',
        proxyId: wanted
      };
    }

    if (moved?.live === true) {
      const previous = appliedProxyId;
      appliedProxyId = wanted;
      log.info('browser', {
        step: 'proxy-live',
        sessionId: key,
        from: previous,
        to: wanted,
        direct: moved.direct === true,
        relayPort: moved.port ?? null
      });
      return {
        ok: true,
        applied: appliedProxyId,
        previous,
        live: true,
        direct: moved.direct === true,
        scope: 'session-relay',
        relayPort: moved.port ?? null
      };
    }

    if (wanted === appliedProxyId) return { ok: true, applied: appliedProxyId, unchanged: true };

    // A RUNNING BROWSER WITH NO RELAY TO MOVE: the change is recorded and applied by the next launch, and the
    // caller is told so instead of being told it is already in effect.
    log.info('browser', {
      step: 'proxy-pending',
      sessionId: localSession(),
      from: appliedProxyId,
      to: wanted,
      reason: 'applied on the next launch'
    });
    return {
      ok: true,
      applied: wanted,
      live: appliedProxyId,
      restartRequired: true,
      scope: 'session-profile'
    };
  }

  /**
   * The counterpart of `applyProxy`: the session runs DIRECT.
   *
   * A running browser is moved to the direct egress the same way (`set(null)`), so removing a proxy is as live as
   * choosing one. It is an OPERATOR DECISION and nothing else: a session that still has a proxy selected is not
   * turned direct here, because a clear that arrives as a side effect (a stop, a re-apply, a failed rotation)
   * must never change where the site sees this session coming from.
   */
  async function clearProxy() {
    const selected = selectedProxyId();
    if (selected) {
      log.warn('browser', { step: 'egress-clear-refused', sessionId: localSession(), proxyId: selected });
      return {
        ok: false,
        error: 'proxy_unavailable',
        reason: 'proxy_required',
        proxyId: selected,
        message: 'this session still has a proxy selected, so its egress was not changed to direct'
      };
    }

    const wasLive = context !== null;
    const key = localSession();

    if (wasLive && key && typeof browser.setEgress === 'function') {
      const moved = browser.setEgress(key, null);
      if (moved && moved.ok !== true) {
        return {
          ok: false,
          error: moved.error ?? 'proxy_unavailable',
          message: moved.message ?? 'the session egress could not be moved'
        };
      }
      if (moved?.live === true) {
        appliedProxyId = null;
        log.info('browser', { step: 'proxy-live', sessionId: key, from: moved.previous ?? null, to: null, direct: true });
        return { ok: true, applied: null, live: true, direct: true, scope: 'session-relay', relayPort: moved.port ?? null };
      }
    }

    if (appliedProxyId === null) return { ok: true, applied: null, unchanged: true };
    appliedProxyId = null;
    return {
      ok: true,
      applied: null,
      scope: 'session-profile',
      ...(wasLive ? { restartRequired: true } : {})
    };
  }

  /** The CDP session `IFY.cdp` needs, attached on first use. */
  async function cdp() {
    if (cdpSession) return cdpSession;
    if (!context || !page) return null;
    try {
      cdpSession = await context.newCDPSession(page);
      return cdpSession;
    } catch (error) {
      log.warn('browser', {
        step: 'cdp-unavailable',
        sessionId: localSession(),
        message: String(error?.message ?? error).slice(0, 200)
      });
      return null;
    }
  }

  /** Delivers ONE CDP event to the document that subscribed to it. */
  async function deliver(tag, method, params) {
    const target = requirePage();
    if (!target) return false;
    try {
      return await target.evaluate(
        (payload) => (typeof window.__ifyDeliver === 'function' ? window.__ifyDeliver(payload.tag, payload.method, payload.params) : false),
        { tag, method, params: params ?? {} }
      );
    } catch {
      // The document is gone; its subscription ended with it.
      return false;
    }
  }

  /**
   * DELIVERS ONE `actions` ENVELOPE INTO THE DOCUMENT, AND READS THE DOCUMENT'S OWN ANSWER.
   *
   * ONE implementation for the two things that travel this way, because they ARE the same delivery: the
   * operator's `ui.trigger` (a click asking the payload to run a button it registered) and the Organizer's
   * decision (a main session telling one of its children what to do). The hook is the one the page already
   * exposes (`window.__ifyDeliver`, on the reserved actions channel), the payload's own handler —
   * registered with `IFY.events.on` — runs IN THE PAGE, and its answer travels back here.
   *
   * THE PAYLOAD DECIDES WHAT HAPPENS. Nothing in this server interprets the action, no code is accepted from
   * a surface, and the wording of a refusal belongs to the caller: a trigger has said "trigger" since the
   * extension era, and an Organizer decision is not a trigger.
   */
  async function deliverEnvelope(target, envelope, { actionId = null, step = 'action', unanswered = 'the document did not answer' } = {}) {
    try {
      const answer = await target.evaluate(
        (payload) =>
          typeof window.__ifyDeliver === 'function'
            ? window.__ifyDeliver(payload.tag, payload.method, payload.params)
            : { handled: false, results: [], reason: 'no_facade' },
        { tag: ACTIONS_CHANNEL, method: `actions.${envelope?.action ?? 'action'}`, params: envelope }
      );

      if (answer === false || answer === null || answer === undefined) {
        return refusal('action_undelivered', 'this document has no handler for the action');
      }
      const handled = answer?.handled === true;
      const results = Array.isArray(answer?.results) ? answer.results : [];
      const detail = { actionId, action: envelope?.action ?? null };
      if (!handled) {
        log.info('browser', { step: `${step}-unhandled`, sessionId: localSession(), ...detail });
        return { ok: true, handled: false, results, actionId };
      }

      log.info('browser', { step: `${step}-delivered`, sessionId: localSession(), ...detail, answers: results.length });
      return { ok: true, handled: true, results, actionId };
    } catch (error) {
      log.warn('browser', {
        step: `${step}-delivery-failed`,
        sessionId: localSession(),
        actionId,
        message: String(error?.message ?? error).slice(0, 200)
      });
      return refusal('action_undelivered', unanswered);
    }
  }

  /**
   * DELIVERS ONE `actions / ui / trigger` INTO THE DOCUMENT.
   *
   * The cPanel sends an id and nothing else, and the id must already be registered by THIS session's document
   * (the session checks that before calling this), so a surface can never invoke an action the payload never
   * asked for.
   */
  async function triggerAction({ id, action = null } = {}) {
    const target = requirePage();
    if (!target) return refusal('browser_unavailable', 'this session has no open page to trigger');
    const actionId = typeof id === 'string' ? id.trim() : '';
    if (!actionId) return refusal('action_id_required', 'a trigger needs the action id');

    const envelope = {
      type: 'actions',
      lan: 'ui',
      action: 'trigger',
      data: { id: actionId, disappear: action?.disappear ?? null },
      context: { sessionId: localSession(), pageId: installed?.pageId ?? null, executionId: executionId ?? null }
    };

    return deliverEnvelope(target, envelope, {
      actionId,
      unanswered: 'the document did not answer the trigger'
    });
  }

  /**
   * DELIVERS ONE SERVER-BUILT `actions` ENVELOPE INTO THE DOCUMENT — the Organizer's decision today.
   *
   * The caller supplies the class, the method and the data; the RUNTIME adds the document's own context
   * (`sessionId`, `pageId`, `executionId`), because those are facts about this session's page and not
   * something a caller may claim. Routing metadata the protocol defines — `mainSessionId`, `routedBy`,
   * `requestedBy`, `correlates` — travels in the same `context`, which is where the contract puts it: OUTSIDE
   * the event's own five fields.
   *
   * @param {{lan: string, action: string, data?: object, context?: object}} input
   * @returns {Promise<object>} `{ ok, handled, results, actionId }`, or a named refusal
   */
  async function deliverAction({ lan = null, action = null, data = {}, context: routing = {} } = {}) {
    const target = requirePage();
    if (!target) return refusal('browser_unavailable', 'this session has no open page to deliver to');

    const actionClass = typeof lan === 'string' && lan.trim() ? lan.trim() : '';
    if (!actionClass) return refusal('action_class_required', 'a delivery needs the action class it belongs to');
    const method = typeof action === 'string' && action.trim() ? action.trim() : '';
    if (!method) return refusal('action_required', 'a delivery needs the action it carries');

    const envelope = {
      type: 'actions',
      lan: actionClass,
      action: method,
      data: isPlainObject(data) ? data : {},
      context: {
        sessionId: localSession(),
        pageId: installed?.pageId ?? null,
        executionId: executionId ?? null,
        ...(isPlainObject(routing) ? routing : {})
      }
    };

    return deliverEnvelope(target, envelope, { actionId: null, unanswered: 'the document did not answer the delivery' });
  }

  /** Releases the CDP session and every subscription it carried. */
  async function closeCdp() {
    subscriptions.clear();
    const session = cdpSession;
    cdpSession = null;
    if (!session) return;
    try {
      await session.detach();
    } catch {
      // An already-detached session needs no release.
    }
  }


  /**
   * WHERE THIS SESSION'S TRAFFIC REALLY LEAVES — asked of the RELAY, never inferred from the selection.
   *
   * The distinction the whole relay architecture depends on: `proxyId` is what the operator configured, and
   * `upstreamId` is what the relay is actually dialling. They are reported separately because they can disagree
   * — that disagreement IS the bug a direct fallback produces, and a snapshot that hid it would report an egress
   * the site never sees.
   *
   * `direct` describes the relay too, and is `null` when there is no relay to ask (nothing is running, so
   * nothing is claimed). `healthy` is the one field a surface needs: `null` when there is no browser to judge,
   * `true` when the relay is dialling exactly the proxy this session selected (or when running direct is what
   * this session is), `false` when a proxy is selected and the traffic is not going through it.
   */
  function egressStatus() {
    const key = localSession();
    const selected = selectedProxyId();
    const reported = key && typeof browser.egressOf === 'function' ? browser.egressOf(key) : null;
    const relay_ = reported?.relay ?? null;
    const running = relay_?.listening === true;
    const upstreamId = running ? relay_.upstreamId ?? null : null;
    const direct = running ? relay_.direct === true : null;
    return {
      /** The proxy this session selected — the configured egress. */
      proxyId: selected,
      /** The upstream the relay is dialling right now — the APPLIED egress. */
      upstreamId,
      direct,
      /** `null` when no browser is running (nothing to judge), never a guess. */
      healthy: selected ? (running ? direct !== true && upstreamId === selected : null) : running ? direct === true : null,
      relay: running ? { port: relay_.port, url: relay_.url } : null
    };
  }

  /** The non-secret snapshot a surface shows. Never a cookie, never a credential, never a path. */
  function status() {
    const payloadStatus = payloads.status();
    const key = localSession();
    return {
      browser: {
        open: context !== null,
        running: key ? browser.isRunning(key) === true : false,
        /**
         * WHETHER THE BROWSER THIS SESSION IS RUNNING IN HAS A WINDOW *NOW*.
         *
         * It is the session's mode (`headless`/`headful`) UNLESS the operator asked to see it, in which case the
         * browser in front of them is a headed one whatever the session was created as. A card that says "headless"
         * while a window is on screen would be lying, and a look is not a setting.
         */
        headless: mode === 'headless' && visible !== true,
        tabId: localTabId,
        url: currentUrl,
        proxy: appliedProxyId,
        /**
         * THE EGRESS, AS IT IS: the proxy this session selected, the upstream the relay is really dialling, and
         * whether that is direct. `proxy` above is kept unchanged for every existing reader; this is the field
         * that can show a disagreement, which is exactly what a silent direct fallback used to hide.
         */
        egress: egressStatus(),
        /** The profile belongs to the SESSION — one directory per session, never shared. */
        profile: 'session',
        driver: 'playwright',
        channel: 'chrome'
      },
      payload: {
        id: payloadStatus.payloadId ?? payloads.id ?? null,
        version: payloadStatus.version ?? null,
        ready: payloadStatus.ready === true,
        blocked: payloadStatus.blocked ?? null,
        reason: payloadStatus.reason ?? null
      },
      contexts: installed ? [{ tabId: localTabId, executionId: installed.executionId, pageId: installed.pageId }] : [],
      limits: { contexts: 1 }
    };
  }

  /**
   * ENDS THIS SESSION'S BROWSER WORK.
   *
   * The context is closed — Chrome exits, its profile is written to disk — and the DIRECTORY IS KEPT.
   * That is what makes the next start the same browser: cookies, storage and cache are still there.
   * Nothing is deleted here; deleting a session's data is `browser.removeProfile()`, which only the
   * delete path calls.
   */
  async function close() {
    await closeCdp();
    const key = localSession();
    if (key) await browser.close(key, { reason: 'session closed' });

    context = null;
    page = null;
    pageBridge = null;
    openedPages.clear();
    executionId = null;
    installed = null;
    lastPayload = null;
    currentUrl = null;
    appliedProxyId = null;
    // A LOOK IS NOT A SETTING: the browser this flag described is gone, so the next launch uses the session's mode.
    visible = false;
    log.info('browser', { step: 'closed', sessionId: key });
    return { ok: true };
  }

  /**
   * SHOWS THIS SESSION'S BROWSER IN A WINDOW — a CONTROLLED HANDOFF, not a configuration change.
   *
   * THE TECHNICAL FACT, stated plainly: Chromium's headless mode is decided when the PROCESS starts, and neither
   * Playwright nor CDP can turn a running headless process into one with a window. `Target.createTarget({ newWindow })`
   * makes another window INSIDE headless mode, which is still invisible. So "show me this browser" can only be done by
   * replacing the browser process.
   *
   * WHAT IS PRESERVED ACROSS THE HANDOFF, because it all lives outside the process:
   *
   *   - the SESSION (same id, same row, same state — it is never stopped, deleted or restarted at the session level);
   *   - the PROFILE DIRECTORY (the same one, so cookies, storage and sign-ins are exactly as they were);
   *   - the PROXY (the launch option is the session's own selection, read again here);
   *   - the COMPLETED WORKFLOW (its progress, its outcome and the group's winner record are not touched).
   *
   * ORDER, and it is the safety rule: the headless context is CLOSED FIRST (`close()` disposes it and lets Chrome
   * flush the profile), and only then is the same directory launched again — one profile directory, one browser, never
   * two processes sharing it. The manager refuses a second launch on a directory that is still held, so a race here
   * fails loudly instead of corrupting a profile.
   *
   * THE PAYLOAD IS NOT RE-RUN. This is a look at a finished browser: it opens the SAME url the session was on, with
   * no document-start script and no bridge, so nothing re-executes the completed workflow.
   */
  async function reveal() {
    const key = localSession();
    if (!key) return refusal('session_unknown', 'this runtime does not know its session');
    if (!context) return refusal('browser_unavailable', 'this session has no browser open to show');

    // ALREADY VISIBLE: nothing to replace, and nothing to report as if we had.
    if (visible === true) {
      return { ok: true, sessionId: key, alreadyVisible: true, headless: false, url: currentUrl, handoff: false };
    }

    const url = currentUrl ?? (page ? page.url() : null);
    // THE HANDOFF LAUNCHES A NEW PROCESS, so it takes the same guard as an ordinary start: a session whose
    // selected proxy cannot be resolved is not shown in a window that would come up direct.
    const egress = desiredEgress();
    if (egress.ok !== true) {
      return refusal(egress.error, egress.message, { sessionId: key, proxyId: egress.proxyId, reason: egress.reason });
    }
    const proxy = egress.connection;

    // ---- 1. THE HEADLESS PROCESS GOES FIRST (one directory, one browser).
    await close();

    // ---- 2. THE SAME DIRECTORY, THE SAME PROXY, A WINDOW THIS TIME.
    visible = true;
    let launched = null;
    try {
      launched = await browser.open({
        sessionId: key,
        headless: false,
        proxy,
        // NO DOCUMENT-START SCRIPT: the workflow already finished, and showing the browser must not run it again.
        initScripts: [],
        token: (token = newBridgeToken()),
        bridge: null
      });
    } catch (error) {
      // A LAUNCH THAT THREW IS STILL A LAUNCH THAT FAILED: report it in the same shape as a refusal, and never leave the
      // visibility flag claiming a window that does not exist.
      log.warn('browser', {
        step: 'reveal-launch-failed',
        sessionId: key,
        message: String(error?.message ?? error).slice(0, 200)
      });
      visible = false;
      return {
        ok: false,
        error: 'launch_failed',
        message: `the browser could not be opened visibly: ${String(error?.message ?? error).slice(0, 160)}`,
        sessionId: key,
        handoff: true,
        shown: false
      };
    }
    if (launched.ok !== true) {
      // THE WINDOW DID NOT OPEN. The flag goes back, so the next attempt tries again instead of claiming success.
      visible = false;
      return {
        ...launched,
        sessionId: key,
        handoff: true,
        shown: false
      };
    }

    context = launched.context;
    page = context.pages()[0] ?? (await context.newPage());
    appliedProxyId = proxy?.id ?? null;

    // ---- 3. THE SAME PAGE THE SESSION WAS LOOKING AT.
    let landed = page.url();
    if (typeof url === 'string' && /^https?:/i.test(url) && url !== landed) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: configured().navigationTimeoutMs });
        landed = page.url();
      } catch (error) {
        // THE BROWSER IS STILL VISIBLE and usable even if the site does not answer this time; the operator can click.
        log.warn('browser', {
          step: 'reveal-navigation-failed',
          sessionId: key,
          message: String(error?.message ?? error).slice(0, 200)
        });
      }
    }
    currentUrl = landed;

    log.info('browser', { step: 'revealed', sessionId: key, headless: false, proxyId: appliedProxyId, url: currentUrl });
    return {
      ok: true,
      sessionId: key,
      alreadyVisible: false,
      headless: false,
      visible: true,
      handoff: true,
      shown: true,
      url: currentUrl,
      proxyId: appliedProxyId
    };
  }

  /** Records a url the browser reported after a navigation inside the page. */
  function noteNavigation({ url, tabId: browserTab = null } = {}) {
    if (typeof url === 'string' && url) currentUrl = url;
    return { ok: true, url: currentUrl, tabId: localTabId, browserTabId: browserTab };
  }

  /** A page-originated readiness report has no meaning here: the document reports its own outcome. */
  function noteReady() {
    return { ok: true, recorded: false, reason: 'playwright_runtime' };
  }

  /** This runtime does not evaluate arbitrary code on request; the payload already runs in the page. */
  async function evaluateUnsupported() {
    return refusal('not_supported', 'the payload runs in the page; the server does not evaluate code on request');
  }

  return {
    open,
    navigate,
    inject,
    execute,
    inspect,
    applyProxy,
    clearProxy,
    triggerAction,
    /** Delivers one server-built `actions` envelope (an Organizer decision) into this session's document. */
    deliverAction,
    /** Shows the OPEN browser in a window (a controlled handoff); see `reveal()` above. */
    reveal,
    status,
    close,
    noteNavigation,
    noteReady,
    evaluate: evaluateUnsupported,
    /** The url the session's page is on, as the browser reports it. */
    currentUrl: () => currentUrl,
    /** Every operation the payload's bridge may ask for (see `./bridge.js`). */
    ops,
    /** The local page key this session's runs are recorded under. */
    get tabId() {
      return localTabId;
    },
    /** Whether a browser is open for this session. */
    get isOpen() {
      return context !== null;
    },
    /** The document-start secret of the CURRENT launch (a diagnostic; never shown to a surface). */
    get bridgeToken() {
      return token;
    },
    contexts: () => (installed ? [{ tabId: localTabId, executionId: installed.executionId, pageId: installed.pageId }] : [])
  };
}

const withoutHash = (value) => String(value ?? '').split('#')[0];
