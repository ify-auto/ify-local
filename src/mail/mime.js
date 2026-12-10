/**
 * MIME parsing and message normalization — ONE implementation for the panel and for payload scripts.
 *
 * The Gmail API hands back a message as base64url parts inside a tree of `payload`. Everything a reader
 * sees (a sender name, a decoded subject, the plain-text and HTML bodies, the attachment list) has to be
 * produced from that tree, and it must be produced the SAME way whether the reader is a page or
 * `IFY.mail.get()`. That is why this file exists: the panel renders what the mailbox service normalized,
 * and the payload facade returns the same objects — not a second, friendlier copy.
 *
 * WHAT IT HANDLES, deliberately
 *   - `text/plain` and `text/html` bodies, at the top level or nested;
 *   - `multipart/alternative` (the LAST part of a type wins: that is the richest representation),
 *     `multipart/mixed`, `multipart/related` and arbitrary nesting, bounded by depth;
 *   - base64url Gmail data, and the character sets that actually occur (utf-8, us-ascii, latin-1,
 *     windows-1252, utf-16le); an unknown charset is decoded as utf-8 rather than refused, because a
 *     message with an odd charset is still a message;
 *   - RFC 2047 encoded headers (`=?UTF-8?B?...?=`, `=?UTF-8?Q?...?=`), including several adjacent words
 *     and the folded whitespace between them, so a subject and a sender NAME arrive readable;
 *   - malformed or missing headers: every field has a defined empty value instead of throwing.
 *
 * WHAT IT NEVER DOES
 *   - truncate a body. The old reader cut at 64 KB and reported it; a normalized message carries the
 *     complete representation, because a payload that needs the end of a body cannot ask for it twice.
 *   - embed attachment BYTES. `attachments` is metadata plus the Gmail attachment id, which is the handle
 *     a future download operation would use.
 *   - invent a body. A message with only HTML gets `body.text === null` — never the HTML moved into
 *     `text`, and never the snippet presented as a body.
 */

/** A part is walked at most this deep; deeper trees are truncated by structure, not by content. */
const MAX_DEPTH = 24;

/** The character sets this decoder understands. Anything else is read as utf-8. */
const CHARSETS = Object.freeze({
  'utf-8': 'utf8',
  utf8: 'utf8',
  'us-ascii': 'latin1',
  ascii: 'latin1',
  'iso-8859-1': 'latin1',
  latin1: 'latin1',
  'iso-8859-15': 'latin1',
  'windows-1252': 'latin1',
  'utf-16le': 'utf16le',
  'utf-16': 'utf16le'
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** base64url (Gmail's encoding) → Buffer. `null` when the value is missing or unusable. */
export function decodeBase64Url(data) {
  if (typeof data !== 'string' || data.length === 0) return null;
  try {
    return Buffer.from(data, 'base64url');
  } catch {
    return null;
  }
}

/** Bytes → string, honouring the part's charset. Never throws: an unusable charset falls back to utf-8. */
export function decodeText(buffer, charset = null) {
  if (!buffer || buffer.length === 0) return '';
  const name = typeof charset === 'string' ? charset.trim().toLowerCase() : '';
  const encoding = CHARSETS[name] ?? 'utf8';
  return buffer.toString(encoding);
}

/** Quoted-printable, as used inside an encoded word (`=XX` and `_` for a space). */
function decodeQuotedPrintable(text) {
  return String(text ?? '')
    .replace(/_/g, ' ')
    .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const ENCODED_WORD = /=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g;

/**
 * Decodes RFC 2047 encoded words in a header value.
 *
 * Two details that make the difference between "readable" and "almost readable": adjacent encoded words
 * are joined WITHOUT the whitespace between them (the encoder inserted it only to fold the line), and a
 * word whose charset is unknown is decoded as utf-8 rather than left as `=?…?=`.
 */
export function decodeEncodedWords(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text.includes('=?')) return unfoldHeader(text).trim();

  // An encoded word followed by another one loses the separator the encoder folded in — in the SOURCE,
  // before anything is decoded, because after decoding the `?=` markers are gone.
  const source = text.replace(/(\?=)[ \t\r\n]+(?==\?)/g, '$1');

  const decoded = source.replace(ENCODED_WORD, (match, charset, encoding, body) => {
    try {
      if (String(encoding).toUpperCase() === 'B') {
        const buffer = Buffer.from(String(body), 'base64');
        return decodeText(buffer, charset);
      }
      // `Q` is quoted-printable over BYTES, so decode to bytes first and then to text.
      const bytes = Buffer.from(decodeQuotedPrintable(body), 'latin1');
      return decodeText(bytes, charset);
    } catch {
      return match;
    }
  });

  return unfoldHeader(decoded).trim();
}

/** A header value with its folded line breaks collapsed to single spaces. */
export function unfoldHeader(value) {
  return String(value ?? '').replace(/\r?\n[ \t]+/g, ' ').replace(/[\r\n]+/g, ' ');
}

/** One header from a message's header list, or null. Header names are case-insensitive. */
export function headerOf(headers, name) {
  if (!Array.isArray(headers)) return null;
  const wanted = String(name ?? '').toLowerCase();
  const found = headers.find((header) => String(header?.name ?? '').toLowerCase() === wanted);
  return found && typeof found.value === 'string' ? found.value : null;
}


/** One header value, decoded and unfolded — the form a reader expects. */
export function textHeader(headers, name) {
  const raw = headerOf(headers, name);
  return raw === null ? null : decodeEncodedWords(raw) || null;
}

/**
 * One address list (`From`, `To`, `Cc`, `Bcc`) as `[{ name, address }]`.
 *
 * A parser, not a split on commas: `"Doe, Jane" <jane@example.test>` is one address, and a display name
 * may be quoted, encoded, or absent. Anything that cannot be parsed keeps its raw text as `name` with a
 * `null` address rather than vanishing, so a caller never silently loses a recipient.
 */
export function parseAddresses(raw) {
  const text = typeof raw === 'string' ? unfoldHeader(raw).trim() : '';
  if (!text) return [];

  const out = [];
  let buffer = '';
  let quoted = false;
  let angle = 0;

  const flush = () => {
    const piece = buffer.trim();
    buffer = '';
    if (!piece) return;
    out.push(parseOneAddress(piece));
  };

  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (!quoted && char === '<') angle += 1;
    if (!quoted && char === '>') angle = Math.max(0, angle - 1);
    if (char === ',' && !quoted && angle === 0) {
      flush();
      continue;
    }
    buffer += char;
  }
  flush();

  return out.filter(Boolean);
}

/** One address: `Name <a@b>`, `<a@b>`, `a@b`, or an unparseable piece. */
function parseOneAddress(piece) {
  const text = String(piece ?? '').trim();
  if (!text) return null;

  const bracketed = text.match(/^(.*)<([^<>]+)>\s*$/s);
  if (bracketed) {
    const name = decodeEncodedWords(bracketed[1]).replace(/^"|"$/g, '').trim();
    const address = bracketed[2].trim().toLowerCase();
    return { name: name || null, address: address || null };
  }

  const bare = text.match(/^[^\s<>@]+@[^\s<>]+$/);
  if (bare) return { name: null, address: text.toLowerCase() };

  const decoded = decodeEncodedWords(text);
  return { name: decoded || text, address: null };
}

/** The effective disposition of a part (`attachment`, `inline`, or null). */
function dispositionOf(part) {
  const header = headerOf(part?.headers, 'content-disposition');
  if (!header) return null;
  const value = String(header).split(';')[0].trim().toLowerCase();
  return value === 'attachment' || value === 'inline' ? value : null;
}

/** A part's filename, from `Content-Disposition` (preferred) or `Content-Type`. */
function filenameOf(part) {
  const disposition = headerOf(part?.headers, 'content-disposition');
  const type = headerOf(part?.headers, 'content-type');
  for (const source of [disposition, type]) {
    if (!source) continue;
    const match = String(source).match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i);
    if (match) {
      const value = match[1] ? decodeURIComponent(match[1]) : match[2];
      const clean = decodeEncodedWords(String(value)).trim();
      if (clean) return clean;
    }
  }
  return null;
}

/** A part's `charset` parameter. */
function charsetOf(part) {
  const header = headerOf(part?.headers, 'content-type');
  if (!header) return null;
  const match = String(header).match(/charset\s*=\s*"?([^";]+)"?/i);
  return match ? match[1].trim() : null;
}

/**
 * Walks one payload tree and collects what a reader needs.
 *
 * The rules, in the order they are applied:
 *   - a part with children is a CONTAINER unless it is itself an attachment (a forwarded message is
 *     both, and the attachment interpretation wins: its parts belong to the attachment, not to this
 *     message's body);
 *   - an ATTACHMENT contributes metadata and never a body;
 *   - a `text/plain` or `text/html` leaf contributes a body, and the LAST one of each type wins, which is
 *     what `multipart/alternative` means (later parts are richer/different representations);
 *   - anything else (an image, a calendar part, an unknown type) is reported as an attachment only when
 *     it carries a filename or an attachment id.
 */
export function collectMessage(payload) {
  const bodies = { text: null, html: null };
  const attachments = [];
  const seen = new Set();

  const walk = (part, depth) => {
    if (!isPlainObject(part) || depth > MAX_DEPTH) return;

    const type = String(part.mimeType ?? '').toLowerCase();
    const children = Array.isArray(part.parts) ? part.parts : [];
    const filename = filenameOf(part);
    const disposition = dispositionOf(part);
    const attachmentId = typeof part.body?.attachmentId === 'string' ? part.body.attachmentId : null;
    const isAttachment =
      disposition === 'attachment' || ((Boolean(filename) || Boolean(attachmentId)) && children.length === 0 && disposition !== 'inline');

    if (isAttachment) {
      // ONE entry per Gmail part. The same attachment id can appear twice in a malformed message; the
      // metadata is reported once, which keeps the list trustworthy.
      const key = attachmentId ?? `${filename ?? ''}|${type}|${part.body?.size ?? ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        attachments.push({
          id: attachmentId,
          filename: filename ?? null,
          mimeType: type || null,
          size: Number.isFinite(part.body?.size) ? part.body.size : null
        });
      }
      return;
    }

    if (children.length > 0) {
      for (const child of children) walk(child, depth + 1);
      return;
    }

    if (type === 'text/plain' || type === 'text/html') {
      const buffer = decodeBase64Url(part.body?.data);
      if (!buffer) return;
      const decoded = decodeText(buffer, charsetOf(part));
      if (type === 'text/plain') bodies.text = decoded;
      else bodies.html = decoded;
      return;
    }

    // A leaf that is not text and not an attachment: only worth reporting when it has an identity.
    if (!filename && !attachmentId) return;
    const key = attachmentId ?? `${filename}|${type}`;
    if (seen.has(key)) return;
    seen.add(key);
    attachments.push({
      id: attachmentId,
      filename: filename ?? null,
      mimeType: type || null,
      size: Number.isFinite(part.body?.size) ? part.body.size : null
    });
  };

  walk(payload, 0);
  return { text: bodies.text, html: bodies.html, attachments };
}

/**
 * The message DATE, as ISO 8601, or null.
 *
 * `Date` is the sender's own header and can be wrong or absent; `internalDate` is Gmail's receipt time.
 * The header is preferred because it is what a reader expects to see, and Gmail's value is the fallback —
 * so a message with a malformed header still carries a usable timestamp.
 */
export function messageDate(raw) {
  const header = textHeader(raw?.payload?.headers, 'date');
  if (header) {
    const parsed = Date.parse(header);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const internal = raw?.internalDate;
  const milliseconds = typeof internal === 'string' ? Number(internal) : typeof internal === 'number' ? internal : NaN;
  if (Number.isFinite(milliseconds) && milliseconds > 0) return new Date(milliseconds).toISOString();
  return null;
}

/**
 * ONE MESSAGE, normalized — the contract `IFY.mail.get()` returns and the panel renders.
 *
 * ```
 * {
 *   id, threadId,                     // strings, or null when Gmail omits them
 *   from: { name, address } | null,   // ONE sender; the address is lower-cased
 *   to, cc, bcc: [{ name, address }], // arrays, [] when the header is absent
 *   subject,                          // decoded, unfolded, or null
 *   date,                             // ISO 8601, or null
 *   snippet,                          // Gmail's own snippet, or null
 *   body: { text, html },             // complete decoded bodies, null when a part is absent
 *   attachments: [{ id, filename, mimeType, size }]
 * }
 * ```
 *
 * `body.text === null` means the message has NO plain-text part. It never means "the text was the HTML",
 * and it never means "the body was too long to keep".
 */
export function normalizeMessage(raw) {
  if (!isPlainObject(raw)) return null;

  const headers = Array.isArray(raw.payload?.headers) ? raw.payload.headers : [];
  const collected = collectMessage(raw.payload ?? {});
  const from = parseAddresses(textHeader(headers, 'from'));

  return {
    id: typeof raw.id === 'string' ? raw.id : null,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
    from: from.length > 0 ? from[0] : null,
    to: parseAddresses(textHeader(headers, 'to')),
    cc: parseAddresses(textHeader(headers, 'cc')),
    bcc: parseAddresses(textHeader(headers, 'bcc')),
    subject: textHeader(headers, 'subject'),
    date: messageDate(raw),
    snippet: typeof raw.snippet === 'string' ? raw.snippet : null,
    body: { text: collected.text, html: collected.html },
    attachments: collected.attachments
  };
}

