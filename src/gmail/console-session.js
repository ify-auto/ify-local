/**
 * THE GOOGLE CONSOLE SESSION — is the operator signed in, and may IFY act for them?
 *
 * WHAT IT OWNS. One question, asked of the console page: "is this browser signed in to Google Cloud
 * Console?" It answers with a STATE (`none` / `authenticating` / `authenticated` / `expired`), the account
 * email WHEN GOOGLE ITSELF EXPOSES IT on the page, and nothing else. It never reads, stores or returns a
 * cookie, a token or a header — those live only in the profile Chrome owns.
 *
 * HOW AUTHENTICATION IS DECIDED. IFY navigates to the console and looks at where it LANDED: a redirect to
 * Google's sign-in is "not authenticated", the console itself is "authenticated". The navigation is the
 * whole probe — there is no scraping, no password field, no MFA or CAPTCHA automation. The operator signs
 * in inside the window; IFY only reads the outcome.
 *
 * IT IS THE ONLY WAY TO THE PAGE. `evaluateInPage()` runs one function inside the authenticated console
 * origin and serialises with every other operation, so the browser has exactly one owner at a time. The
 * Google-specific request details live in `./console.js`, not here.
 */

import { CONSOLE_BROWSER_ERRORS } from './console-browser.js';

/** The console, and the sign-in host a redirect lands on. Overridable so a test can stand its own in. */
export const CONSOLE_URL = 'https://console.cloud.google.com/';
export const CONSOLE_HOST = 'console.cloud.google.com';
export const SIGN_IN_HOST = 'accounts.google.com';

/** The session states a surface may show. */
export const SESSION_STATES = Object.freeze({
  none: 'none',
  authenticating: 'authenticating',
  authenticated: 'authenticated',
  expired: 'expired'
});

/** The sentence a surface shows for each state, so the wording has ONE owner. */
export const SESSION_MESSAGES = Object.freeze({
  none: 'Google authentication is required to continue.',
  authenticating: 'Complete Google sign-in in the Chrome window opened by IFY.',
  authenticated: 'Google account connected.',
  expired: 'Your Google session has expired. Reconnect your Google account to continue.'
});

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The in-page probe. A pure function of the DOM — it reads a location and, at most, one public datum. */
function consoleProbe() {
  const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
  const IGNORE = /(google\.com|googleusercontent\.com|example\.com)$/i;
  const account = () => {
    const nodes = document.querySelectorAll(
      '[data-email], a[href*="SignOutOptions"], [aria-label*="Google Account"], [aria-label*="@"]'
    );
    for (const node of nodes) {
      for (const value of [node.getAttribute('data-email'), node.getAttribute('aria-label'), node.getAttribute('title')]) {
        const found = typeof value === 'string' ? value.match(EMAIL) : null;
        if (found && !IGNORE.test(found[0])) return found[0].toLowerCase();
      }
    }
    return null;
  };
  return {
    href: location.href,
    host: location.hostname,
    path: location.pathname,
    email: account()
  };
}

/**
 * The default classifier: a sign-in page (or a redirect to the sign-in host) is NOT authenticated; the
 * console host IS. Anything else is unknown, which is treated as not authenticated — IFY never assumes.
 */
export function classifyLanding(probe, { consoleHost = CONSOLE_HOST, signInHost = SIGN_IN_HOST } = {}) {
  const host = String(probe?.host ?? '');
  const path = String(probe?.path ?? '');
  if (host === signInHost) return SESSION_STATES.none;
  if (/(^|\/)(signin|ServiceLogin|v3\/signin)/i.test(path)) return SESSION_STATES.none;
  if (host === consoleHost) return SESSION_STATES.authenticated;
  return SESSION_STATES.none;
}

/**
 * Builds the session.
 *
 * @param {object} options
 * @param {object} options.browser - the console browser manager (`./console-browser.js`).
 * @param {string} [options.consoleUrl]
 * @param {string} [options.consoleHost]
 * @param {string} [options.signInHost]
 * @param {(probe: object) => string} [options.classify]
 * @param {number} [options.navigationTimeoutMs]
 * @param {object} [options.log]
 * @param {() => Date} [options.now]
 */
export function createConsoleSession({
  browser,
  consoleUrl = CONSOLE_URL,
  consoleHost = CONSOLE_HOST,
  signInHost = SIGN_IN_HOST,
  classify = (probe) => classifyLanding(probe, { consoleHost, signInHost }),
  navigationTimeoutMs = 45000,
  log = { info() {}, warn() {}, problem() {} },
  now = () => new Date()
} = {}) {
  if (!browser) throw new Error('the console session needs the console browser manager');

  let state = SESSION_STATES.none;
  let account = null;
  let at = null;
  /** True once a check has confirmed a sign-in, so a later sign-in page is an EXPIRY, not a first use. */
  let everAuthenticated = false;

  const iso = () => now().toISOString();

  /** The console ORIGIN, from the configured URL. A page outside it has an opaque origin. */
  const consoleOrigin = (() => {
    try {
      return new URL(consoleUrl).origin;
    } catch {
      return null;
    }
  })();

  /** Is this page ON the console origin? `about:blank` / `data:` are not, and `document.cookie` THROWS there. */
  function pageOnConsole(page) {
    try {
      const href = typeof page?.url === 'function' ? page.url() : '';
      return Boolean(consoleOrigin) && typeof href === 'string' && href.startsWith(consoleOrigin);
    } catch {
      return false;
    }
  }

  /** The console tab — an existing console page, else a new/first page. NEVER a blind `pages[0]`. */
  async function pickPage(context) {
    const pages = typeof context.pages === 'function' ? context.pages() : [];
    const onConsole = pages.find((page) => pageOnConsole(page));
    if (onConsole) return onConsole;
    return pages[0] ?? (await context.newPage());
  }

  /** Navigates the console tab and reads where it landed. The navigation IS the probe. */
  async function landAndProbe(context) {
    const page = await pickPage(context);
    await page.goto(consoleUrl, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs });
    const probe = await page.evaluate(consoleProbe);
    return { page, probe, landed: classify(probe) };
  }

  /**
   * Re-checks the session against the console. Records the three facts a surface may show — the state, the
   * account email (only when Google exposes it), and when it was checked — and NEVER a cookie or a token.
   */
  async function verify() {
    // Phase 1's window HOLDS THE PROFILE. Close it, so Playwright can open the SAME profile.
    await browser.closeSignIn?.();
    return browser.run(async (context) => {
      let landed;
      try {
        landed = await landAndProbe(context);
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 200);
        log.warn('console', { step: 'verify-failed', message });
        // A navigation that fails is NOT a sign-out: the last known state is kept, and the failure is said.
        return refusal(CONSOLE_BROWSER_ERRORS.launch_failed, `the console could not be reached: ${message}`, {
          state,
          at: iso()
        });
      }

      account = landed.probe?.email ?? null;
      at = iso();
      if (landed.landed === SESSION_STATES.authenticated) {
        everAuthenticated = true;
        state = SESSION_STATES.authenticated;
      } else {
        // A sign-in page AFTER a confirmed sign-in is an EXPIRY; before one, it is simply not signed in.
        state = everAuthenticated ? SESSION_STATES.expired : SESSION_STATES.none;
      }
      log.info('console', { step: 'verified', state });
      return { ok: true, state, account, at };
    });
  }

  /**
   * Opens the console so the operator can sign in — the ONE manual step. The window is left open; IFY does
   * not watch the page for a password, an MFA prompt or a CAPTCHA (there is none), and it never asks for a
   * Google password. A profile that is ALREADY signed in reports `authenticated` immediately.
   */
  async function connect() {
    // 1. MAYBE ALREADY SIGNED IN. The profile may still hold a session: probe it WITHOUT opening a window.
    const probe = await verify();
    if (probe.ok === true && probe.state === SESSION_STATES.authenticated) {
      return { ok: true, state, account, at, browser: browser.status() };
    }

    // 2. NOT SIGNED IN. Open the PLAIN, UNCONTROLLED window — Google's sign-in refuses a driven browser
    //    ("Couldn't sign you in. This browser or app may not be secure"), so Playwright must not be involved.
    state = SESSION_STATES.authenticating;
    account = null;
    at = iso();
    const launched = await browser.signIn({ url: consoleUrl });
    if (launched.ok !== true) {
      state = everAuthenticated ? SESSION_STATES.expired : SESSION_STATES.none;
      return launched;
    }
    log.info('console', { step: 'connect', state, signIn: true });
    return { ok: true, state, account, at, signIn: true, browser: browser.status() };
  }

  /**
   * Closes the browser. `clear` is the FULL sign-out: the operator asked to forget the sign-in, so the
   * profile directory is removed too (the next sign-in starts from an empty profile). Neither form touches
   * a stored OAuth credential or audience membership — those are not the browser's.
   */
  async function disconnect({ clear = false } = {}) {
    // BOTH phases are ended: the plain sign-in window, then the Playwright context.
    await browser.closeSignIn?.();
    const closed = clear ? await browser.reset({ reason: 'sign-out' }) : await browser.close({ reason: 'disconnect' });
    state = SESSION_STATES.none;
    account = null;
    at = iso();
    if (clear) everAuthenticated = false;
    log.info('console', { step: 'disconnect', clear: clear === true });
    return { ok: true, cleared: clear === true, ...closed, state };
  }

  /**
   * Runs ONE function inside the authenticated console origin, serialised with every other operation.
   *
   * This is the only door to the page, and it is shut unless the session is authenticated. The Google
   * request details (the URL, the body, the hash) belong to `./console.js`; this passes the function
   * through and returns its answer.
   */
  function evaluateInPage(fn, arg) {
    return browser.run(async (context) => {
      if (state !== SESSION_STATES.authenticated) {
        return refusal('console_not_authenticated', SESSION_MESSAGES[state] ?? SESSION_MESSAGES.none, { state });
      }

      // THE REQUEST RUNS ON THE CONSOLE ORIGIN, AND NOWHERE ELSE. A relaunched context's first page is
      // `about:blank` — an opaque origin, where `document.cookie` throws (the exact SecurityError this
      // used to fail with) — and a signed-out console redirects to the sign-in host. Both are unusable.
      const page = await pickPage(context);
      if (!pageOnConsole(page)) {
        try {
          await page.goto(consoleUrl, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs });
        } catch (error) {
          return refusal(
            'console_request_failed',
            `the console could not be opened: ${String(error?.message ?? error).slice(0, 200)}`,
            { state }
          );
        }
      }
      if (!pageOnConsole(page)) {
        // The console sent us to the sign-in host: the session expired.
        state = everAuthenticated ? SESSION_STATES.expired : SESSION_STATES.none;
        account = null;
        at = iso();
        return refusal('console_not_authenticated', SESSION_MESSAGES[state], { state });
      }

      try {
        return { ok: true, result: await page.evaluate(fn, arg) };
      } catch (error) {
        return refusal('console_request_failed', String(error?.message ?? error).slice(0, 200), { state });
      }
    });
  }

  /** The state a surface may show. Never a cookie, a token or a header. */
  function status() {
    return {
      state,
      authenticated: state === SESSION_STATES.authenticated,
      account,
      at,
      message: SESSION_MESSAGES[state] ?? SESSION_MESSAGES.none,
      browser: browser.status()
    };
  }

  /** Confirms (re-checking if needed) that the session is authenticated, or refuses with the state. */
  async function ensureAuthenticated() {
    if (state === SESSION_STATES.authenticated) return { ok: true, state, account };
    const checked = await verify();
    if (checked.ok !== true) return checked;
    if (checked.state === SESSION_STATES.authenticated) return { ok: true, ...checked };
    return refusal('console_not_authenticated', SESSION_MESSAGES[checked.state] ?? SESSION_MESSAGES.none, {
      state: checked.state
    });
  }

  return {
    status,
    connect,
    verify,
    disconnect,
    ensureAuthenticated,
    evaluateInPage,
    isAuthenticated: () => state === SESSION_STATES.authenticated
  };
}
