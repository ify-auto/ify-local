/**
 * Payload page routing — the `pages` contract, implemented exactly once.
 *
 * PURE: no storage, no network, no browser. It takes the delivered manifest's `pages` array, a
 * url and the delivered scripts and returns the page that applies plus the sources that page may
 * run. The browser runtime is its only caller, so the local client has ONE implementation of the
 * matching rule and no second, competing one can drift away from it.
 *
 * THE CONTRACT (the retired `client/payload/pages.js`, enforced by `validateDeliveredManifest`):
 *
 *   pages: [{ id, target, match: [substring, ...], script: [logicalName, ...] }]
 *
 * MATCHING is the documented rule and nothing more: a page applies when ANY of its `match`
 * entries is a NON-EMPTY SUBSTRING of the url. There is no wildcard, no regular expression, no
 * host parsing, no "longest match wins", and no fallback entry: a url that matches no page has NO
 * page, and nothing executes.
 *
 * TWO DIFFERENT QUESTIONS, two different fields, and the manifest answers both:
 *
 *   `target`  the url a run OPENS first (initial navigation). Optional: a page reached only by
 *             navigating inside the site declares `match` and no `target`.
 *   `match`   what makes a url ELIGIBLE for that page's scripts, however it was reached.
 *
 * When several pages match (a url may satisfy more than one), `matchPage` returns the first in
 * manifest order, and `matchingPages` returns them all — so an operator who declares overlapping
 * pages gets a defined answer instead of an accident.
 */

/** Why a url could not be routed to a page. */
export const ROUTE_ERRORS = Object.freeze({
  invalid_pages: 'invalid_pages', // the manifest's pages are not the declared shape
  invalid_url: 'invalid_url', // no usable url was supplied
  page_not_found: 'page_not_found', // the url matches no declared page
  script_missing: 'script_missing' // the page names a script the payload does not carry
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const refuse = (error, message) => ({ ok: false, error, message });


/**
 * The page that applies to `url`, or null.
 *
 * The FIRST page whose ANY `match` entry is a non-empty substring of the url. A malformed entry
 * is skipped, never repaired: a manifest whose `match` is not an array of non-empty strings is
 * already refused by `validateDeliveredManifest`.
 */
export function matchPage(url, pages) {
  if (!isNonEmptyString(url) || !Array.isArray(pages)) return null;

  for (const page of pages) {
    if (!isPlainObject(page)) continue;
    const patterns = Array.isArray(page.match) ? page.match : [];
    for (const pattern of patterns) {
      if (isNonEmptyString(pattern) && url.includes(pattern)) return page;
    }
  }
  return null;
}

/**
 * The non-secret description of the declared pages — ids, match substrings and logical script
 * NAMES only, never a source, a hash or a signature. This is what a status surface may show.
 */
export function describePages(pages) {
  if (!Array.isArray(pages)) return [];
  return pages
    .filter((page) => isPlainObject(page))
    .map((page) => ({
      id: isNonEmptyString(page.id) ? page.id : null,
      match: (Array.isArray(page.match) ? page.match : []).filter(isNonEmptyString),
      script: (Array.isArray(page.script) ? page.script : []).filter(isNonEmptyString)
    }));
}

/**
 * Resolves a url to the page that applies and to the SOURCES that page may run.
 *
 * @param {string} url the document's own url (never a caller-supplied claim).
 * @param {object[]} pages the delivered manifest's `pages`.
 * @param {object} scripts the delivered payload's `scripts` (logical name -> source).
 */
export function resolvePage(url, pages, scripts) {
  if (!Array.isArray(pages)) {
    return refuse(ROUTE_ERRORS.invalid_pages, 'the payload manifest declares no pages array');
  }
  if (!isNonEmptyString(url)) return refuse(ROUTE_ERRORS.invalid_url, 'the document url is not usable');

  const page = matchPage(url, pages);
  if (!page) return refuse(ROUTE_ERRORS.page_not_found, 'no page in the payload manifest matches this url');

  if (!isNonEmptyString(page.id)) return refuse(ROUTE_ERRORS.invalid_pages, 'the matched page has no id');
  const names = Array.isArray(page.script) ? page.script : null;
  if (!names || names.length === 0) {
    return refuse(ROUTE_ERRORS.invalid_pages, `page ${page.id} declares no script`);
  }

  const delivered = isPlainObject(scripts) ? scripts : {};
  const sources = {};
  for (const name of names) {
    if (!isNonEmptyString(name)) {
      return refuse(ROUTE_ERRORS.invalid_pages, `page ${page.id} names an empty script reference`);
    }
    if (typeof delivered[name] !== 'string') {
      return refuse(ROUTE_ERRORS.script_missing, `the payload does not supply the script "${name}"`);
    }
    sources[name] = delivered[name];
  }

  return { ok: true, page, names: [...names], sources };
}

/**
 * EVERY declared page a url is eligible for, in manifest order.
 *
 * The single-page `matchPage` is what a run uses (one document, one page id). This is what a surface, or a
 * manifest with overlapping declarations, needs: the same substring rule, all the answers, no new semantics.
 */
export function matchingPages(url, pages) {
  if (!isNonEmptyString(url) || !Array.isArray(pages)) return [];
  return pages.filter(
    (page) =>
      isPlainObject(page) &&
      Array.isArray(page.match) &&
      page.match.some((pattern) => isNonEmptyString(pattern) && url.includes(pattern))
  );
}

/** Whether a url may be opened as a `target`: http(s), nothing else. */
const isUsableTarget = (value) => {
  if (!isNonEmptyString(value)) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * The pages that declare an INITIAL NAVIGATION, in manifest order.
 *
 * A page without a `target` is deliberately absent: `target` controls what a run OPENS, `match` controls
 * what a navigation INJECTS into, and a page that declares only `match` is reached by navigating.
 */
export function pagesWithTargets(pages) {
  if (!Array.isArray(pages)) return [];
  return pages
    .filter((page) => isPlainObject(page) && isNonEmptyString(page.id) && isUsableTarget(page.target))
    .map((page) => ({
      pageId: page.id.trim(),
      target: page.target.trim(),
      match: (Array.isArray(page.match) ? page.match : []).filter(isNonEmptyString).map((entry) => entry.trim())
    }));
}

/**
 * Every match entry the manifest declares, de-duplicated, in manifest order.
 *
 * This is what the EXTENSION is given so it can tell an interesting navigation from an idle one. It is
 * derived from the manifest — never a second list — and it is only a PREFILTER: whether a url is actually
 * injected is decided by this server, against the same manifest.
 */
export function matchStrings(pages) {
  if (!Array.isArray(pages)) return [];
  const seen = new Set();
  const out = [];
  for (const page of pages) {
    if (!isPlainObject(page) || !Array.isArray(page.match)) continue;
    for (const entry of page.match) {
      if (!isNonEmptyString(entry)) continue;
      const value = entry.trim();
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

