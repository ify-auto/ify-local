/**
 * WHAT A MAILBOX FILTER MAY BE — one policy, checked before Gmail is asked anything.
 *
 * The filter is a GMAIL QUERY: `from:`, `subject:`, `has:attachment`, `OR`, `-`, quotes, `{}` and the
 * rest of the syntax Google documents. This module therefore validates and TRANSPORTS it; it does not
 * parse or split it. Splitting on spaces would break `subject:"annual review"`, and rewriting the query
 * would break the promise that a payload author can use the same search they typed in Gmail.
 *
 * ONE TRANSLATION, and only one — `after:<unix seconds>`.
 *
 * Gmail's `after:` takes a DATE (`after:2004/04/16`), not a timestamp, and it has no time-of-day form.
 * A caller that says `after:1765357600` means "messages newer than this instant"; Gmail reads the digits
 * as a date it cannot resolve and answers the WHOLE query with nothing, so the read looks like an empty
 * mailbox. That token is therefore lifted OUT of the query and returned as `after` (milliseconds), for
 * the mailbox service to enforce against each message's own `date` — exact, to the second — while Gmail
 * is given a coarse but VALID narrowing (`newer_than:<n>d`) so it still does the searching. A filter that
 * already speaks Gmail's date form (`after:2004/04/16`) is left exactly as the operator typed it.
 *
 * Documented limitation, stated here because it matters: Gmail applies ITS OWN interpretation, so a
 * filter matches what Gmail says it matches. `subject:review` matches whole words as Gmail decides,
 * not arbitrary substrings, and this client never claims otherwise.
 */

/** The limits one call obeys. `defaultLimit` is overridable through the `mail` setting. */
export const MAIL_LIMITS = Object.freeze({
  /** How many messages one call returns unless the caller asks for fewer (or more, up to `maxLimit`). */
  defaultLimit: 50,
  /** The hard ceiling. Gmail's own maximum is 500 per page; this client asks for less on purpose. */
  maxLimit: 100,
  /** A filter longer than this is a mistake, not a query. */
  filterChars: 512
});

/** A day in milliseconds, for the coarse `newer_than:` narrowing. */
const DAY_MS = 86400000;

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * `after:<digits>` — a UNIX INSTANT, which Gmail cannot read. 9 digits (a date from 2001 on) to 13 (a
 * millisecond stamp); anything else is left alone, so `after:2024` and `after:2004/04/16` pass through.
 */
const EPOCH_AFTER_SOURCE = '(?:^|\\s)after:(\\d{9,13})(?=\\s|$)';

/** The bound a numeric `after:` states, in milliseconds. */
function epochOf(digits) {
  const value = Number(digits);
  if (!Number.isFinite(value) || value <= 0) return null;
  // Thirteen digits is already a millisecond stamp; ten is seconds. Either way the answer is ms.
  return digits.length >= 13 ? value : value * 1000;
}

/**
 * Lifts every numeric `after:` out of a query, and returns the query Gmail can read plus the exact cut.
 * Internal: `normalizeFilter` is the one door.
 */
function liftEpochAfter(filter) {
  const pattern = new RegExp(EPOCH_AFTER_SOURCE, 'gi');
  let after = null;

  for (const match of filter.matchAll(pattern)) {
    const bound = epochOf(match[1]);
    if (bound !== null && (after === null || bound > after)) after = bound;
  }

  if (after === null) return { filter, after: null };

  // Gmail gets a coarse, VALID narrowing so it still does the work; the exact bound is enforced locally.
  const days = Math.max(1, Math.ceil((Date.now() - after) / DAY_MS));
  const rest = filter.replace(pattern, ' ').replace(/\s+/g, ' ').trim();

  return { filter: rest ? `${rest} newer_than:${days}d` : `newer_than:${days}d`, after };
}

/**
 * Validates one filter and returns it UNCHANGED — apart from surrounding whitespace and the one
 * translation above.
 *
 * An empty filter is refused rather than defaulted: with no query Gmail lists the whole mailbox, and a
 * payload that meant `from:someone@example.com` must not read every message in the account because a
 * variable was blank. The code is distinct (`mail_filter_required`) so a caller can tell "you gave me
 * nothing" from "what you gave me is not a string".
 *
 * The answer is `{ ok, filter, after, stated }`: `filter` is what Gmail is asked, `after` is the exact
 * cut in milliseconds (or `null`), and `stated` is what the caller wrote — the only one of the three a
 * surface should show back to a person.
 */
export function normalizeFilter(value) {
  if (typeof value !== 'string') {
    return refusal('mail_filter_invalid', 'The mailbox filter must be a string, for example "from:someone@example.com".', {
      received: value === null ? 'null' : typeof value
    });
  }

  const stated = value.trim();
  if (!stated) {
    return refusal('mail_filter_required', 'The mailbox filter is empty. Give a Gmail search, for example "from:someone@example.com".');
  }
  if (stated.length > MAIL_LIMITS.filterChars) {
    return refusal('mail_filter_too_long', `The mailbox filter is longer than ${MAIL_LIMITS.filterChars} characters.`, {
      limit: MAIL_LIMITS.filterChars
    });
  }

  const { filter, after } = liftEpochAfter(stated);
  return { ok: true, filter, after, stated };
}
