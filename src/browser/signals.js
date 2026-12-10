/**
 * WHAT THE SITE ACTUALLY ANSWERED.
 *
 * A navigation that returns 200 is not a success, and a navigation that returns 403 is not a navigation
 * failure: the portal this client drives refuses browsers in its own words, and every one of those
 * refusals used to look identical to a page that loaded (`goto` resolves for a 403 as well as for a 200).
 * The result was the worst possible report — a session that says `completed` while the site is serving a
 * block page — and an operator who pressed start again, which is exactly what such a site punishes.
 *
 * This module is the ONE place that reads a document and decides whether the site refused it. It only
 * classifies: no retrying, no cooldowns, no state. `runtime.js` acts on the verdict and
 * `session/session.js` decides how long a refusal keeps a session from trying again.
 *
 * THE FOUR THINGS THE PORTAL SAYS, and they are different problems:
 *
 *   site_region_refused   "We're unable to initialize the application for your region" — the browser
 *                         presents the wrong region (clock, language, position). Retrying immediately
 *                         cannot help; the launch options have to change.
 *   site_blocked          "Unusual activity detected — we noticed something unusual on your account"
 *                         (the site's own fraud check, which redirects to `*fraudcheck*`), or the CDN's
 *                         "Request blocked" / Cloudflare challenge. Often recoverable ONCE by dropping the
 *                         clearance cookie the CDN bound to an older fingerprint.
 *   site_rate_limited     HTTP 429, or the same wording as above on a burst of requests: the answer is to
 *                         stop asking, which is what the cooldown enforces.
 *   site_unavailable      5xx: the site is down. Not a refusal, and not the session's fault.
 */

/** The codes a navigation may be refused with. These are contract values: surfaces show them verbatim. */
export const SITE_CODES = Object.freeze({
  region: 'site_region_refused',
  blocked: 'site_blocked',
  rate: 'site_rate_limited',
  unavailable: 'site_unavailable'
});

/**
 * HOW LONG a refusal keeps a session from navigating again.
 *
 * These are not retry intervals — they are the opposite: after a refusal the client must NOT try again
 * soon, because the site's own fraud system is counting requests. `null` means "no cooldown", used for a
 * plain outage where trying again later is exactly right and costs the site nothing.
 */
export const SITE_COOLDOWN_MS = Object.freeze({
  [SITE_CODES.blocked]: 15 * 60 * 1000,
  [SITE_CODES.rate]: 5 * 60 * 1000,
  [SITE_CODES.region]: 10 * 60 * 1000,
  [SITE_CODES.unavailable]: null
});

/**
 * THE COOKIES A BLOCK MAY BE CLEARED OF — and the one that must NEVER be cleared.
 *
 * The distinction is the whole point, and getting it wrong is what turned a short rate-limit into a block
 * that came back every time the operator returned:
 *
 *   `cf_clearance`  the artifact of a SOLVED CHALLENGE. It is bound to the address and browser fingerprint
 *                   that earned it, so when the browser changes shape it is stale, and dropping it lets the
 *                   CDN ask again. Dropping it once on a block is right.
 *
 *   `__cf_bm`       the CDN's BOT-MANAGEMENT cookie: the record that says "this client already behaved".
 *                   Deleting it makes the very next request arrive as an UNKNOWN client — the one thing a
 *                   bot check is looking for — so a soft block becomes a hard one, and stays one.
 *
 * Dropping `__cf_bm` was the defect: the client cleared it on the first 403 and then retried immediately,
 * which is precisely the pattern a WAF scores worst.
 */
export const CLEARANCE_COOKIES = Object.freeze(['cf_clearance']);

/** The cookies a block must NEVER clear: the CDN's record that this client already behaved. */
export const NEVER_CLEARED_COOKIES = Object.freeze(['__cf_bm']);

/**
 * THE MARKERS, in the order they are checked: the more specific reading first, so a CDN challenge page
 * that also contains the word "blocked" is still reported as a challenge.
 *
 * A marker is matched case-insensitively against the page's own visible text. Nothing is matched against a
 * stylesheet, a script or a header alone, because a page that merely mentions these words is not a block
 * page — the portal's real pages are full of English text.
 */
const MARKERS = Object.freeze([
  {
    code: SITE_CODES.region,
    // The portal's own refusal, seen live: "We're unable to initialize the application for your region".
    test: /unable to initialize the application for your region/i,
    quote: 'the portal says it cannot initialise the application for your region'
  },
  {
    code: SITE_CODES.blocked,
    test: /unusual activity detected|we noticed something unusual on your account/i,
    quote: 'the portal says it detected unusual activity',
    fraud: true
  },
  {
    code: SITE_CODES.blocked,
    test: /BLS-SEC-\d+/,
    quote: 'the portal served its security alert page',
    fraud: true
  },
  {
    code: SITE_CODES.blocked,
    test: /checking your browser before accessing|enable javascript and cookies to continue|just a moment/i,
    quote: 'the CDN served a browser challenge'
  },
  {
    code: SITE_CODES.blocked,
    test: /attention required|you have been blocked|request blocked|cf-error-details|error 1020/i,
    quote: 'the CDN blocked the request'
  },
  {
    code: SITE_CODES.rate,
    test: /too many requests|rate limit exceeded/i,
    quote: 'the site says too many requests were made'
  }
]);

/** The url's origin, or null. */
export function originOf(value) {
  try {
    return new URL(String(value ?? '')).origin;
  } catch {
    return null;
  }
}

/** Whether `code` names a site REFUSAL (as opposed to an outage), i.e. one that carries a cooldown. */
export function isSiteRefusal(code) {
  return code === SITE_CODES.region || code === SITE_CODES.blocked || code === SITE_CODES.rate;
}

/** The cooldown a refusal code carries, in milliseconds, or null when it carries none. */
export function cooldownFor(code) {
  const value = SITE_COOLDOWN_MS[code];
  return Number.isFinite(value) ? value : null;
}

/** Whether a cookie is one a CDN binds its clearance to. */
export function isClearanceCookie(name) {
  const lowered = String(name ?? '').toLowerCase();
  return CLEARANCE_COOKIES.some((cookie) => cookie === lowered);
}

/**
 * Reads ONE document and answers whether the site refused it.
 *
 * @param {object} input
 * @param {number|null} [input.status] - the HTTP status, when a response object was available
 * @param {string} [input.text] - the document's own visible text (bounded by the caller)
 * @param {string|null} [input.url] - where the browser ended up
 * @returns {{ blocked: false } | { blocked: true, code: string, message: string, status: number|null,
 *   url: string|null, quote: string, recoverable: boolean }}
 *
 * `recoverable` is true only for a CDN block: there the clearance cookie may be bound to a fingerprint
 * that has since changed, and dropping it once is what a person would do in that situation.
 */
export function classifyDocument({ status = null, text = '', url = null } = {}) {
  const http = Number.isFinite(status) ? Number(status) : null;
  const body = typeof text === 'string' ? text : '';

  // 429 FIRST: it is a status the site chose, and it means "you are asking too often" whether or not the
  // page also happens to carry one of the wordings below.
  if (http === 429) {
    return blockedVerdict({
      code: SITE_CODES.rate,
      status: http,
      url,
      quote: 'the site answered HTTP 429 (too many requests)',
      recoverable: false
    });
  }

  const marker = MARKERS.find((entry) => entry.test.test(body));
  if (marker) {
    return blockedVerdict({
      code: marker.code,
      status: http,
      url,
      quote: marker.quote,
      // A CDN block is the one that may be cleared by dropping the clearance cookie. The portal's own
      // fraud and region pages are decisions about the account/browser, not about a stale cookie.
      recoverable: marker.code === SITE_CODES.blocked && marker.fraud !== true
    });
  }

  // A 5xx is an outage. A 403/406/451 with none of the wordings above is still a refusal: the site is not
  // answering with a document at all. A 404 and a 401 are NOT classified here — the payload's own page
  // rules decide what those mean, and a page that never loaded at all is reported by `goto` itself.
  if (http !== null && http >= 500) {
    return blockedVerdict({
      code: SITE_CODES.unavailable,
      status: http,
      url,
      quote: `the site answered HTTP ${http}`,
      recoverable: false
    });
  }
  if (http === 403 || http === 406 || http === 451) {
    return blockedVerdict({
      code: SITE_CODES.blocked,
      status: http,
      url,
      quote: `the site answered HTTP ${http} with no page of its own`,
      recoverable: true
    });
  }

  return { blocked: false };
}

/** One verdict, with the operator-facing sentence built once (never re-worded per surface). */
function blockedVerdict({ code, status, url, quote, recoverable }) {
  const where = originOf(url) ?? 'the site';
  const http = status === null ? '' : ` (HTTP ${status})`;
  const advice =
    code === SITE_CODES.region
      ? 'the browser must present the expected region: check the time zone, locale and geolocation settings'
      : code === SITE_CODES.blocked || code === SITE_CODES.rate
        ? 'this session will not be retried by the client until its cooldown has passed'
        : 'the site is not answering; try again later';
  return {
    blocked: true,
    code,
    status,
    url: url ?? null,
    quote,
    recoverable: recoverable === true,
    message: `${where} refused this browser${http}: ${quote} — ${advice}`
  };
}
