/**
 * Proxy configurations — local only, always.
 *
 * THE CONTRACT IS A TEXT LINE, in exactly one of two forms:
 *
 *     host:port                        (scheme `http`, no credentials)
 *     scheme://user:pass@host:port     (the scheme and the credentials are preserved)
 *
 * `scheme` is one of `http`, `https`, `socks4`, `socks5`; the port is explicit and 1-65535. The
 * credential part is optional (`scheme://host:port`), because that is the only way a scheme OTHER than
 * http survives a round trip — a bare `host:port` always means http. Credentials WITHOUT a scheme are
 * refused rather than guessed at: that is a form this client does not have, and a proxy the operator did
 * not mean is worse than no proxy at all.
 *
 * ONE PARSER. `parseProxy` is the whole grammar: the manual input uses it, a TXT import uses it, and the
 * TXT export writes what it accepts — so a file this client writes is a file it re-reads. Nothing is
 * "repaired": a path, a query, a space, a missing port or a second form is a refusal with a reason.
 *
 * THE PASTED LIST HAS A FORMAT THE OPERATOR CHOOSES (`PROXY_INPUT_FORMATS`). The pool used to be pasted
 * in one shape only (`host:port:user:pass`), which quietly meant that a list copied from any other tool
 * was refused — or, worse, half-guessed. The page now asks WHICH shape the data is in, the server reads
 * every line in exactly that shape (never falling back to another), and normalizes it into the record
 * this client stores. A line that does not match the chosen shape is a refusal with its line number and a
 * reason, and it names what the shape expects — it is never reinterpreted into a proxy nobody pasted.
 *
 * NO COUNT CEILING. A pool is as large as the machine can hold; nothing is truncated, and a list is
 * refused as a whole when any line is unusable, so a partial import cannot happen. Capacity was a limit,
 * never a validation verdict, and it is gone: the only numbers a surface sees are how many were stored,
 * skipped as duplicates, or refused.
 *
 * THERE IS NO TEST. A proxy is a network endpoint, and reachability is established by using it: the
 * stored address, its enabled flag and the selection are the whole configuration. Nothing is probed,
 * nothing is marked "available"/"unavailable", and no test-only state exists to go stale. (`proxies.status`
 * and `proxies.test` remain in the schema for older databases and are neither read nor written here.)
 *
 * CREDENTIALS go to exactly one place: the `password` column of the proxy record, read only when a
 * browser context is created from that record. They are never returned by `publicConfig()`, and a refusal
 * or a preview never quotes them — the TXT export is the ONE surface that writes them out, because moving
 * a pool between machines is what an export is for.
 */

import { randomUUID } from 'node:crypto';

import * as db from '../sqlite/index.js';
import * as settings from '../config/settings.js';

/** The schemes the contract accepts. What a proxy line can express. */
export const PROXY_SCHEMES = Object.freeze(['http', 'https', 'socks4', 'socks5']);

/**
 * THE INPUT FORMATS THE PASTE PANEL OFFERS, in the order it offers them.
 *
 * ONE ENTRY PER SHAPE, and every field is a fact about the grammar:
 *
 *   `id`          what a request sends (`format`), never a label;
 *   `label`       the shape as it is written, shown verbatim in the selector;
 *   `example`     one dummy line in that shape — the placeholder and the panel's hint;
 *   `scheme`      whether the line carries `scheme://` (and therefore a protocol this client stores);
 *   `credentials` whether the line carries a username and a password at all;
 *   `decoded`     whether the credential part is URL-encoded (`user:pass@…` is; a colon FIELD is literal).
 *
 * WHAT IS NOT OFFERED IS NOT READ. A shape this client cannot parse exactly — a bare `user:pass` with no
 * address, a PAC/JSON document, an IPv6 literal inside a colon-separated list — is absent from this list
 * rather than offered and then refused, because advertising a format is a promise to parse it.
 */
export const PROXY_INPUT_FORMATS = Object.freeze([
  {
    id: 'host-port-user-pass',
    label: 'host:port:user:pass',
    example: 'gate.example.test:8080:operator:secret',
    scheme: false,
    credentials: true,
    decoded: false
  },
  {
    id: 'host-port-at-user-pass',
    label: 'host:port@user:pass',
    example: 'gate.example.test:8080@operator:secret',
    scheme: false,
    credentials: true,
    decoded: false
  },
  {
    id: 'scheme-host-port-user-pass',
    label: 'scheme://host:port:user:pass',
    example: 'http://gate.example.test:8080:operator:secret',
    scheme: true,
    credentials: true,
    decoded: false
  },
  {
    id: 'scheme-user-pass-at-host-port',
    label: 'scheme://user:pass@host:port',
    example: 'http://operator:secret@gate.example.test:8080',
    scheme: true,
    credentials: true,
    decoded: true
  },
  {
    id: 'scheme-host-port-at-user-pass',
    label: 'scheme://host:port@user:pass',
    example: 'socks5://gate.example.test:1080@operator:secret',
    scheme: true,
    credentials: true,
    decoded: false
  },
  {
    id: 'user-pass-at-host-port',
    label: 'user:pass@host:port',
    example: 'operator:secret@gate.example.test:8080',
    scheme: false,
    credentials: true,
    decoded: true
  },
  {
    id: 'host-port',
    label: 'host:port',
    example: 'gate.example.test:8080',
    scheme: false,
    credentials: false,
    decoded: false
  }
]);

/** The shape a request gets when it names none: the one the panel used to assume, so old callers keep working. */
export const DEFAULT_INPUT_FORMAT = 'host-port-user-pass';

/** Every format without its grammar, as a surface may show it. */
export function inputFormats() {
  return PROXY_INPUT_FORMATS.map((format) => ({
    id: format.id,
    label: format.label,
    example: format.example,
    scheme: format.scheme === true,
    credentials: format.credentials === true,
    decoded: format.decoded === true
  }));
}

/** One format by id, or null. */
export function inputFormat(id) {
  const wanted = String(id ?? '').trim();
  return PROXY_INPUT_FORMATS.find((format) => format.id === wanted) ?? null;
}

/** Structured refusals this module produces. */
export const PROXY_ERRORS = Object.freeze({
  invalid: 'proxy_invalid',
  invalid_file: 'proxy_invalid_file',
  // The SHAPE a caller asked for is not one this client reads. Kept apart from `invalid_file` because it is
  // a fault of the REQUEST, not of a line: nothing about the pasted text has been judged yet.
  invalid_format: 'proxy_invalid_format',
  not_found: 'proxy_not_found',
  duplicate: 'proxy_duplicate',
  storage_failed: 'proxy_storage_failed',
  session_active: 'session_active',
  unavailable: 'proxy_unavailable'
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** A line as it may be SHOWN: everything a credential could be in becomes `***@`. */
export function maskLine(value) {
  return String(value ?? '').replace(/(^|\/\/)([^@/\s]+)@/, '$1***@');
}

/** `decodeURIComponent` that refuses without quoting the value it could not decode. */
function decodeCredential(value, which) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`the proxy ${which} is not a usable value`);
  }
}


/**
 * Parses ONE proxy line into `{ scheme, host, port, username, password }`.
 *
 * The grammar is the whole contract (see the module note), and every refusal names what is wrong with
 * the LINE without repeating a credential.
 */
export function parseProxy(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('a proxy is required');
  if (/\s/.test(raw)) throw new Error('a proxy line contains no spaces');

  let rest = raw;
  let scheme = 'http';
  let explicitScheme = false;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    explicitScheme = true;
    if (!PROXY_SCHEMES.includes(scheme)) throw new Error(`unsupported proxy scheme: ${scheme}`);
    rest = rest.slice(schemeMatch[0].length);
  } else if (rest.includes('://')) {
    throw new Error('the proxy is not a usable address');
  }
  if (!rest) throw new Error('the proxy needs a host');

  // The userinfo ends at the LAST `@`, so a password may contain one.
  let username = '';
  let password = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    if (!explicitScheme) throw new Error('credentials need a scheme: write scheme://user:pass@host:port');
    const userinfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = userinfo.indexOf(':');
    username = decodeCredential(colon < 0 ? userinfo : userinfo.slice(0, colon), 'username');
    password = decodeCredential(colon < 0 ? '' : userinfo.slice(colon + 1), 'password');
    if (!username) throw new Error('the proxy credentials need a username');
  }

  const bracketed = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/i.exec(rest);
  const plain = bracketed ? null : /^([^:/[\]@\s]+):(\d{1,5})$/.exec(rest);
  if (!bracketed && !plain) throw new Error('the proxy must be host:port or scheme://user:pass@host:port');

  const portText = bracketed ? bracketed[2] : plain[2];
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`the proxy port must be between 1 and 65535, got ${portText}`);
  }

  const host = bracketed ? `[${bracketed[1].toLowerCase()}]` : hostOf(plain[1]);
  if (!host) throw new Error('the proxy host is not a usable hostname');

  return { scheme, host, port, username, password };
}

/** A PROXY's own host, or null. A proxy IS allowed to live on a local address. */
function hostOf(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes('*') || raw.includes('@') || raw.includes(':')) return null;
  return /^[a-z0-9][a-z0-9._-]*$/.test(raw) ? raw : null;
}

/** The credential-free address of a proxy — what a surface may show and what a session applies. */
export function toUrl(proxy) {
  return `${proxy.scheme}://${proxy.host}:${proxy.port}`;
}

/**
 * ONE proxy as the TXT line this module accepts back.
 *
 * `host:port` is used only for a plain, credential-free `http` proxy; everything else — another scheme,
 * or a credential — needs the full form, because a bare `host:port` cannot carry them.
 */
export function toLine(proxy) {
  const scheme = String(proxy?.scheme ?? '').toLowerCase();
  const host = String(proxy?.host ?? '');
  const port = Number(proxy?.port);
  const username = typeof proxy?.username === 'string' ? proxy.username : '';
  const password = typeof proxy?.password === 'string' ? proxy.password : '';

  if (scheme === 'http' && !username && !password) return `${host}:${port}`;

  const credentials = username
    ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ''}@`
    : '';
  return `${scheme}://${credentials}${host}:${port}`;
}

/**
 * ONE proxy as the FOUR COLUMNS a person pastes into a proxy tool — `host:port:user:pass`.
 *
 * This is the one form that CARRIES THE PASSWORD in the clear, so it is deliberately not part of any
 * snapshot, list or log: it exists for ONE caller — the operator's own copy button on a session card, on
 * a local server behind the owner's own sign-in — and everything else in this module keeps refusing to
 * hand the credential out (`toUrl`, `publicConfig`, `describe`, `maskLine`). A proxy with no username has
 * no columns to add, so it stays `host:port`.
 */
export function credentialLine(record) {
  // TWO SHAPES ARE ACCEPTED, because two layers hold a proxy: the STORED record (`host`/`port`) and the
  // CONNECTION the browser is given (`server: 'scheme://host:port'`). The row a person pastes is the same
  // either way, and this is the one place that says so.
  const stored = record && record.host ? `${record.host}:${Number(record.port)}` : '';
  const address = stored || String((record && record.server) || '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const username = record && typeof record.username === 'string' ? record.username.trim() : '';
  const password = record && typeof record.password === 'string' ? record.password : '';
  if (!address) return null;
  return username ? `${address}:${username}:${password}` : address;
}


/**
 * The stable identity of a configuration — the duplicate rule.
 *
 * scheme + host + port + username, case-insensitive, and NEVER the password: a password is not an
 * identifier and must not decide whether two lines are "the same proxy".
 */
export function identityOf(record) {
  const scheme = String(record?.scheme ?? '').toLowerCase();
  const host = String(record?.host ?? '').toLowerCase();
  const port = Number(record?.port);
  const username = String(record?.username ?? '').trim().toLowerCase();
  return `${scheme}://${host}:${Number.isFinite(port) ? port : ''}${username ? `#${username}` : ''}`;
}

/**
 * The public, credential-free shape of one configuration.
 *
 * `url` is the address a surface shows (`scheme://host:port`); `line` is the TXT form WITHOUT the
 * credential part, so a card can show what a file would say without ever carrying the password.
 */
export function publicConfig(record, hasPassword = false) {
  if (!isPlainObject(record)) return null;
  const addressable = isNonEmptyString(record.scheme) && isNonEmptyString(record.host);
  return {
    id: record.id ?? null,
    label: record.label ?? '',
    scheme: record.scheme ?? null,
    host: record.host ?? null,
    port: record.port ?? null,
    username: record.username ?? '',
    enabled: record.enabled === true,
    order: Number.isFinite(record.order) ? record.order : 0,
    url: addressable ? toUrl(record) : null,
    line: addressable ? toLine({ ...record, username: '', password: '' }) : null,
    hasPassword: hasPassword === true,
    updatedAt: record.updatedAt ?? null,
    source: record.source === 'import' ? 'import' : 'manual'
  };
}

/**
 * Validates one configuration input into `{ record, password }`, throwing on refusal.
 *
 * The accepted inputs are the SAME forms the contract states — a line, or an object carrying one `url`
 * line (with an optional label/enabled/order). When a `url` is given it is AUTHORITATIVE: it is the whole
 * address, so its credentials are the record's credentials, and a line without them clears them. The
 * structured `scheme`/`host`/`port` pair is still accepted, because that is how a stored record is
 * re-validated, and it obeys the same rules.
 */
export function validateConfig(input, { id = null, now = () => new Date(), source = 'manual' } = {}) {
  const base = { source: source === 'import' ? 'import' : 'manual' };

  if (typeof input === 'string') {
    const parsed = parseProxy(input);
    return {
      record: {
        id: id ?? null,
        label: '',
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        enabled: true,
        order: 0,
        updatedAt: now().toISOString(),
        ...base
      },
      password: parsed.password
    };
  }

  if (!isPlainObject(input)) throw new Error('a proxy configuration must be an object or a proxy line');

  const enabled = input.enabled === undefined ? true : input.enabled === true;
  const order = Number.isFinite(input.order) ? Math.trunc(input.order) : 0;
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 60) : '';
  const recordId = id ?? (isNonEmptyString(input.id) ? input.id : null);

  if (isNonEmptyString(input.url)) {
    const parsed = parseProxy(input.url);
    return {
      record: {
        id: recordId,
        label,
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        enabled,
        order,
        updatedAt: now().toISOString(),
        ...base
      },
      password: parsed.password
    };
  }

  const scheme = String(input.scheme ?? '').trim().toLowerCase();
  if (!PROXY_SCHEMES.includes(scheme)) throw new Error(`unsupported proxy scheme: ${scheme || '(none)'}`);
  if (!isNonEmptyString(input.host)) throw new Error('the proxy needs a host');

  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`the proxy port must be between 1 and 65535, got ${String(input.port ?? '(none)')}`);
  }

  const host = hostOf(input.host);
  if (!host) throw new Error('the proxy host is not a usable hostname');

  return {
    record: {
      id: recordId,
      label,
      scheme,
      host,
      port,
      username: typeof input.username === 'string' ? input.username : '',
      enabled,
      order,
      updatedAt: now().toISOString(),
      ...base
    },
    password: typeof input.password === 'string' ? input.password : ''
  };
}


/**
 * Builds the TXT export.
 *
 * ONE LINE PER PROXY, in the stored order, through the same formatter a TXT import reads — so the file
 * re-imports exactly. It carries the credentials, because an export exists to move a pool between
 * machines; `withPassword` counts them so a surface can say so before the file is created.
 */
export function buildExport({ records = [], exportedAt = new Date() } = {}) {
  const lines = records.map((record) => toLine(record));
  return {
    filename: 'proxies.txt',
    exportedAt: exportedAt.toISOString(),
    text: lines.length ? `${lines.join('\n')}\n` : '',
    count: lines.length,
    withPassword: records.filter((record) => isNonEmptyString(record?.password)).length
  };
}

/**
 * Parses a WHOLE TXT file before anything is written.
 *
 * One proxy per line; blank lines are counted and ignored. A line that is not one of the two forms is
 * reported with its line NUMBER and its reason (never its credentials), and the file is then refused as
 * a whole — writing the usable part would be exactly the silent partial import this parser exists to
 * prevent. A line the file repeats is reported as a duplicate of the earlier line and skipped, so a file
 * that was concatenated twice imports once.
 *
 * THERE IS NO SIZE LIMIT: a file is stored whole or not at all, and "not at all" is only ever about a
 * line that cannot be read.
 *
 * @param {string} text - the file's text
 */
export function parseImportFile(text) {
  const counts = { lines: 0, valid: 0, invalid: 0, duplicates: 0, blank: 0 };
  const refused = (error, message, extra = {}) => ({
    ok: false,
    error,
    message,
    entries: [],
    invalid: [],
    duplicates: [],
    counts,
    ...extra
  });

  if (typeof text !== 'string') return refused(PROXY_ERRORS.invalid_file, 'the file text is required');

  // A file saved by an editor on Windows may start with a byte-order mark; it is not part of the first
  // proxy.
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const entries = [];
  const invalid = [];
  const duplicates = [];
  const seen = new Map();

  lines.forEach((line, index) => {
    const position = index + 1;
    const value = line.trim();
    if (!value) {
      counts.blank += 1;
      return;
    }
    counts.lines += 1;

    let parsed;
    try {
      parsed = parseProxy(value);
    } catch (error) {
      invalid.push({
        line: position,
        text: maskLine(value),
        problems: [error?.message ?? 'the line is not a usable proxy']
      });
      return;
    }

    const identity = identityOf(parsed);
    if (seen.has(identity)) {
      duplicates.push({ line: position, firstLine: seen.get(identity), identity });
      return;
    }
    seen.set(identity, position);
    entries.push({ line: position, identity, record: { ...parsed }, password: parsed.password });
  });

  counts.valid = entries.length;
  counts.invalid = invalid.length;
  counts.duplicates = duplicates.length;

  if (counts.invalid > 0) {
    const where = invalid.slice(0, 3).map((entry) => `line ${entry.line}`).join(', ');
    return refused(
      PROXY_ERRORS.invalid_file,
      `${counts.invalid} line${counts.invalid === 1 ? ' is' : 's are'} not a usable proxy (${where}${
        counts.invalid > 3 ? ', …' : ''
      }); nothing has been written`,
      { entries, invalid, duplicates }
    );
  }

  if (entries.length === 0) {
    return refused(PROXY_ERRORS.invalid_file, 'the file contains no proxies', { invalid, duplicates });
  }

  return { ok: true, error: null, message: null, entries, invalid, duplicates, counts };
}

/**
 * THE SHAPE OF EACH FORMAT — where the address sits and how the credentials are separated.
 *
 * Declared once, beside the ids, so the grammar never has to guess from the text what the operator selected:
 *
 *   `address`          `host:port`, and no credentials at all;
 *   `fields`           `host:port:user:pass` — the first three colons split, so the PASSWORD may contain one;
 *   `host-at-userinfo` `host:port@user:pass` — the FIRST `@` ends the address, so a password may contain more;
 *   `userinfo-at-host` `user:pass@host:port` — the LAST `@` starts the address, so a password may contain one.
 */
const FORMAT_SHAPES = Object.freeze({
  'host-port-user-pass': 'fields',
  'host-port-at-user-pass': 'host-at-userinfo',
  'scheme-host-port-user-pass': 'fields',
  'scheme-user-pass-at-host-port': 'userinfo-at-host',
  'scheme-host-port-at-user-pass': 'host-at-userinfo',
  'user-pass-at-host-port': 'userinfo-at-host',
  'host-port': 'address'
});

/** Splits at the first `count` separators, keeping the remainder whole (a password may contain them). */
function splitFields(text, count) {
  const parts = [];
  let rest = String(text ?? '');
  for (let index = 0; index < count; index += 1) {
    const at = rest.indexOf(':');
    if (at < 0) {
      parts.push(rest);
      return parts;
    }
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  parts.push(rest);
  return parts;
}

/** A `host:port` pair. A refusal names the fault, never the text (a host is not a secret, a password is). */
function readAddress(text) {
  const fields = String(text ?? '').split(':');
  if (fields.length !== 2) {
    return { problem: `the address must be host:port (two colon-separated fields), found ${fields.length}` };
  }
  const [hostText, portText] = fields.map((field) => field.trim());
  if (!hostText) return { problem: 'the address needs a host' };
  if (!portText) return { problem: 'the address needs a port' };
  if (!/^\d{1,5}$/.test(portText)) {
    return { problem: `the port must be a number between 1 and 65535, got "${portText}"` };
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { problem: `the port must be a number between 1 and 65535, got "${portText}"` };
  }
  const host = hostOf(hostText);
  if (!host) return { problem: 'the host is not a usable hostname or address' };
  return { address: { host, port } };
}

/** `user:pass` inside a URL userinfo: split at the FIRST colon, then DECODED (that part is a URL). */
function readUserinfo(text, { decoded = false } = {}) {
  const raw = String(text ?? '');
  const colon = raw.indexOf(':');
  if (colon < 0) return { problem: 'the credentials must be user:pass (a colon between them)' };
  const userText = raw.slice(0, colon).trim();
  const passText = raw.slice(colon + 1).trim();
  if (!userText) return { problem: 'the credentials need a username' };
  if (!passText) return { problem: 'the credentials need a password' };
  try {
    return {
      username: decoded ? decodeCredential(userText, 'username') : userText,
      password: decoded ? decodeCredential(passText, 'password') : passText
    };
  } catch (error) {
    return { problem: error?.message ?? 'the credentials are not usable values' };
  }
}

/** The two credential FIELDS of a colon shape: trimmed, literal (a `%40` here is a `%40`), both required. */
function readCredentialFields(username, password) {
  const user = String(username ?? '').trim();
  const pass = String(password ?? '').trim();
  if (!user) return { problem: 'every field must be non-empty: the third field is the username' };
  if (!pass) return { problem: 'every field must be non-empty: the fourth field is the password' };
  return { username: user, password: pass };
}

/** The `scheme://` a line that must carry one, validated against what this client can drive. */
function readScheme(text) {
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(String(text ?? ''));
  if (!match) return { problem: 'the line must start with scheme:// (http://, https://, socks4://, socks5://)' };
  const scheme = match[1].toLowerCase();
  if (!PROXY_SCHEMES.includes(scheme)) return { problem: `unsupported proxy scheme: ${scheme}` };
  return { scheme, rest: String(text).slice(match[0].length) };
}

/** ONE line, read in the shape the operator SELECTED — and in no other. */
function readProxyLine(value, format) {
  const text = String(value ?? '');
  const asFormat = (problem) => ({ problem: `${problem}; this list is read as ${format.label}` });

  if (/\s/.test(text)) return asFormat('a proxy line contains no spaces');

  const hasScheme = text.includes('://');
  if (format.scheme === true) {
    if (!hasScheme) return asFormat('the selected format starts with scheme:// and this line has none');
    const read = readScheme(text);
    if (read.problem) return asFormat(read.problem);
    return readInShape(read.scheme, read.rest, format);
  }
  if (hasScheme) {
    return asFormat(
      'the selected format has no scheme, and this line starts with one (choose a format that begins with scheme://)'
    );
  }
  return readInShape('http', text, format);
}

/** The address and credentials of one line, in one shape. `scheme` is what the line declared (or http). */
function readInShape(scheme, rest, format) {
  const shape = FORMAT_SHAPES[format.id];
  const proxy = (address, credentials) => ({
    proxy: {
      scheme,
      host: address.host,
      port: address.port,
      username: credentials?.username ?? '',
      password: credentials?.password ?? ''
    }
  });

  if (shape === 'address') {
    const address = readAddress(rest);
    return address.problem ? { problem: `${address.problem}; this list is read as ${format.label}` } : proxy(address.address);
  }

  if (shape === 'fields') {
    const fields = splitFields(rest, 3);
    if (fields.length !== 4) {
      const hint = rest.includes('@')
        ? ' (an @ is not part of this format: choose a format that separates the credentials with @)'
        : '';
      return { problem: `expected ${format.label} (four colon-separated fields), found ${fields.length}${hint}` };
    }
    const address = readAddress(`${fields[0]}:${fields[1]}`);
    if (address.problem) return { problem: address.problem };
    const credentials = readCredentialFields(fields[2], fields[3]);
    if (credentials.problem) return { problem: credentials.problem };
    return proxy(address.address, credentials);
  }

  if (shape === 'host-at-userinfo') {
    const at = rest.indexOf('@');
    if (at < 0) return { problem: `expected ${format.label} (an @ separates the address from the credentials)` };
    const address = readAddress(rest.slice(0, at));
    // THE ADDRESS COMES FIRST in this shape, which is how a userinfo-first line is recognised and named.
    if (address.problem) return { problem: `${address.problem} (this format puts the address BEFORE the @)` };
    const credentials = readUserinfo(rest.slice(at + 1), { decoded: format.decoded });
    if (credentials.problem) return { problem: credentials.problem };
    return proxy(address.address, credentials);
  }

  // `userinfo-at-host`: the LAST @ starts the address, so a password may contain one.
  const at = rest.lastIndexOf('@');
  if (at < 0) return { problem: `expected ${format.label} (an @ separates the credentials from the address)` };
  const credentials = readUserinfo(rest.slice(0, at), { decoded: format.decoded });
  if (credentials.problem) return { problem: credentials.problem };
  const address = readAddress(rest.slice(at + 1));
  if (address.problem) return { problem: address.problem };
  return proxy(address.address, credentials);
}

/**
 * ONE PASTED LINE AS IT MAY BE SHOWN — the address, with the credentials replaced.
 *
 * Derived from the SHAPE, not from a successful parse, so a line that could NOT be read is still shown without its
 * secret. A line whose shape cannot be recognised at all shows only its first field, which is the safest thing a
 * diagnostic can print.
 */
export function maskInput(value, format = DEFAULT_INPUT_FORMAT) {
  const text = String(value ?? '');
  const def = inputFormat(format) ?? inputFormat(DEFAULT_INPUT_FORMAT);
  const trim = (shown) => (String(shown).length > 80 ? `${String(shown).slice(0, 79)}\u2026` : String(shown));
  if (!def || def.credentials !== true) return trim(text);

  const scheme = '(?:[a-z][a-z0-9+.-]*:\\/\\/)?';
  const shape = FORMAT_SHAPES[def.id];
  const coarse = `${String(text).split(/[:@]/)[0]}:\u2026`;

  if (shape === 'userinfo-at-host') {
    const match = new RegExp(`^(${scheme})[^@\\s]*@(.*)$`, 'i').exec(text);
    return match ? trim(`${match[1]}***@${match[2]}`) : trim(coarse);
  }
  if (shape === 'host-at-userinfo') {
    const match = new RegExp(`^(${scheme}[^@\\s]*)@.*$`, 'i').exec(text);
    return match ? trim(`${match[1]}@***`) : trim(coarse);
  }
  const match = new RegExp(`^(${scheme}[^:@\\s]*:[^:@\\s]*):.*$`, 'i').exec(text);
  return match ? trim(`${match[1]}:***`) : trim(coarse);
}

/**
 * Parses a PASTED pool in the ONE format the operator selected (`PROXY_INPUT_FORMATS`).
 *
 * THE FORMAT IS THE WHOLE INTERPRETATION. Every line is read in that shape and in no other: a line that looks like a
 * different format is a REFUSAL with its number and its reason, never a silent reinterpretation — a proxy pointed
 * somewhere the operator did not paste is worse than a line they have to fix. The only help offered is the reason
 * itself, which names the format being read.
 *
 * The list is judged AS A WHOLE before anything is written — one bad line refuses it and every bad line is reported
 * with its number and its reason (never its credentials). Blank lines are ignored (a pasted list usually ends with
 * one) and each line is trimmed. A line the list repeats is reported against the earlier line and skipped, exactly as
 * a TXT import does. THERE IS NO SIZE LIMIT.
 *
 * The result has the SAME shape as `parseImportFile`, so the replacement below is one code path.
 *
 * @param {string} text - the pasted list
 * @param {{format?: string}} [options] - the selected input format id; absent means the historical default
 */
export function parsePastedList(text, { format = DEFAULT_INPUT_FORMAT } = {}) {
  const counts = { lines: 0, valid: 0, invalid: 0, duplicates: 0, blank: 0 };
  const def = inputFormat(format);
  const refused = (error, message, extra = {}) => ({
    ok: false,
    error,
    message,
    entries: [],
    invalid: [],
    duplicates: [],
    counts,
    format: def?.label ?? null,
    ...extra
  });

  if (!def) {
    return refused(
      PROXY_ERRORS.invalid_format,
      `"${String(format ?? '')}" is not an input format this client reads; choose one of: ${inputFormats()
        .map((entry) => entry.label)
        .join(', ')}`,
      { formats: inputFormats() }
    );
  }
  if (typeof text !== 'string') return refused(PROXY_ERRORS.invalid_file, 'the pasted text is required');

  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const entries = [];
  const invalid = [];
  const duplicates = [];
  const seen = new Map();

  lines.forEach((line, index) => {
    const position = index + 1;
    const value = line.trim();
    if (!value) {
      counts.blank += 1;
      return;
    }
    counts.lines += 1;

    const read = readProxyLine(value, def);
    if (!read.proxy) {
      invalid.push({
        line: position,
        text: maskInput(value, def.id),
        problems: [read.problem ?? `not a usable ${def.label} line`]
      });
      return;
    }

    const identity = identityOf(read.proxy);
    if (seen.has(identity)) {
      duplicates.push({ line: position, firstLine: seen.get(identity), identity });
      return;
    }
    seen.set(identity, position);
    entries.push({ line: position, identity, record: { ...read.proxy }, password: read.proxy.password });
  });

  counts.valid = entries.length;
  counts.invalid = invalid.length;
  counts.duplicates = duplicates.length;

  if (counts.invalid > 0) {
    const where = invalid.slice(0, 3).map((entry) => `line ${entry.line}`).join(', ');
    return refused(
      PROXY_ERRORS.invalid_file,
      `${counts.invalid} line${counts.invalid === 1 ? ' is' : 's are'} not a usable proxy (${where}${
        counts.invalid > 3 ? ', \u2026' : ''
      }); nothing has been written`,
      { entries, invalid, duplicates }
    );
  }

  if (entries.length === 0) {
    return refused(PROXY_ERRORS.invalid_file, 'the pasted text contains no proxies', { invalid, duplicates });
  }

  return { ok: true, error: null, message: null, entries, invalid, duplicates, counts, format: def.label };
}


// The controller: storage, CRUD, selection, import and export.
// Every operation is LOCAL. Nothing here reaches the server, and no operation
// ever returns a password: `hasPassword` is the only thing a surface learns.
// ---------------------------------------------------------------------------

/** A fresh configuration id, in the module's own shape. */
export function newConfigId(generate = randomUUID) {
  return `PRX-${String(generate()).replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/** The columns a record is read from. `status`/`test` are NOT among them: there is no test. */
const COLUMNS = `id, label, scheme, host, port, username, password, enabled, order_index, source,
                 created_at, updated_at`;

/** One row in the module's record shape (this INCLUDES the password: it is the storage shape). */
function rowToRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    scheme: row.scheme,
    host: row.host,
    port: row.port,
    username: row.username,
    password: row.password,
    enabled: row.enabled === 1,
    order: row.order_index,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Builds the proxy controller.
 *
 * @param {object} options
 * @param {() => boolean} [options.sessionActive] - whether an automation run is in flight (a proxy
 *   change must never cut a run off).
 */
export function createProxyController({ sessionActive = () => false, log = null, random = Math.random } = {}) {
  const note = (step, detail) => log?.info?.('proxy', { step, ...detail });
  /**
   * THE RANDOM SOURCE, injectable for tests.
   *
   * It is used in ONE place — choosing which eligible proxies a new batch is handed (`reserveBatch`). Every
   * other decision (rotation's walk, a manual pick, the operator's listing) stays deterministic, because it is
   * a different question: "which egress comes next for THIS session" and "which proxy do I choose" are both
   * answered by the operator or by the pool's order, not by chance.
   */
  const randomSource = typeof random === 'function' ? random : Math.random;

  /**
   * WHICH PROFILE IS USING WHICH PROXY, right now.
   *
   * A proxy that is in use belongs to exactly ONE profile: two profiles running through the same
   * egress are the same browser identity as far as the site is concerned, which is exactly what a
   * per-profile proxy exists to prevent. The reservation is held here — in the proxy component — and
   * every profile's picker reads it, so there is one ownership record and not two.
   *
   * IN MEMORY, deliberately: a reservation means "in use by a live session", and no session is in use
   * after a restart. Persisting it would reserve proxies for sessions that no longer run.
   *
   * `ownerKey` is the local profile id (or `root` for the installation root).
   */
  const reservations = new Map();

  /** Every stored record, in the module's ONE deterministic order (`order`, then id). */
  const records = () =>
    db
      .get()
      .prepare(`SELECT ${COLUMNS} FROM proxies ORDER BY order_index ASC, id ASC`)
      .all()
      .map(rowToRecord);

  /**
   * THE PROXIES THAT MAY BE HANDED TO A NEW SESSION RIGHT NOW: stored, enabled, and reserved by nobody.
   *
   * A reservation means "in use by a live session, or held by a creation still running", so a record with
   * one is not offered again — not to another profile, and not to another child of the same batch. That is
   * the rule that makes "one unique proxy per child" a fact rather than a hope. `exclude` drops ids the
   * caller must not reuse (the egresses one session has already spent).
   */
  const eligiblePool = (exclude = []) => {
    const spent = new Set((Array.isArray(exclude) ? exclude : []).map((id) => String(id)));
    return records().filter(
      (record) => record.enabled === true && !reservations.has(record.id) && !spent.has(String(record.id))
    );
  };

  const byId = (id) => rowToRecord(db.get().prepare(`SELECT ${COLUMNS} FROM proxies WHERE id = ?`).get(id));

  /**
   * A COPY OF THE LIST, SHUFFLED (Fisher–Yates, the injected source).
   *
   * The input is never touched: `eligiblePool()` answers records in the pool's own order, and that order is
   * what a listing or a rotation walk still reads. Only a batch's own candidate list is reordered.
   */
  const shuffled = (list) => {
    const out = list.slice();
    for (let index = out.length - 1; index > 0; index -= 1) {
      const at = Math.min(index, Math.max(0, Math.floor(randomSource() * (index + 1))));
      const held = out[index];
      out[index] = out[at];
      out[at] = held;
    }
    return out;
  };

  /** Writes one record (insert or replace). */
  function save(record) {
    db.get()
      .prepare(
        `INSERT INTO proxies (id, label, scheme, host, port, username, password, enabled, order_index,
                              source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           label = excluded.label, scheme = excluded.scheme, host = excluded.host, port = excluded.port,
           username = excluded.username, password = excluded.password, enabled = excluded.enabled,
           order_index = excluded.order_index, source = excluded.source, updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.label ?? '',
        record.scheme,
        record.host,
        record.port,
        record.username ?? '',
        record.password ?? '',
        record.enabled === false ? 0 : 1,
        Number.isFinite(record.order) ? record.order : 0,
        record.source === 'import' ? 'import' : 'manual',
        record.updatedAt ?? new Date().toISOString()
      );
    return record;
  }

  /**
   * Whether an operation may change stored proxies or the selection now.
   *
   * A RUN IN FLIGHT OWNS ITS EGRESS: deleting the row under a payload that is using it would leave the session pointing
   * at nothing while it is still navigating, so every mutation that can remove a proxy refuses instead — and says how
   * many proxies are held, because "in use" without a number is not a reason an operator can act on.
   */
  const guardIdle = () => {
    if (sessionActive() === true) {
      const error = new Error(
        `an automation run is in flight; stop it before changing the pool (${reservations.size} prox${
          reservations.size === 1 ? 'y is' : 'ies are'
        } in use)`
      );
      error.code = PROXY_ERRORS.session_active;
      throw error;
    }
  };


  /**
   * ONE pool replacement, for both lists this module accepts (a TXT import and a pasted list).
   *
   * The PARSER has already refused an unusable list, so this function only writes: in ONE transaction
   * every stored proxy is deleted and the list's entries are stored in its order. The selection is
   * cleared, because it named a record that no longer exists, and the in-memory reservations are
   * released with the rows they pointed at — a half-replaced pool is the one outcome it cannot produce.
   *
   * THERE IS NO CAPACITY ARITHMETIC: a replacement stores what it was given, whole.
   *
   * @param {object} parsed - the result of `parseImportFile(...)` or `parsePastedList(...)`
   * @param {object[]} existing - the rows being replaced
   * @param {'import'|'paste'} source - what the change is called in the runtime log
   */
  function applyReplacement(parsed, existing, source) {
    if (parsed.ok !== true) {
      return {
        ok: false,
        replaced: false,
        error: parsed.error,
        message: parsed.message,
        removed: 0,
        imported: 0,
        format: parsed.format ?? null,
        counts: parsed.counts,
        invalidEntries: parsed.invalid,
        duplicates: parsed.duplicates
      };
    }

    const used = new Set();
    const created = parsed.entries.map((entry, position) => {
      let id = newConfigId();
      for (let attempt = 0; attempt < 5 && used.has(id); attempt += 1) id = newConfigId();
      used.add(id);
      return { ...entry, record: { ...entry.record, id, order: position } };
    });

    // ONE transaction: either the pool is the list, or it is untouched.
    db.tx(() => {
      db.get().prepare('DELETE FROM proxies').run();
      for (const entry of created) save({ ...entry.record, password: entry.password, source });
    });

    settings.selectProxy(null);
    reservations.clear();
    note(source === 'paste' ? 'replaced-from-paste' : 'imported', {
      removed: existing.length,
      imported: created.length
    });

    return {
      ok: true,
      replaced: true,
      removed: existing.length,
      imported: created.length,
      format: parsed.format ?? null,
      counts: parsed.counts,
      invalidEntries: parsed.invalid,
      duplicates: parsed.duplicates,
      proxies: records().map((record) => publicConfig(record, isNonEmptyString(record.password)))
    };
  }


  return {
    /**
     * Every configuration, as the public (credential-free) shape, with the current selection.
     *
     * `owners` is what a picker needs to keep one profile's proxy out of another's list: it names the
     * proxy and the profile using it, and nothing else. `formats` is the list of input shapes the paste
     * panel may offer — the server owns the grammar, so it also owns the list of grammars.
     */
    list() {
      const selected = settings.selectedProxyId();
      return {
        ok: true,
        proxies: records().map((record) => publicConfig(record, isNonEmptyString(record.password))),
        selected,
        formats: inputFormats(),
        owners: this.owners(),
        inUse: [...reservations.keys()]
      };
    },

    /** One configuration in the INTERNAL shape (includes the password — never returned by the API). */
    record: byId,

    /**
     * Adds one configuration from a proxy LINE (or an object carrying one).
     *
     * A duplicate identity is refused rather than stored twice. Nothing is tested: the address IS the
     * configuration, and the next session that runs through it is what uses it. THERE IS NO COUNT CAP: the
     * pool grows until the machine says otherwise.
     */
    add(input = {}) {
      guardIdle();
      const parsed = validateConfig(input, { now: () => new Date() });
      const identity = identityOf(parsed.record);
      const existing = records();
      if (existing.some((record) => identityOf(record) === identity)) {
        const error = new Error('this proxy is already stored');
        error.code = PROXY_ERRORS.duplicate;
        throw error;
      }

      const record = save({
        ...parsed.record,
        id: newConfigId(),
        password: parsed.password,
        order: existing.length
      });
      note('added', { id: record.id });
      return { ok: true, proxy: publicConfig(record, isNonEmptyString(record.password)) };
    },

    /**
     * Updates one configuration from a proxy LINE (or an object carrying one).
     *
     * The line is the WHOLE address: a line without credentials clears the stored ones, and a line with
     * them replaces them. A duplicate identity is refused.
     */
    update(id, input = {}) {
      guardIdle();
      const current = byId(id);
      if (!current) {
        const error = new Error('the proxy does not exist');
        error.code = PROXY_ERRORS.not_found;
        throw error;
      }

      const merged = { ...current, ...(isPlainObject(input) ? input : {}), id: current.id };
      const parsed = validateConfig(merged, {
        id: current.id,
        now: () => new Date(),
        source: current.source
      });

      const identity = identityOf(parsed.record);
      if (records().some((record) => record.id !== current.id && identityOf(record) === identity)) {
        const error = new Error('another stored proxy already has this address');
        error.code = PROXY_ERRORS.duplicate;
        throw error;
      }

      const record = save({
        ...parsed.record,
        id: current.id,
        password: parsed.password,
        order: Number.isFinite(input?.order) ? Math.trunc(input.order) : current.order,
        source: current.source
      });
      note('updated', { id: record.id });
      return { ok: true, proxy: publicConfig(record, isNonEmptyString(record.password)) };
    },

    /**
     * Removes ONE configuration.
     *
     * A record a live session is using is removed LOUDLY, not silently: the reservation it held is released with it,
     * and the answer names the session that was holding it so a surface can say what the removal cost. Removing the
     * selected one clears the selection, because it named a record that no longer exists.
     */
    remove(id) {
      guardIdle();
      if (!byId(id)) {
        const error = new Error('the proxy does not exist');
        error.code = PROXY_ERRORS.not_found;
        throw error;
      }
      const held = reservations.get(String(id)) ?? null;
      db.get().prepare('DELETE FROM proxies WHERE id = ?').run(id);
      reservations.delete(String(id));
      if (settings.selectedProxyId() === id) settings.selectProxy(null);
      note('removed', { id: String(id), releasedOwner: held?.ownerKey ?? null });
      return {
        ok: true,
        removed: id,
        selected: settings.selectedProxyId(),
        releasedOwner: held ? { ownerKey: held.ownerKey ?? null, sessionId: held.sessionId ?? null } : null
      };
    },

    /**
     * REMOVES EVERY STORED PROXY — the page's `Remove all`.
     *
     * ONE transaction, and the same rules as removing one: a run in flight refuses it (`session_active`, with the
     * number of proxies in use), every reservation is released with the rows it pointed at, and the selection is
     * cleared because it named a record that is gone. An EMPTY pool is not an error: it answers `removed: 0` so a
     * surface can say there was nothing to remove instead of reporting a failure that did not happen.
     *
     * WHAT IT DOES NOT DO: it never stops a session, never deletes a browser profile, and never touches a session's
     * recorded `proxyId`. A session that named one of the removed rows keeps its assignment and refuses to START
     * until it is given another — which is the existing deletion rule, not a new one.
     */
    removeAll() {
      guardIdle();
      const existing = records();
      const released = [...reservations.entries()].map(([proxyId, entry]) => ({
        proxyId,
        ownerKey: entry.ownerKey ?? null,
        sessionId: entry.sessionId ?? null
      }));

      if (existing.length > 0) {
        db.tx(() => {
          db.get().prepare('DELETE FROM proxies').run();
        });
      }
      reservations.clear();
      if (settings.selectedProxyId() !== null) settings.selectProxy(null);
      note('removed-all', { removed: existing.length, released: released.length });

      return {
        ok: true,
        removed: existing.length,
        released: released.length,
        releasedOwners: released,
        selected: null,
        proxies: []
      };
    },

    /** Selects one configuration (or clears the selection with `null`). */
    select(id) {
      guardIdle();
      if (id === null || id === undefined) {
        settings.selectProxy(null);
        return { ok: true, selected: null };
      }
      const record = byId(id);
      if (!record) {
        const error = new Error('the proxy does not exist');
        error.code = PROXY_ERRORS.not_found;
        throw error;
      }
      settings.selectProxy(id);
      return {
        ok: true,
        selected: id,
        proxy: publicConfig(record, isNonEmptyString(record.password))
      };
    },


    /**
     * Whether a run REQUIRES a proxy, and whether it can be used.
     *
     * A selection that names a record which is gone, or one the operator DISABLED, blocks the run with
     * its own reason (`proxy_unavailable`) rather than being silently ignored. There is no reachability
     * verdict here: a stored, enabled address is the configuration, and using it is what tests it.
     */
    requirement() {
      const selected = settings.selectedProxyId();
      if (!selected) return { required: false, ready: true, activeId: null, reason: null };

      const record = byId(selected);
      if (!record || record.enabled !== true) {
        return { required: true, ready: false, activeId: selected, reason: PROXY_ERRORS.unavailable };
      }
      return { required: true, ready: true, activeId: selected, reason: null };
    },

    /**
     * The connection one stored proxy describes — what a session applies, or null when it is gone.
     *
     * `bypass` keeps local addresses out of the proxy, which is the local equivalent of the extension's
     * PAC returning `DIRECT` for the local development origins.
     */
    connection(id = null) {
      const wanted = id ?? settings.selectedProxyId();
      if (!wanted) return null;
      const record = byId(wanted);
      if (!record) return null;

      return {
        id: record.id,
        scheme: record.scheme,
        server: `${record.scheme}://${record.host}:${record.port}`,
        username: isNonEmptyString(record.username) ? record.username : undefined,
        password: isNonEmptyString(record.password) ? record.password : undefined,
        bypass: '127.0.0.1,localhost,::1'
      };
    },

    /**
     * Parses a TXT file WITHOUT writing anything.
     *
     * The report is what a surface shows before it confirms: how many lines the file has, which lines it
     * cannot use (with their NUMBER and their reason — never their credentials), which lines repeat an
     * earlier one, and how many stored proxies the import would REPLACE.
     */
    importPreview(text) {
      const stored = records().length;
      const parsed = parseImportFile(text);
      return {
        ok: parsed.ok === true,
        error: parsed.error,
        message: parsed.message,
        counts: parsed.counts,
        // THE REPLACEMENT IS PART OF THE REPORT, because the surface must state it before it happens.
        replacement: { stored, incoming: parsed.entries.length, removesAll: true },
        valid: parsed.entries.map((entry) => ({
          line: entry.line,
          identity: entry.identity,
          hasPassword: isNonEmptyString(entry.password),
          config: publicConfig({ ...entry.record, id: null }, isNonEmptyString(entry.password))
        })),
        invalid: parsed.invalid,
        duplicates: parsed.duplicates,
        note: 'importing REPLACES every stored proxy with this file; nothing has been written yet'
      };
    },

    /**
     * Applies a TXT import — as a REPLACEMENT of the whole pool.
     *
     * The file is validated first, so a file with one bad line writes NOTHING. Then, in ONE transaction, every stored
     * proxy is deleted and the file's entries are stored in the file's order. The selection is cleared, because it
     * named a record that no longer exists, and every in-memory reservation is released with the records it pointed
     * at. There is no size check: a file is stored whole or not at all.
     */
    importApply(text) {
      guardIdle();
      const existing = records();
      return applyReplacement(parseImportFile(text), existing, 'import');
    },

    /**
     * Replaces the pool from a PASTED list, read in the FORMAT the operator selected.
     *
     * THE SAME REPLACEMENT PATH AS AN IMPORT, deliberately: the pasted list is validated by `parsePastedList` in that
     * one format, then the ONE transaction in `applyReplacement` deletes the stored rows and writes the new ones.
     * Nothing is merged, and a list with one bad line writes NOTHING — including a list that does not match the format
     * it was read in.
     */
    replaceFromText(text, format = DEFAULT_INPUT_FORMAT) {
      guardIdle();
      const existing = records();
      return applyReplacement(parsePastedList(text, { format }), existing, 'paste');
    },

    /**
     * The pasted list, validated WITHOUT writing: what the page shows before it asks to confirm.
     *
     * It states the FORMAT the list was read in, what the replacement would do (`removesAll`) so the confirmation can
     * say it, and every line it cannot use — by number and reason, never by credential.
     */
    replacePreview(text, format = DEFAULT_INPUT_FORMAT) {
      const stored = records().length;
      const parsed = parsePastedList(text, { format });
      return {
        ok: parsed.ok === true,
        error: parsed.error,
        message: parsed.message,
        format: parsed.format ?? null,
        counts: parsed.counts,
        replacement: { stored, incoming: parsed.entries.length, removesAll: true },
        valid: parsed.entries.map((entry) => ({
          line: entry.line,
          identity: entry.identity,
          scheme: entry.record.scheme,
          hasPassword: isNonEmptyString(entry.password)
        })),
        invalid: parsed.invalid,
        duplicates: parsed.duplicates,
        note: 'replacing REMOVES every stored proxy and stores this list; nothing has been written yet'
      };
    },

    /** The TXT export: one line per stored proxy, in the stored order. */
    exportText() {
      return { ok: true, ...buildExport({ records: records() }) };
    },

    /** Every stored address, credential-free — a diagnostic a surface may show. */
    addresses() {
      return records().map((record) => ({ id: record.id, url: toUrl(record), enabled: record.enabled }));
    },

    /** What one session last used. Never a password, and no rotation accounting. */
    usage(sessionId) {
      const id = String(sessionId ?? '');
      const row = db
        .get()
        .prepare('SELECT session_id, proxy_id, used_at FROM proxy_usage WHERE session_id = ?')
        .get(id);
      return row
        ? { sessionId: row.session_id, proxyId: row.proxy_id, usedAt: row.used_at }
        : { sessionId: id, proxyId: null, usedAt: null };
    },


    // ---- ownership: one proxy, one profile ----------------------------------

    /**
     * Reserves one proxy for one profile.
     *
     * Refused (`proxy_reserved`) when another profile holds it right now — the caller is the profile
     * picker or a session choosing its egress, and both must be told rather than silently sharing.
     * Re-claiming with the same owner is idempotent, so a restart does not need a release first.
     */
    claim(proxyId, ownerKey, { sessionId = null, at = new Date().toISOString() } = {}) {
      const record = byId(proxyId);
      if (!record) {
        return { ok: false, error: 'proxy_not_found', message: 'that proxy is not configured' };
      }

      const owner = String(ownerKey ?? 'root') || 'root';
      const held = reservations.get(record.id);
      if (held && held.ownerKey !== owner) {
        return {
          ok: false,
          error: 'proxy_reserved',
          message: `this proxy is in use by ${held.ownerKey === 'root' ? 'the installation root' : held.ownerKey}`,
          reservedBy: held.ownerKey,
          reservedFor: held.sessionId
        };
      }

      reservations.set(record.id, { ownerKey: owner, sessionId, at });
      // The usage row records WHICH proxy a session used, not how many times it changed.
      if (sessionId) {
        db.get()
          .prepare(
            `INSERT INTO proxy_usage (session_id, proxy_id, used_at) VALUES (?, ?, ?)
             ON CONFLICT (session_id) DO UPDATE SET proxy_id = excluded.proxy_id, used_at = excluded.used_at`
          )
          .run(String(sessionId), record.id, at);
      }
      return { ok: true, proxyId: record.id, ownerKey: owner };
    },

    /** Releases one reservation, but only for the profile that holds it. */
    release(proxyId, ownerKey) {
      const key = String(proxyId ?? '');
      const held = reservations.get(key);
      if (!held) return { ok: true, released: null };
      if (held.ownerKey !== String(ownerKey ?? 'root')) {
        return {
          ok: false,
          error: 'proxy_reserved',
          message: 'this proxy is reserved by another profile',
          reservedBy: held.ownerKey
        };
      }
      reservations.delete(key);
      return { ok: true, released: key };
    },

    /** Releases everything one profile holds (a deleted profile, or a shutdown). */
    releaseOwner(ownerKey) {
      const owner = String(ownerKey ?? 'root');
      const released = [];
      for (const [proxyId, held] of [...reservations]) {
        if (held.ownerKey === owner) {
          reservations.delete(proxyId);
          released.push(proxyId);
        }
      }
      return { ok: true, released };
    },

    /** Who holds a proxy right now, or null. */
    ownerOf(proxyId) {
      const held = reservations.get(String(proxyId ?? ''));
      return held ? { proxyId: String(proxyId), ...held } : null;
    },

    /** Every reservation, credential-free. */
    owners() {
      return [...reservations].map(([proxyId, held]) => ({ proxyId, ...held }));
    },

    /**
     * HOW MANY PROXIES COULD BE HANDED OUT RIGHT NOW — a COUNT, never a promise.
     *
     * A proxy is eligible when it is stored, enabled, and reserved by nobody: a reservation means "in use
     * by a live session, or taken by a creation that is still running", so a batch that would need it
     * again must not be told it is free. `exclude` drops ids the caller must not reuse (the egresses a
     * session has already spent).
     *
     * This is the pool the batch reservation and the operator's availability hint are both computed from,
     * so a surface can never say "5 available" while the server would refuse to hand out 5.
     */
    availability({ exclude = [] } = {}) {
      return eligiblePool(exclude).length;
    },

    /** The eligible records themselves, in the module's ONE deterministic order. */
    pool({ exclude = [] } = {}) {
      return eligiblePool(exclude);
    },

    /**
     * RESERVES `count` DISTINCT PROXIES FOR ONE OWNER, ATOMICALLY — or reserves nothing at all.
     *
     * THE WHOLE BATCH IS DECIDED BEFORE ANYTHING IS WRITTEN. Eligibility is computed once, and when the
     * pool is too small the refusal names what was asked for and what exists (`insufficient_proxies`) and
     * leaves every reservation exactly as it was — the one outcome a batch must never produce is "three
     * of the five you asked for". The reservation loop below is synchronous, so no other request can
     * interleave between the availability check and the write: two concurrent creations can never be
     * handed the same proxy.
     *
     * WHICH PROXIES IS A RANDOM DRAW FROM THE ELIGIBLE SET, not the first N in the pool's order. An operator
     * who imports a list sorted by country, by latency or by nothing at all would otherwise have every batch
     * created from one end of it, so the addresses that actually see traffic would be the same few while the
     * rest sat idle — a pattern the sites can see, and one no rule asked for. The draw is over the SAME
     * eligible set the earlier version used (stored, enabled, not reserved by anyone, `exclude` applied), so
     * every eligibility condition is unchanged; only the choice inside it is random, and it is still written in
     * the same synchronous pass — the draw can never hand one proxy to two batches.
     *
     * A batch reservation is held at the OWNER level (`sessionId: null`); each child session claims its
     * own proxy as it is created, which is what turns the owner-level hold into a session-level one.
     *
     * @param {{ ownerKey?: string, count?: number, exclude?: string[], at?: string }} [input]
     */
    reserveBatch({ ownerKey = 'root', count = 1, exclude = [], at = new Date().toISOString() } = {}) {
      const wanted = Math.max(0, Math.trunc(Number(count) || 0));
      const owner = String(ownerKey ?? 'root') || 'root';
      if (wanted === 0) return { ok: true, proxies: [], reserved: 0, ownerKey: owner };

      const eligible = eligiblePool(exclude);
      if (eligible.length < wanted) {
        return {
          ok: false,
          error: 'insufficient_proxies',
          message: `Cannot create ${wanted} session${wanted === 1 ? '' : 's'}. Only ${eligible.length} unique proxy${
            eligible.length === 1 ? ' is' : 'ies are'
          } currently available. Release or add proxies before trying again.`,
          requested: wanted,
          available: eligible.length,
          ownerKey: owner
        };
      }

      const chosen = shuffled(eligible).slice(0, wanted);
      for (const record of chosen) reservations.set(record.id, { ownerKey: owner, sessionId: null, at });
      note('batch-reserved', { ownerKey: owner, count: chosen.length });
      return {
        ok: true,
        proxies: chosen.map((record) => publicConfig(record, isNonEmptyString(record.password))),
        records: chosen,
        reserved: chosen.length,
        ownerKey: owner
      };
    },

    /**
     * Gives a batch back — the rollback path of a creation that could not finish.
     *
     * ONLY THE PROXIES THIS OWNER HOLDS ARE RELEASED, and only while they are still held at the owner
     * level (`sessionId: null`): a proxy a session has since claimed belongs to that session's lifetime
     * and is released by the session itself, never by a batch rollback that happens to know its id.
     */
    releaseBatch(proxyIds = [], ownerKey = 'root') {
      const owner = String(ownerKey ?? 'root');
      const released = [];
      for (const id of Array.isArray(proxyIds) ? proxyIds : []) {
        const key = String(id ?? '');
        const held = reservations.get(key);
        if (!held || held.ownerKey !== owner) continue;
        if (held.sessionId !== null && held.sessionId !== undefined) continue;
        reservations.delete(key);
        released.push(key);
      }
      if (released.length > 0) note('batch-released', { ownerKey: owner, count: released.length });
      return { ok: true, released };
    },

    /**
     * The records a profile may still choose: everything except the proxies other profiles hold — and, when
     * the caller names its SESSION, everything except the proxies ANOTHER SESSION of that same profile holds.
     *
     * A PROFILE IS NOT A SESSION. Two sessions of one profile both pass the profile check, so without the
     * session the pool would let them run out through the same egress at the same time — which is exactly what
     * a portal's per-address rate limit punishes, and what a rotation must never arrange. The reservation
     * already records which session claimed a proxy, so the answer is a lookup and not a second bookkeeping.
     */
    availableFor(ownerKey, { sessionId = null } = {}) {
      const owner = String(ownerKey ?? 'root');
      const mine = typeof sessionId === 'string' && sessionId ? sessionId : null;
      return records().filter((record) => {
        const held = reservations.get(record.id);
        if (!held) return true;
        if (held.ownerKey !== owner) return false;
        if (mine === null) return true;
        return String(held.sessionId ?? '') === mine;
      });
    },

    /**
     * ROTATION — which proxy comes next FOR ONE PROFILE.
     *
     * This is the proxy component's decision, and the only place it is made: the session never picks
     * one, it asks. The order is the module's own (`order`, then id), filtered to what this profile may
     * use: stored, enabled, and not held by ANOTHER profile.
     *
     * `nextFor(owner, current, { exclude })` also SKIPS the ids the caller has already spent. A session
     * that rotates because the portal refused its egress must come out through an egress it has not
     * already been refused on, or the rotation buys nothing — so the caller passes what it has consumed
     * and this walks forward through what is left. `sessionId` makes it skip what ANOTHER SESSION holds as
     * well, so two sessions of one profile never run out through the same egress at the same time. It
     * returns null when nothing is left, and null when there is no OTHER eligible proxy — rotating a
     * single-proxy client to itself would be a rotation that changed nothing, and this module never
     * reports one.
     */
    nextFor(ownerKey, currentId = null, { exclude = [], sessionId = null } = {}) {
      const spent = new Set((Array.isArray(exclude) ? exclude : []).map((id) => String(id)));
      const eligible = this.availableFor(ownerKey, { sessionId }).filter(
        (record) => record.enabled === true && !spent.has(String(record.id))
      );
      if (eligible.length === 0) return null;

      const index = eligible.findIndex((record) => record.id === currentId);
      if (index < 0) return eligible[0];
      if (eligible.length === 1) return null;
      return eligible[(index + 1) % eligible.length];
    },

    /** The non-secret facts about one proxy, as a card shows them. Never a password. */
    describe(id) {
      const record = byId(id);
      return record
        ? { id: record.id, label: record.label, scheme: record.scheme, host: record.host, port: record.port }
        : null;
    },

    /**
     * THE ROW for the operator's clipboard — `host:port:user:pass` — or null.
     *
     * THE ONE ACCESSOR THAT RETURNS A CREDENTIAL, and only in this form: a session's copy control is its only
     * caller (`session.proxyRow()`), and the route that serves that is owner-authenticated and `no-store`.
     * Everything else here — `describe`, `publicConfig`, the list, the owners — stays credential-free, so a
     * snapshot, a log line or a page can never leak a proxy password by asking a reasonable question.
     */
    line(id) {
      const record = byId(id);
      return record ? credentialLine(record) : null;
    },

    /**
     * THE SAME ROW, IN THE URL FORM — `scheme://user:pass@host:port`.
     *
     * The form a payload itself used as its egress (`toLine`), which is what "copy the exact proxy the payload used"
     * means. It carries the credential, so it obeys the SAME narrow contract as `line(id)`: the only caller is a
     * session's appointment-proxy row (`session.appointmentProxyRow()`), served by the owner-authenticated,
     * `no-store` copy route. It is stored with the appointment record at report time, so the address survives the
     * record being edited or removed afterwards.
     */
    lineUrl(id) {
      const record = byId(id);
      return record ? toLine(record) : null;
    }
  };
}
