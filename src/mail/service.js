/**
 * THE MAILBOX SERVICE — one mailbox, one profile, read-only, shared by the panel and by payloads.
 *
 * THE PANEL AND `IFY.mail.get()` CALL THIS SAME MODULE. The Auth tab reaches it through
 * `GET /api/profiles/:id/gmail/messages` (the profile is in the URL, chosen by the operator); a payload
 * reaches it through the CONTENT bridge (the profile is resolved from the session that owns the frame,
 * never from anything the page sends). Neither path has its own search logic, its own MIME parser or its
 * own idea of what an email is: the query policy and the normalization live here.
 *
 * THE FILTER IS A GMAIL QUERY, NOT A LANGUAGE OF OURS.
 *   - it is passed verbatim to Gmail's `q` parameter, which is what makes `from:` / `subject:` / `has:`
 *     / `OR` / quotes behave exactly as the operator's Gmail does;
 *   - it is NEVER split on spaces: `subject:"annual review"` is one term with a space inside it, and a
 *     naive split would turn it into two filters that mean something else;
 *   - the ONE exception is a numeric `after:<unix seconds>`, which is not Gmail syntax at all: the policy
 *     (`./filter.js`) lifts it out and hands over the instant, and THIS read enforces it against each
 *     message's own `date`. Gmail is still asked a coarse, valid narrowing (`newer_than:<n>d`), so a
 *     caller that names an instant gets the exact window it asked for instead of an empty answer;
 *   - an EMPTY filter is REFUSED. Gmail reads an empty `q` as "everything in the mailbox", and a payload
 *     that meant to search one sender must not quietly read the whole account by accident. A caller who
 *     really wants everything names it in Gmail's own words (`in:anywhere`, `newer_than:7d`, ...).
 *
 * COMPLETENESS. Every returned message is a FULL read (`format=full`) normalized by `./mime.js`: complete
 * `body.text` and `body.html` (either may be `null`, neither is truncated), the decoded subject, parsed
 * addresses, an ISO date, Gmail's snippet and attachment metadata. There is no "metadata only" mode here
 * — that is what the legacy `IFY.gmail.list` remains for.
 *
 * READ-ONLY, STRUCTURALLY. Only `messages.list` and `messages.get` are called (the API client cannot call
 * anything else), no label is added, no message is marked read, nothing is moved or deleted. Gmail does
 * not change message state on a GET, so reading through this service is invisible to the mailbox.
 */

import { MAIL_LIMITS, normalizeFilter } from './filter.js';
import { normalizeMessage } from './mime.js';

/** A refusal in the shape the rest of the backend uses. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * HOW LONG ONE MAILBOX READ MAY TAKE, from the first Gmail call to the last.
 *
 * A read is ONE list call plus ONE `format=full` call PER MESSAGE, in order. Each call is bounded by the
 * API client's own 15 s budget, but their SUM was not: a slow mailbox with a large page made the total
 * longer than the budget a payload waits for, so the request looked like a dead operation. The deadline is
 * checked before every Gmail call, and a read that cannot finish answers `mailbox_timeout` — never a
 * partial list dressed up as success.
 */
export const MAILBOX_BUDGET_MS = 25000;

/**
 * Builds the mailbox service.
 *
 * @param {object} options
 * @param {(profileId: string) => (object|null)} options.gmailFor - that profile's Gmail controller.
 * @param {() => number} [options.limitFor] - the configured default page size.
 * @param {(profileId: string) => boolean} [options.profileExists]
 */
export function createMailService({
  gmailFor,
  limitFor = () => MAIL_LIMITS.defaultLimit,
  profileExists = () => true,
  /** The whole-read deadline. A test passes a short one; production never does. */
  budgetMs = MAILBOX_BUDGET_MS
} = {}) {
  if (typeof gmailFor !== 'function') throw new Error('the mailbox service needs the per-profile Gmail controllers');

  /** The bounded page size for one call: the caller's wish, clamped, defaulted from the settings. */
  function pageSize(limit) {
    const configured = Number(limitFor());
    const fallback = Number.isFinite(configured) && configured > 0 ? configured : MAIL_LIMITS.defaultLimit;
    const wanted = Number(limit);
    if (!Number.isFinite(wanted) || wanted <= 0) {
      return Math.min(Math.max(1, Math.round(fallback)), MAIL_LIMITS.maxLimit);
    }
    return Math.min(Math.max(1, Math.round(wanted)), MAIL_LIMITS.maxLimit);
  }

  /** The controller for one profile, or a structured refusal. Never another profile's. */
  function controllerFor(profileId) {
    const id = typeof profileId === 'string' ? profileId.trim() : '';
    if (!id) return refusal('profile_required', 'A mailbox read needs a profile.');
    if (profileExists(id) !== true) return refusal('profile_not_found', 'That profile does not exist.');
    const controller = gmailFor(id);
    if (!controller) return refusal('profile_not_found', 'That profile does not exist.');
    return { ok: true, controller, profileId: id };
  }

  /**
   * Searches ONE profile's mailbox and returns COMPLETE messages.
   *
   * The ids come from one `messages.list` call (bounded by `limit`); each id is then read once with
   * `format=full`, in order. A message that cannot be read is REPORTED (`unreadable`) rather than silently
   * dropped, because a shorter list than Gmail promised is a fact the caller must know.
   */
  async function search({ profileId, filter, limit = null, pageToken = null } = {}) {
    const found = controllerFor(profileId);
    if (found.ok !== true) return found;

    const query = normalizeFilter(filter);
    if (query.ok !== true) return query;

    /** The whole read shares ONE deadline: no Gmail call is started after it has passed. */
    const deadline = Date.now() + Math.max(1, Number(budgetMs) || MAILBOX_BUDGET_MS);

    const bounded = pageSize(limit);
    const listed = await found.controller.searchIds({ query: query.filter, maxResults: bounded, pageToken });
    if (listed.ok !== true) return listed;

    const ids = Array.isArray(listed.ids) ? listed.ids.slice(0, bounded) : [];
    const messages = [];
    const unreadable = [];
    let skipped = 0;

    for (const id of ids) {
      if (Date.now() >= deadline) {
        return refusal(
          'mailbox_timeout',
          'the mailbox did not answer in time; run the read again',
          { profileId: found.profileId, requested: ids.length, read: messages.length }
        );
      }
      const raw = await found.controller.rawMessage({ id });
      if (raw.ok !== true) {
        unreadable.push({ id, error: raw.error ?? 'gmail_unreadable' });
        continue;
      }
      const message = normalizeMessage(raw.raw);
      if (!message) {
        unreadable.push({ id, error: 'gmail_malformed' });
        continue;
      }
      // THE EXACT CUT. Gmail's `after:` is date-only, so a caller that named an INSTANT has its bound
      // enforced here, against the message's own date — the moment, not the day. A message whose date
      // cannot be read is KEPT: it cannot be proven older, and the caller's own filter still decides.
      if (query.after !== null) {
        const at = Date.parse(message.date ?? '');
        if (Number.isFinite(at) && at < query.after) {
          skipped += 1;
          continue;
        }
      }
      messages.push(message);
    }

    return {
      ok: true,
      profileId: found.profileId,
      email: listed.email ?? null,
      filter: query.stated,
      query: query.filter,
      after: query.after ?? null,
      messages,
      ids,
      unreadable,
      skipped,
      limit: bounded,
      nextPageToken: typeof listed.nextPageToken === 'string' ? listed.nextPageToken : null,
      resultSizeEstimate: Number.isFinite(listed.resultSizeEstimate) ? listed.resultSizeEstimate : ids.length
    };
  }

  /** ONE message of one profile, complete and normalized. */
  async function message({ profileId, id } = {}) {
    const found = controllerFor(profileId);
    if (found.ok !== true) return found;
    if (typeof id !== 'string' || !id.trim()) {
      return refusal('invalid_message_id', 'A message id is required.');
    }

    const raw = await found.controller.rawMessage({ id: id.trim() });
    if (raw.ok !== true) return raw;

    const normalized = normalizeMessage(raw.raw);
    if (!normalized) return refusal('gmail_malformed', 'The message could not be read.');

    return { ok: true, profileId: found.profileId, email: raw.email ?? null, message: normalized };
  }

  /** The non-secret connection snapshot for one profile (what a surface shows). */
  function status(profileId) {
    const found = controllerFor(profileId);
    if (found.ok !== true) return found;
    return { ok: true, status: found.controller.status() };
  }

  return { search, message, status, pageSize };
}
