/**
 * PAYLOAD INJECTION — the document-start lane, with no extension anywhere in it.
 *
 * WHAT HAPPENS, IN ORDER, IN EVERY DOCUMENT THE MANIFEST MATCHES
 *
 *   1. Playwright's `context.addInitScript()` runs this script at document creation, before the site's
 *      own JavaScript (the equivalent of a Manifest V3 `document_start` content script, except it runs
 *      in the page's MAIN world — the payload sees `window`, `document` and the site's globals).
 *   2. The url is matched against the ACTIVE payload's own `pages` with the SAME substring rule
 *      `payload/pages.js` implements (that module stays the only definition; the mirror below is locked
 *      to it by `test/unit/browser-injection.test.js`).
 *   3. The IFY facade is installed FIRST, so the payload's very first statement may call it.
 *   4. The page's scripts run in manifest order, each awaited, and the first failure stops the
 *      sequence with the script's NAME — the run reports which script threw.
 *   5. The document keeps an install record (`window.__ifyDocument`) that the local server reads back
 *      through `probe()`. That record is what makes a reload run once and a route change run nothing:
 *      a NEW document has no record, an EXISTING one already ran.
 *
 * SPA NAVIGATION IS REPORTED, NOT DECIDED. `history.pushState`/`replaceState`/`popstate`/`hashchange`
 * are observed and reported to the local server, which decides against the active manifest whether the
 * url is eligible — exactly the division of labour the route contract already states.
 */

import { bootstrap as facadeBootstrap } from './facade.js';

/** The reserved global the document's install record lives under. Never enumerable. */
export const RECORD_KEY = '__ifyDocument';

/**
 * The document bootstrap. SELF-CONTAINED: Playwright serialises this function's source, so it may
 * reference nothing from module scope. Everything it needs arrives as arguments.
 *
 * @param {(config: object) => object} installFacade - the IFY facade installer (see `./facade.js`)
 * @param {object} config - the run plan (see `initScript()`)
 * @returns {boolean} whether this document started the payload
 */
function documentBootstrap(installFacade, config) {
  if (window.__ifyDocument) return false;

  /** THE MATCHING RULE — identical to `matchPage()` in `payload/pages.js`. */
  function pick(url, pages) {
    if (typeof url !== 'string' || !url || !Array.isArray(pages)) return null;
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      if (!page || typeof page !== 'object') continue;
      const patterns = Array.isArray(page.match) ? page.match : [];
      for (let pattern = 0; pattern < patterns.length; pattern += 1) {
        const value = patterns[pattern];
        if (typeof value === 'string' && value.trim() && url.indexOf(value) >= 0) return page;
      }
    }
    return null;
  }

  let url = '';
  try {
    url = String(location.href || '');
  } catch (error) {
    url = '';
  }

  /** SPA ROUTE CHANGES ARE OBSERVED HERE AND DECIDED BY THE SERVER. */
  function observe(record) {
    if (config.history === false) return;
    const report = function (next) {
      const bridge = window.__ifyBridge;
      if (typeof bridge !== 'function') return;
      try {
        bridge({
          token: config.token,
          use: 'navigation.report',
          payload: { transition: 'spa' },
          url: next,
          sessionId: config.sessionId
        });
      } catch (error) {
        /* a report that cannot be sent must not break the site's own navigation */
      }
    };
    let last = record.url;
    let timer = null;
    const schedule = function () {
      let current = last;
      try {
        current = String(location.href || '');
      } catch (error) {
        return;
      }
      if (current === last) return;
      last = current;
      record.lastUrl = current;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        report(current);
      }, 300);
    };
    for (const method of ['pushState', 'replaceState']) {
      const original = window.history && window.history[method];
      if (typeof original !== 'function') continue;
      window.history[method] = function () {
        const answer = original.apply(this, arguments);
        try {
          schedule();
        } catch (error) {
          /* observation must never change what the route change did */
        }
        return answer;
      };
    }
    try {
      window.addEventListener('popstate', schedule);
      window.addEventListener('hashchange', schedule);
    } catch (error) {
      /* a document that cannot listen simply reports no route change */
    }
  }

  /** Runs the page's scripts IN MANIFEST ORDER, one at a time, and reports the first failure. */
  function runScripts(jobs, record) {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    let index = 0;
    function fail(job, error) {
      record.state = 'failed';
      record.error = {
        script: job.name,
        code: (error && error.code) || 'script_failed',
        message: String((error && error.message) || error).slice(0, 400)
      };
      return { ok: false, script: job.name, code: record.error.code, message: record.error.message };
    }
    function step() {
      if (index >= jobs.length) {
        record.state = 'done';
        record.script = null;
        return {
          ok: true,
          scripts: jobs.map(function (job) {
            return job.name;
          })
        };
      }
      const job = jobs[index];
      index += 1;
      record.script = job.name;
      let running = null;
      try {
        running = new AsyncFunction(job.source).call(window);
      } catch (error) {
        return fail(job, error);
      }
      return Promise.resolve(running).then(step, function (error) {
        return fail(job, error);
      });
    }
    return Promise.resolve().then(step);
  }

  const page = pick(url, config.pages);
  if (!page || typeof page.id !== 'string' || !page.id) return false;

  const record = {
    sessionId: config.sessionId,
    pageId: page.id,
    payloadId: config.payloadId || null,
    payloadVersion: config.payloadVersion || null,
    executionId: null,
    state: 'starting',
    script: null,
    url: url,
    startedAt: new Date().toISOString(),
    error: null,
    done: null
  };
  try {
    Object.defineProperty(window, '__ifyDocument', {
      value: record,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    return false;
  }

  // THE FACADE FIRST: the payload's first statement may already be an IFY call.
  try {
    installFacade({
      token: config.token,
      sessionId: config.sessionId,
      pageId: page.id,
      events: config.events,
      variables: config.variables,
      timeoutMs: config.timeoutMs,
      context: { payloadId: config.payloadId || null, payloadVersion: config.payloadVersion || null }
    });
  } catch (error) {
    record.state = 'failed';
    record.error = { script: null, code: 'facade_failed', message: String((error && error.message) || error).slice(0, 400) };
    return false;
  }

  observe(record);

  const names = Array.isArray(page.script) ? page.script : [];
  const jobs = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name) continue;
    const source = config.scripts && typeof config.scripts[name] === 'string' ? config.scripts[name] : null;
    if (source === null) {
      record.state = 'failed';
      record.error = { script: name, code: 'script_missing', message: 'the payload does not supply "' + name + '"' };
      return false;
    }
    jobs.push({ name: name, source: source });
  }
  if (jobs.length === 0) {
    record.state = 'done';
    return true;
  }

  record.state = 'running';
  record.done = runScripts(jobs, record);
  return true;
}

/**
 * THE PLAN a document is given: the ACTIVE manifest's own pages (id, match and script names) and the
 * delivered sources for exactly the scripts those pages name.
 *
 * NOTHING IS INVENTED HERE. No page is added, no match rule is rewritten, no script is renamed: the
 * plan is a projection of the payload the local server already verified.
 *
 * @param {object} active - `payloads.active()` (`{ ok, id, version, record }`)
 */
export function planFor(active) {
  const record = active && active.ok === true ? active.record ?? {} : {};
  const manifest = record.manifest && typeof record.manifest === 'object' ? record.manifest : {};
  const delivered = record.scripts && typeof record.scripts === 'object' ? record.scripts : {};
  const pages = [];
  const scripts = {};
  for (const page of Array.isArray(manifest.pages) ? manifest.pages : []) {
    if (!page || typeof page !== 'object') continue;
    const id = typeof page.id === 'string' ? page.id.trim() : '';
    if (!id) continue;
    const match = (Array.isArray(page.match) ? page.match : []).filter(
      (entry) => typeof entry === 'string' && entry.trim()
    );
    const names = (Array.isArray(page.script) ? page.script : []).filter(
      (entry) => typeof entry === 'string' && entry.trim()
    );
    if (match.length === 0 || names.length === 0) continue;
    pages.push({ id, match: [...match], script: [...names] });
    for (const name of names) {
      if (typeof delivered[name] === 'string') scripts[name] = delivered[name];
    }
  }
  const events = (Array.isArray(manifest.schema?.events) ? manifest.schema.events : [])
    .filter((entry) => entry && typeof entry.type === 'string' && entry.type.trim())
    .map((entry) => ({
      type: entry.type.trim(),
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null
    }));
  return {
    pages,
    scripts,
    events,
    variables: declaredPaths(manifest?.schema?.variables),
    payloadId: active && active.ok === true ? active.id ?? null : null,
    payloadVersion: active && active.ok === true ? active.version ?? null : null
  };
}

/** Every declared variable path (`schema.variables.a.b`), in manifest order. */
export function declaredPaths(variables, prefix = 'schema.variables') {
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return [];
  const out = [];
  for (const [key, value] of Object.entries(variables)) {
    const path = `${prefix}.${key}`;
    const leaf = value && typeof value === 'object' && !Array.isArray(value) && typeof value.type !== 'string';
    if (leaf) out.push(...declaredPaths(value, path));
    else out.push(path);
  }
  return out;
}


/**
 * THE SOURCE PLAYWRIGHT REGISTERS FOR THIS SESSION.
 *
 * Composed by TEXT on purpose: `documentBootstrap` and the facade bootstrap are serialised functions,
 * and the whole expression evaluates in the page's main world before the site's first line.
 *
 * @param {object} input
 * @param {object} input.plan - `planFor(active)`
 * @param {string} input.sessionId
 * @param {string} input.token - the per-context secret the binding validates
 * @param {number} [input.timeoutMs] - a page request's own budget
 * @param {boolean} [input.history] - whether to observe SPA route changes (default true)
 */
export function initScript({ plan, sessionId, token, timeoutMs = 60000, history = true } = {}) {
  const config = {
    sessionId,
    token,
    payloadId: plan?.payloadId ?? null,
    payloadVersion: plan?.payloadVersion ?? null,
    pages: Array.isArray(plan?.pages) ? plan.pages : [],
    scripts: plan?.scripts && typeof plan.scripts === 'object' ? plan.scripts : {},
    events: Array.isArray(plan?.events) ? plan.events : [],
    variables: Array.isArray(plan?.variables) ? plan.variables : [],
    timeoutMs,
    history: history !== false
  };
  return (
    '(() => {' +
    `const CONFIG = ${JSON.stringify(config)};` +
    `const installFacade = ${facadeBootstrap.toString()};` +
    `const bootstrap = ${documentBootstrap.toString()};` +
    'try { return bootstrap(installFacade, CONFIG) === true; } catch (error) { return false; }' +
    '})()'
  );
}

/** The expression the local server evaluates to read a document's install record. */
export const PROBE = `(() => {
  const record = window.__ifyDocument;
  const href = typeof location !== 'undefined' ? location.href : null;
  if (!record || typeof record !== 'object') return { href: href, installed: null };
  const read = (value) => (typeof value === 'string' && value ? value : null);
  return {
    href: href,
    installed: {
      sessionId: read(record.sessionId),
      pageId: read(record.pageId),
      payloadId: read(record.payloadId),
      payloadVersion: read(record.payloadVersion),
      executionId: read(record.executionId),
      state: read(record.state),
      script: read(record.script),
      url: read(record.url),
      startedAt: read(record.startedAt),
      error: record.error && typeof record.error === 'object'
        ? { script: read(record.error.script), code: read(record.error.code), message: read(record.error.message) }
        : null
    }
  };
})()`;

/** The expression that stamps the server-minted execution id onto the document's record. */
export function stampScript(executionId) {
  return `(() => { const record = window.__ifyDocument; if (!record) return false; record.executionId = ${JSON.stringify(
    executionId
  )}; return true; })()`;
}

/** The expression the local server awaits to learn the page's script outcome (a promise in the page). */
export const AWAIT = `(() => {
  const record = window.__ifyDocument;
  if (!record || !record.done) return { ok: true, scripts: [] };
  return Promise.resolve(record.done).catch((error) => ({
    ok: false,
    code: (error && error.code) || 'script_failed',
    message: String((error && error.message) || error).slice(0, 400)
  }));
})()`;
