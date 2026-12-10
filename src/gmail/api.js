/**
 * The Gmail API, read-only.
 *
 * WHAT IT DOES: `users.me.profile`, `users.me.messages.list` and `users.me.messages.get`. Nothing else
 * — no send, no modify, no delete, no labels, no drafts. The scope this client asks for cannot do
 * those things, and this module would not call them if it could.
 *
 * WHY THE REST API AND NOT A BROWSER: the requirement is reading a mailbox the user authorized, so the
 * OAuth token is used against Google's documented endpoint. Nothing here scrapes a Gmail page, reuses
 * a logged-in browser profile, or touches the mailbox through the automation sessions.
 *
 * THE TOKEN NEVER APPEARS IN AN ERROR. A refusal carries a code and Google's numeric status; the
 * `Authorization` header is never echoed, and a message body is never quoted in a refusal.
 */

/** Where the Gmail API lives. Overridable only so a test can stand a stub in its place. */
export const GMAIL_API_BASE = 'https://gmail.googleapis.com';

/**
 * How many messages one list call may return, and how much of a legacy metadata body is kept.
 *
 * `maxResults` matches `MAIL_LIMITS.maxLimit` (the mailbox service's own ceiling), so a caller that asks
 * for the maximum is not silently given less by the HTTP layer. Gmail's own hard cap is 500; this client
 * asks for far less, because a mailbox read here fetches FULL messages and each one is a round trip.
 */
export const GMAIL_LIMITS = Object.freeze({ maxResults: 100, defaultMaxResults: 20, bodyChars: 65536 });

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** One header from a message's header list, or null. Header names are case-insensitive. */
export function headerOf(headers, name) {
  if (!Array.isArray(headers)) return null;
  const wanted = String(name ?? '').toLowerCase();
  const found = headers.find((header) => String(header?.name ?? '').toLowerCase() === wanted);
  return found && typeof found.value === 'string' ? found.value : null;
}

/** base64url → utf8, bounded. Returns '' rather than throwing on a malformed part. */
export function decodeBody(data, limit = GMAIL_LIMITS.bodyChars) {
  if (typeof data !== 'string' || data.length === 0) return '';
  try {
    const text = Buffer.from(data, 'base64url').toString('utf8');
    return text.length > limit ? text.slice(0, limit) : text;
  } catch {
    return '';
  }
}

/** Every part of a message, walked depth-first. Bounded, so a hostile message cannot run forever. */
function walkParts(part, found = [], depth = 0) {
  if (!part || typeof part !== 'object' || depth > 12) return found;
  if (typeof part.mimeType === 'string' && part.mimeType && part.body) found.push(part);
  if (Array.isArray(part.parts)) for (const child of part.parts) walkParts(child, found, depth + 1);
  return found;
}

/**
 * One message, in the shape this client uses.
 *
 * `format` decides how much is read: `metadata` carries the headers and the snippet, `full` also
 * carries the text and HTML bodies. Nothing is invented: an absent body is `null`, not ''.
 */
export function parseMessage(raw, { format = 'metadata' } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw.payload ?? {};
  const headers = Array.isArray(payload.headers) ? payload.headers : [];

  const message = {
    id: typeof raw.id === 'string' ? raw.id : null,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
    labelIds: Array.isArray(raw.labelIds) ? raw.labelIds.filter((id) => typeof id === 'string') : [],
    snippet: typeof raw.snippet === 'string' ? raw.snippet : null,
    subject: headerOf(headers, 'subject'),
    from: headerOf(headers, 'from'),
    to: headerOf(headers, 'to'),
    cc: headerOf(headers, 'cc'),
    date: headerOf(headers, 'date'),
    messageId: headerOf(headers, 'message-id'),
    internalDate:
      typeof raw.internalDate === 'string' && /^[0-9]+$/.test(raw.internalDate)
        ? new Date(Number(raw.internalDate)).toISOString()
        : null,
    format
  };

  if (format !== 'full') return message;

  const parts = walkParts(payload);
  const textPart = parts.find((part) => part.mimeType === 'text/plain');
  const htmlPart = parts.find((part) => part.mimeType === 'text/html');
  const plainBody = textPart ? decodeBody(textPart.body?.data) : payload.mimeType === 'text/plain' ? decodeBody(payload.body?.data) : '';
  const htmlBody = htmlPart ? decodeBody(htmlPart.body?.data) : payload.mimeType === 'text/html' ? decodeBody(payload.body?.data) : '';

  message.text = plainBody.length > 0 ? plainBody : null;
  message.html = htmlBody.length > 0 ? htmlBody : null;
  message.truncated =
    (plainBody.length >= GMAIL_LIMITS.bodyChars) || (htmlBody.length >= GMAIL_LIMITS.bodyChars);

  return message;
}

/**
 * Builds the API client for ONE access token.
 *
 * The token is passed in per call sequence and never stored here: the controller owns the token
 * lifecycle (and its refresh), and a client built for a request cannot outlive it.
 */
export function createGmailApi({
  accessToken,
  base = GMAIL_API_BASE,
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = 15000
} = {}) {
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new Error('the Gmail API client needs an access token');
  }

  /** One authenticated GET. Never throws; a refusal is structured and token-free. */
  async function getJson(path, searchParams = null) {
    const url = new URL(path, base);
    if (searchParams) {
      for (const [key, value] of Object.entries(searchParams)) {
        if (value === null || value === undefined || value === '') continue;
        url.searchParams.set(key, String(value));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response = null;
    try {
      response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: controller.signal
      });
    } catch (error) {
      return refusal('gmail_unreachable', error?.name === 'AbortError' ? 'the Gmail API did not answer in time' : 'the Gmail API could not be reached');
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (response.status === 401) {
      return refusal('gmail_unauthorized', 'the access token was refused', { status: 401 });
    }
    if (!response.ok) {
      // SURFACE GOOGLE'S OWN REASON. `status`+`code` alone hide the one sentence that says what to fix
      // ("Gmail API has not been used in project … before or it is disabled", "insufficient authentication
      // scopes", …). Google's message describes the REQUEST (a parameter or a project), never the token, so
      // it is safe to attach — and it is what an operator (and the payload's log) can act on.
      const detail = body && typeof body.error === 'object' && body.error ? body.error : null;
      const reason =
        (detail && Array.isArray(detail.errors) && detail.errors[0] && detail.errors[0].reason) ||
        (detail && Array.isArray(detail.details) && detail.details[0] && detail.details[0].reason) ||
        null;
      const said = detail && typeof detail.message === 'string' ? detail.message.slice(0, 300) : null;
      return refusal('gmail_api_failed', said || `the Gmail API refused the request (${response.status})`, {
        status: response.status,
        code: typeof detail?.status === 'string' ? detail.status : null,
        reason
      });
    }
    if (!body || typeof body !== 'object') {
      return refusal('gmail_malformed', 'the Gmail API answered with something that is not JSON', {
        status: response.status
      });
    }
    return { ok: true, body };
  }

  /** One message's RAW Gmail JSON (no parsing): what `../mail/mime.js` normalizes. */
  async function fetchMessage({ id, format = 'full' } = {}) {
    if (typeof id !== 'string' || !id.trim()) {
      return refusal('invalid_message_id', 'a message id is required');
    }
    const wanted = format === 'metadata' ? 'metadata' : 'full';
    const answer = await getJson(`/gmail/v1/users/me/messages/${encodeURIComponent(id.trim())}`, {
      format: wanted,
      ...(wanted === 'metadata' ? { metadataHeaders: 'Subject' } : {})
    });
    if (answer.ok !== true) return answer;
    return { ok: true, raw: answer.body };
  }

  return {
    /** The mailbox's own address. It is what the UI shows, and it is not a credential. */
    async profile() {
      const answer = await getJson('/gmail/v1/users/me/profile');
      if (answer.ok !== true) return answer;
      return {
        ok: true,
        profile: {
          emailAddress: typeof answer.body.emailAddress === 'string' ? answer.body.emailAddress : null,
          messagesTotal: Number.isFinite(answer.body.messagesTotal) ? answer.body.messagesTotal : null,
          threadsTotal: Number.isFinite(answer.body.threadsTotal) ? answer.body.threadsTotal : null,
          historyId: typeof answer.body.historyId === 'string' ? answer.body.historyId : null
        }
      };
    },

    /**
     * Lists messages matching a Gmail search query (`q`), newest first, with pagination.
     *
     * A page of ids is followed by ONE metadata read per id so the caller gets something usable
     * without a second round trip for each row — bounded to what the page asked for.
     */
    async list({ query = null, maxResults = GMAIL_LIMITS.defaultMaxResults, pageToken = null, withMetadata = true } = {}) {
      const bounded = Math.min(Math.max(1, Number(maxResults) || GMAIL_LIMITS.defaultMaxResults), GMAIL_LIMITS.maxResults);
      const answer = await getJson('/gmail/v1/users/me/messages', {
        q: typeof query === 'string' && query.trim() ? query.trim() : null,
        maxResults: bounded,
        pageToken
      });
      if (answer.ok !== true) return answer;

      const ids = Array.isArray(answer.body.messages)
        ? answer.body.messages.map((entry) => (typeof entry?.id === 'string' ? entry.id : null)).filter(Boolean)
        : [];

      const messages = [];
      if (withMetadata === true) {
        for (const id of ids) {
          const single = await getJson(`/gmail/v1/users/me/messages/${encodeURIComponent(id)}`, {
            format: 'metadata',
            metadataHeaders: 'Subject'
          });
          if (single.ok === true) {
            const parsed = parseMessage(single.body, { format: 'metadata' });
            if (parsed) messages.push(parsed);
          }
        }
      }

      return {
        ok: true,
        messages,
        ids,
        resultSizeEstimate: Number.isFinite(answer.body.resultSizeEstimate) ? answer.body.resultSizeEstimate : ids.length,
        nextPageToken: typeof answer.body.nextPageToken === 'string' ? answer.body.nextPageToken : null
      };
    },

    /**
     * ONE message, exactly as Gmail returns it.
     *
     * This is the seam the shared MIME parser reads through: `get()` below answers the legacy
     * metadata/full shape, while a reader that needs COMPLETE bodies, decoded headers and attachments
     * takes the untouched JSON and normalizes it once (`../mail/mime.js`), so the panel and a payload can
     * never disagree about a message.
     */
    message: fetchMessage,

    /** One message: `metadata` (headers + snippet) or `full` (also the bodies). Legacy shape. */
    async get({ id, format = 'metadata' } = {}) {
      const wanted = format === 'full' ? 'full' : 'metadata';
      const answer = await fetchMessage({ id, format: wanted });
      if (answer.ok !== true) return answer;

      const parsed = parseMessage(answer.raw, { format: wanted });
      if (!parsed) return refusal('gmail_malformed', 'the message could not be read');
      return { ok: true, message: parsed };
    }
  };
}

