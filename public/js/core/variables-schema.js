/**
 * SCHEMA → GROUPS — the ONE place that decides how a payload's declared variables become an interface.
 *
 * THE RULE, and it is the whole design: a DIRECT KEY of `schema.variables` is one subject, so it is one
 * modal. `schema.variables.account` — however many fields it holds, however deep the containers inside it
 * go — is the "Account" modal; `visa` is the "Visa" modal. Nothing here names a group, a field or a type
 * the manifest did not write: the payload declares the structure and this module reads it, so a payload
 * that adds `bank` tomorrow renders a Bank modal with no frontend change.
 *
 * A declaration that sits DIRECTLY under `schema.variables` (`schema.variables.email`) has no key of its
 * own to group under, so those declarations share the schema root's own group, titled "Variables". One
 * modal for all of them — never one modal per variable.
 *
 * The module is pure on purpose (no DOM, no API, no store): grouping and the value rules are the parts
 * worth unit-testing in Node, and `pages/profiles.js` only paints what this file returns.
 */

// THE ENUM CONTRACT — an option's `label` is display text, its `value` is the data. One implementation,
// shared with the local server, so this form can never accept something the backend would refuse.
import { displayLabel, matchEnumValue } from './enums.js';
// THE DATETIME CONTRACT — a `datetime` declaration's value is `[{ date, times }]`. The same implementation
// the server validates with, so a value this form writes is a value the backend accepts, and the other way
// round. The WINDOW (no past day, no past time today) comes from the same module, so the form cannot offer a
// day the server would refuse.
import { datetimeWindowProblems, normalizeDatetime } from './datetime.js';

/** The separator a dotted declaration path uses — the backend's own. */
const SEPARATOR = '.';

/** The key the declarations written directly under `schema.variables` are grouped under. */
export const ROOT_KEY = '';

/** The declared types this surface can edit — the same types the runtime accepts. */
const EDITABLE_TYPES = Object.freeze(['string', 'number', 'boolean', 'array', 'object', 'file', 'datetime']);

/** Whether a value is a stored file reference (metadata only; the bytes live in the local store). */
export function isFileReference(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.kind === 'file' &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.stored === 'string' &&
    value.stored.trim().length > 0
  );
}

/** The name one file reference shows, or the empty string. */
export function fileReferenceName(value) {
  return isFileReference(value) ? value.name.trim() : '';
}

/** `emailAddress` → `EmailAddress`, `bank_account` → `Bank account`. Presentation only, never identity. */
export function humanizeKey(key) {
  const text = String(key ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The title of one group.
 *
 * It is the direct key, read as a word. The root group — declarations the manifest wrote directly under
 * `schema.variables` — is titled with the schema key itself, because that is the container it lives in.
 */
export function groupTitle(key) {
  if (!key) return 'Variables';
  return humanizeKey(key);
}

/**
 * The label ONE declaration shows.
 *
 * The manifest's own `label` wins when it wrote one; otherwise the leaf name becomes a word. A path is
 * never invented here: `entry.name` is the key the manifest declared.
 */
export function fieldLabel(entry) {
  const declared = typeof entry?.label === 'string' ? entry.label.trim() : '';
  if (declared) return declared;

  const name =
    typeof entry?.name === 'string' && entry.name
      ? entry.name
      : String(entry?.path ?? '').split(SEPARATOR).pop() ?? '';
  return humanizeKey(name);
}

/**
 * The declared variables as GROUPS — one entry per direct key of `schema.variables`.
 *
 * @param {Array<object>} variables - the flat declaration list the profiles API returns.
 * @returns {Array<{ key: string, title: string, entries: object[] }>} groups in schema order.
 */
export function groupDeclarations(variables) {
  const list = Array.isArray(variables) ? variables : [];
  const groups = new Map();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;

    const path = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!path) continue;

    // THE DIRECT KEY: the first segment of the path. `account.email` belongs to `account`, and
    // `account.billing.card` belongs to it too, because `account` is the direct key of the schema object.
    const segments = path.split(SEPARATOR);
    const key = segments.length > 1 ? segments[0] : ROOT_KEY;

    if (!groups.has(key)) groups.set(key, { key, title: groupTitle(key), entries: [] });
    groups.get(key).entries.push(entry);
  }

  return [...groups.values()];
}

/**
 * Converts what one field submits into the value the declaration takes.
 *
 * Deliberate, per type, and in the SAME order as the backend's own coercion: a blank optional field is
 * SKIPPED (an untouched field is not an overwrite — `Clear` is how a value is removed), a blank required
 * field is a validation failure, an enum is one of its own options, and anything that cannot be a value of
 * the declared type is refused with a sentence rather than coerced into something else.
 *
 * The backend validates the result again; this is the fast, local answer that keeps a bad value from
 * travelling at all.
 *
 * A DATETIME declaration is the one type whose EMPTY answer is a value: `[]` says "no day selected" and is
 * written as such (refused only when the declaration is `required`), because an empty set of days is a real
 * answer rather than an untouched field. Its days must also sit inside the WINDOW the contract defines —
 * today or later, and on today no time the clock has passed — which is the same rule the server applies.
 *
 * @param {object} entry - one declaration (`path`, `name`, `type`, `required`, `options`, `editable`).
 * @param {unknown} raw - what the control produced.
 * @param {() => Date} [now] - the clock the window is judged by (injectable, so a test never waits for one).
 * @returns {{ value?: unknown, blank?: true, error?: string }}
 */
export function normalizeValue(entry, raw, now = () => new Date()) {
  const type = String(entry?.type ?? '');

  if (entry?.editable === false || !EDITABLE_TYPES.includes(type)) {
    return { error: `This ${type || 'declared'} variable cannot be edited here.` };
  }

  const options = Array.isArray(entry?.options) ? entry.options : [];
  const blank = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');

  if (blank) {
    return entry?.required === true ? { error: 'A value is required.' } : { blank: true };
  }

  // A file value is the reference the server stored, never the browser's File object and never a
  // path typed as text. The upload itself happens before this value is written.
  if (type === 'file') {
    return isFileReference(raw) ? { value: raw } : { error: 'Choose a file to upload.' };
  }

  // An enum is one of the values the manifest listed — never free text, and never a coercion. The
  // option's WHOLE `value` is what travels: an object-valued selection stays that exact object.
  if (options.length) {
    const value = matchEnumValue(options, raw);
    if (value !== undefined) return { value };
    const described = options.map((option) => option?.label || displayLabel(option?.value)).filter(Boolean).join(', ');
    return { error: `Choose one of: ${described}.` };
  }

  // A DATETIME declaration is a LIST OF DAYS, each with its own times — the shape `BlsSlot.plan()` reads.
  // It is normalized by the shared contract, so this form writes exactly what the server would store, and
  // an empty list is a VALUE here (the operator selected nothing), never a skip: a `required` declaration
  // needs at least one day, an optional one accepts the empty list as the answer.
  if (type === 'datetime') {
    const normalized = normalizeDatetime(raw);
    if (normalized.ok !== true) return { error: normalized.message };
    if (normalized.value.length === 0 && entry?.required === true) return { error: 'A value is required.' };
    // THE SAME WINDOW THE SERVER ENFORCES, judged by the clock at the moment of SAVING (the picker already
    // refuses a past day and a passed time, so this is the second, independent answer — not a decoration).
    const window = datetimeWindowProblems(normalized.value, now);
    if (window.ok !== true) return { error: window.message };
    return { value: normalized.value };
  }

  if (type === 'number') {
    const number = typeof raw === 'number' ? raw : Number(String(raw).trim());
    return Number.isFinite(number) ? { value: number } : { error: 'This variable needs a number.' };
  }

  if (type === 'boolean') {
    if (typeof raw === 'boolean') return { value: raw };
    const text = String(raw).toLowerCase();
    if (text === 'true') return { value: true };
    if (text === 'false') return { value: false };
    return { error: 'This variable needs true or false.' };
  }

  if (type === 'array' || type === 'object') {
    let parsed = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return {
          error: type === 'array' ? 'This variable needs a JSON list.' : 'This variable needs a JSON object.'
        };
      }
    }
    const shapeOk =
      type === 'array' ? Array.isArray(parsed) : parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    return shapeOk
      ? { value: parsed }
      : { error: type === 'array' ? 'This variable needs a JSON list.' : 'This variable needs a JSON object.' };
  }

  if (typeof raw === 'string') return { value: raw };
  if (typeof raw === 'number' || typeof raw === 'boolean') return { value: String(raw) };
  return { error: 'This variable needs text.' };
}
