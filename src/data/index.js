/**
 * Payload client data — the resolver behind the `IFY[path].get()` facade, plus the operator's
 * management half.
 *
 * THE CONTRACT, in one place (identical to the retired `client/sw/data.js`)
 *   1. A path is resolved against the ACTIVE VERIFIED MANIFEST, by OWN properties only: the first
 *      segment must be a top-level key of that manifest, and every later segment an own property
 *      of the value before it. No aliases, no shorthand, no fuzzy matching, no fallback, no
 *      prototype traversal.
 *   2. `schema.variables` is the ONE section the contract defines as CLIENT VALUES. Every other
 *      section — `id`, `version`, `engine`, `pages`, `schema`, `schema.events` — is manifest
 *      METADATA, so asking for one is `unsupported_data_path`, never a schema object pretending
 *      to be data.
 *   3. Values are read from the single stored `data` root at the SAME nested path as the
 *      declaration (`data.schema.variables.account.email`). In the local client that root is one
 *      SQLite row (`client_data`) instead of the extension's `chrome.storage.local.data`.
 *   4. A value is validated against its own declaration (`type`, `required`, `enum`) with NO
 *      coercion, and a value that fails is reported as `data_invalid` WITHOUT the value appearing
 *      anywhere: these are a client's own details, and a rejected value quoted in an error is a
 *      value in a log. An option's own `value` is ALWAYS storable, whatever the declared `type`
 *      says — the manifest wrote it, so it is the manifest's contradiction and not the operator's
 *      write to lose — and every other value is FREE-FORM: only its top-level type is compared,
 *      nothing inside an object or an array is inspected, and what is stored is what is delivered.
 *      A `type: "file"` value is a metadata REFERENCE; its bytes live under
 *      `data/media/files/<profile-id>/`, and a read resolves the reference to an absolute path.
 *   5. THE ONE TYPE WHOSE SHAPE IS INSPECTED IS `datetime`, because its shape IS its contract: a list
 *      of `{ date, times }`, each date a real calendar day and each time a 24-hour `HH:MM`. It is
 *      normalized ON WRITE (sorted, de-duplicated) and delivered in that canonical form, so the payload
 *      is handed the exact value the panel shows — and the panel's own normalization is not trusted.
 *
 *
 *   6. AN UNPOPULATED DECLARATION IS NOT AN ERROR — IT IS AN EMPTY VALUE OF ITS OWN TYPE. A read of a
 *      declared value nobody has written answers with `EMPTY_VALUES`' value for that declaration's `type`
 *      (`""`, `0`, `false`, `[]`, `{}`, or an empty list of days for `datetime`). `required` is NOT
 *      consulted: whether a value may be absent is the PAYLOAD's question, and the interface's job is to
 *      hand over a correctly typed value either way. The answer is COMPUTED from the declaration and
 *      thrown away with the response — the read path still writes nothing, and no parent object is
 *      created. Two things have no empty value and keep refusing with `data_missing`: a `file`, whose
 *      value is a reference to bytes that would not exist, and a path naming a GROUP of declarations.
 *
 * WHAT THIS MODULE NEVER DOES: write outside a declared value, repair or coerce a STORED value, fabricate
 * a stored value, put an empty value into storage, or read anything but the `data` root.
 */

import { createAuthorizer, SESSION_LIFECYCLE } from '../authorize.js';
import * as db from '../sqlite/index.js';
import { isFileReference } from '../media/files.js';
// THE ENUM CONTRACT has ONE implementation, shared with the panel (`public/js/core/enums.js`): an
// option's `value` is the selected data, and `under` is matching metadata that never enters a value.
import { enumOptions, sameValue } from '../../public/js/core/enums.js';
// THE DATETIME CONTRACT has ONE implementation too (`public/js/core/datetime.js`): a `datetime` value is
// `[{ date, times }]` — real calendar days, 24-hour times, sorted and de-duplicated. The server validates
// with it AND stores what it returns, so a value the panel wrote and a value this layer accepts can never
// be two different shapes. Its WINDOW (no day in the past, no time the clock has passed today) is judged
// HERE, against THIS machine's clock at the moment of the request — never against anything the browser said.
import { canonicalDateTime, datetimeWindowProblems, normalizeDatetime } from '../../public/js/core/datetime.js';


/** The one root key the contract stores client values under. */
export const DATA_ROOT = 'data';

/** The one manifest section whose semantics are CLIENT VALUES. */
export const DATA_SECTION = Object.freeze(['schema', 'variables']);

/** Structured outcomes. Lowercase, like every other controller. */
export const DATA_ERRORS = Object.freeze({
  invalid_path: 'invalid_manifest_path',
  unsupported_path: 'unsupported_data_path',
  // KEPT for the surfaces that report an unopened store (the HTTP status map). A READ no longer produces
  // it: a store holding nothing is a declared value nobody has populated, so it answers with the
  // declaration's empty value instead (see EMPTY_VALUES).
  not_initialized: 'data_not_initialized',
  missing: 'data_missing',
  invalid: 'data_invalid',
  unauthorized: 'unauthorized',
  payload_unavailable: 'payload_unavailable',
  storage_failed: 'storage_failed'
});

/** Bounds, so a page cannot ask for an unbounded walk. */
export const PATH_LIMITS = Object.freeze({ maxLength: 256, maxSegments: 12, maxSegment: 64 });

/** Names that would let a caller walk into JavaScript machinery instead of data. */
const FORBIDDEN_SEGMENTS = Object.freeze(['__proto__', 'prototype', 'constructor']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isArrayIndex = (segment) => /^(0|[1-9][0-9]*)$/.test(segment);
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * The local storage adapter for the one `data` root — the counterpart of the extension's
 * `chrome.storage.local` access. It reads and writes exactly ONE key.
 */
export const clientDataStore = {
  get(key, fallback = null) {
    const row = db.get().prepare('SELECT value FROM client_data WHERE key = ?').get(key);
    if (!row) return fallback;
    return db.readJson(row.value, fallback);
  },
  set(key, value) {
    db.get()
      .prepare(
        `INSERT INTO client_data (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, db.writeJson(value), new Date().toISOString());
    return value;
  },
  remove(key) {
    db.get().prepare('DELETE FROM client_data WHERE key = ?').run(key);
  }
};

/**
 * The PER-SESSION override of declared values, at the same manifest path the profile root uses.
 *
 * This is a LOCAL ADDITION, not part of the extension's contract: the extension has one data root
 * because it has one browser. The local client can run several sessions at once — two accounts, two
 * mailboxes, two sets of variables — so a session may override a declared value for itself. A session
 * that overrides nothing reads exactly what the extension would read, which is why this table is empty
 * until a user names a session.
 */
export const sessionVariableStore = {
  list(sessionId) {
    return db
      .get()
      .prepare('SELECT path, value, updated_at FROM session_variables WHERE session_id = ? ORDER BY path ASC')
      .all(String(sessionId ?? ''))
      .map((row) => ({ path: row.path, value: db.readJson(row.value, null), updatedAt: row.updated_at }));
  },

  get(sessionId, path) {
    const row = db
      .get()
      .prepare('SELECT value FROM session_variables WHERE session_id = ? AND path = ?')
      .get(String(sessionId ?? ''), String(path ?? ''));
    return row ? { present: true, value: db.readJson(row.value, null) } : { present: false, value: undefined };
  },

  set(sessionId, path, value) {
    db.get()
      .prepare(
        `INSERT INTO session_variables (session_id, path, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id, path) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(String(sessionId ?? ''), String(path ?? ''), db.writeJson(value), new Date().toISOString());
    return value;
  },

  remove(sessionId, path) {
    db.get()
      .prepare('DELETE FROM session_variables WHERE session_id = ? AND path = ?')
      .run(String(sessionId ?? ''), String(path ?? ''));
  },

  clear(sessionId) {
    const result = db.get().prepare('DELETE FROM session_variables WHERE session_id = ?').run(String(sessionId ?? ''));
    return Number(result?.changes ?? 0);
  }
};

/**
 * Parses a dotted data path into its segments, or a structured refusal.
 *
 * A path is a `.`-joined list of plain segments. Anything else — an empty segment, a forbidden
 * name, a character a declaration key cannot contain — is refused rather than normalised.
 */
export function parseDataPath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return refusal(DATA_ERRORS.invalid_path, 'a data path is required');
  }

  const text = value.trim();
  if (text.length > PATH_LIMITS.maxLength) {
    return refusal(DATA_ERRORS.invalid_path, `a data path may not exceed ${PATH_LIMITS.maxLength} characters`);
  }

  const segments = text.split('.');
  if (segments.length > PATH_LIMITS.maxSegments) {
    return refusal(DATA_ERRORS.invalid_path, `a data path may not exceed ${PATH_LIMITS.maxSegments} segments`);
  }

  for (const segment of segments) {
    if (segment.length === 0) {
      return refusal(DATA_ERRORS.invalid_path, 'a data path may not contain an empty segment');
    }
    if (segment.length > PATH_LIMITS.maxSegment) {
      return refusal(
        DATA_ERRORS.invalid_path,
        `a path segment may not exceed ${PATH_LIMITS.maxSegment} characters`
      );
    }
    if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
      return refusal(DATA_ERRORS.invalid_path, `"${segment}" is not a valid path segment`);
    }
    if (FORBIDDEN_SEGMENTS.includes(segment)) {
      return refusal(DATA_ERRORS.invalid_path, `"${segment}" is not a traversable path segment`);
    }
  }

  return { ok: true, path: segments.join('.'), segments };
}

/**
 * Walks the manifest by OWN properties, exactly as the path was written.
 *
 * Objects are traversed by own key; arrays only by a canonical in-range index; primitives are
 * never traversed at all. `hasOwnProperty` is the only lookup, so an inherited name is a miss even
 * when it would read as a value.
 */
export function resolveManifestPath(manifest, segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return refusal(DATA_ERRORS.invalid_path, 'a data path needs at least one segment');
  }
  if (manifest === null || manifest === undefined) {
    return refusal(DATA_ERRORS.payload_unavailable, 'no verified manifest is available');
  }

  let current = manifest;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];

    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) {
        return refusal(DATA_ERRORS.invalid_path, `"${segment}" is not an index into an array`);
      }
      const at = Number(segment);
      if (at >= current.length) {
        return refusal(DATA_ERRORS.invalid_path, `the manifest has no item at index ${segment}`);
      }
      current = current[at];
      continue;
    }

    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      const where = index === 0 ? 'the manifest' : `"${segments.slice(0, index).join('.')}"`;
      return refusal(DATA_ERRORS.invalid_path, `${where} declares no "${segment}"`);
    }
    current = current[segment];
  }

  return { ok: true, value: current };
}

/** Whether a resolved path has RUNTIME-VALUE semantics. Only the declared section does. */
export function isDataBearing(segments) {
  if (!Array.isArray(segments) || segments.length < DATA_SECTION.length) return false;
  return DATA_SECTION.every((segment, index) => segments[index] === segment);
}

/**
 * Strict type test, mirrored from the client's own data contract. No coercion: `"25"` is not
 * `25`, `"true"` is not `true`, and `NaN`/`Infinity` are not numbers.
 */
export function isDeclaredType(value, type) {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'file':
      return isFileReference(value);
    case 'datetime':
      // The canonical list of days: real calendar dates, 24-hour times, nothing else. The test is the
      // contract's own (`normalizeDatetime`), so a value that passes here is a value the payload can read.
      return normalizeDatetime(value).ok === true;
    default:
      return false;
  }
}


/**
 * THE EMPTY VALUE OF A DECLARED TYPE — the ONE mapping, and the answer a declared-but-unpopulated
 * variable reads as.
 *
 * THE CONTRACT: asking for a declared variable nobody has written is not an error. The interface answers
 * with the value the declaration's own `type` says an absence looks like, so a payload's `IFY.variables.get`
 * always resolves with the shape it expects instead of rejecting: text is `""`, a number is `0`, a flag is
 * `false`, a list is `[]`, a structured value is `{}`, and a `datetime` is an empty LIST OF DAYS — the
 * canonical shape `public/js/core/datetime.js` defines (never `null`, never a missing key, never a
 * timestamps). Nothing here is a manifest field: this is the INTERFACE's reading of a declared type, and no
 * payload changes for it.
 *
 * IT IS NOT A DEFAULT AND IT IS NOT A WRITE. The value is computed from the declaration, returned once and
 * thrown away: nothing is stored, nothing is repaired, and no parent object is created, so a getter call
 * leaves the database exactly as it found it.
 *
 * TWO CASES HAVE NO EMPTY VALUE ON PURPOSE, and both keep the existing `data_missing` refusal:
 *   - `file`: a file value is a POINTER to bytes this machine holds. An empty one would name a file that
 *     does not exist, and `IFY.dom.upload` would be handed a path to nothing. Absence is the honest answer.
 *   - a path naming a GROUP of declarations (or a declared type this client does not define): there is no
 *     value shape to answer with, and inventing one would be inventing the schema.
 *
 * `integer` is not a type this client's {@link isDeclaredType} accepts, and no shipped manifest declares
 * one, but the contract defines an empty value for it all the same, so a manifest that writes one reads as
 * `0` rather than being refused.
 *
 * `required` IS NOT READ HERE, and that is the point of the mapping: a `required: true` and a
 * `required: false` variable both answer with the same correctly typed empty value, because whether a
 * value MAY be absent is the payload's decision and not this interface's.
 */
export const EMPTY_VALUES = Object.freeze({
  string: '',
  number: 0,
  integer: 0,
  boolean: false,
  array: [],
  object: {},
  datetime: []
});

/**
 * The empty value of one declared `type`, or `undefined` when the type has none (see {@link EMPTY_VALUES}).
 *
 * A fresh copy is handed out for the container types, so a caller that mutates what it was given cannot
 * change the mapping for the next reader.
 */
export function emptyValueFor(type) {
  const name = typeof type === 'string' ? type.trim() : '';
  if (!Object.prototype.hasOwnProperty.call(EMPTY_VALUES, name)) return undefined;
  const empty = EMPTY_VALUES[name];
  return Array.isArray(empty) || isPlainObject(empty) ? structuredClone(empty) : empty;
}

/** How a rejected value is described WITHOUT being quoted. */
function describeValue(value) {
  if (Array.isArray(value)) return 'an array';
  if (value === null) return 'null';
  return `a ${typeof value}`;
}

/**
 * THE VALUE THAT IS STORED — what a declaration's type says the value must BE once written.
 *
 * For every type but one this is the value itself: only the TOP-LEVEL type is the manifest's business, so
 * nothing inside an object or an array is rewritten. A `datetime` is the exception ON PURPOSE — its whole
 * contract is the canonical form (sorted, de-duplicated, `HH:MM`), and the payload downstream reads exactly
 * that shape. The server therefore normalizes again instead of trusting the caller, and the database only
 * ever holds the canonical form; a value that cannot be normalized is left for validation to refuse.
 *
 * A declaration's own option `value` is never rewritten: `canonicalDateTime` hands back anything it cannot
 * normalize untouched, and the enum rule above accepts the manifest's own value as written.
 */
export function canonicalValue(declared, value) {
  if (!isPlainObject(declared)) return value;
  if (String(declared.type) !== 'datetime') return value;
  return canonicalDateTime(value);
}

const isPresent = (source, name) =>
  isPlainObject(source) &&
  Object.prototype.hasOwnProperty.call(source, name) &&
  source[name] !== null &&
  source[name] !== undefined;

/**
 * True when a declaration node is a VALUE declaration: its own `type` NAMES a declared type.
 *
 * The test is `typeof node.type === 'string'` — the VALUE of the property — not the mere PRESENCE
 * of a `type` property. A CONTAINER that declares a field called `type`
 * (`visa: { phase: …, type: … }`) has an own `type` property whose value is that field's own
 * DECLARATION object, so it is walked as a container and its children are validated at their own
 * paths.
 */
export function isValueDeclaration(node) {
  return isPlainObject(node) && typeof node.type === 'string' && node.type.trim() !== '';
}

/**
 * Validates populated values against their declarations, RECURSIVELY.
 *
 * The rules this client's data contract defines: a required value must be present, a value must
 * satisfy its declared `type`, and `enum` restricts a value to the listed option VALUES. An option's
 * `value` is the selected data itself — primitive or object — and it is compared structurally and
 * exactly, so an object-valued selection is the WHOLE object the manifest declared, never an inner
 * field of it. A legacy bare entry (`"enum": ["A", "B"]`) still lists raw values, and on an `array`
 * declaration it still lists the allowed ITEM values. Nothing is coerced, defaulted or repaired.
 * An error names the variable and the reason and NEVER the value.
 */
export function validateValues(declared, values, prefix = '') {
  const errors = [];
  if (!isPlainObject(declared)) return { ok: true, errors };

  for (const [name, spec] of Object.entries(declared)) {
    const where = prefix ? `${prefix}.${name}` : name;
    const isValue = isValueDeclaration(spec);
    // An own `type` that is neither a type name nor a declaration object is an unusable
    // declaration: it cannot be checked as a value, and it declares no children to walk either.
    const unusable =
      !isValue &&
      isPlainObject(spec) &&
      Object.prototype.hasOwnProperty.call(spec, 'type') &&
      !isPlainObject(spec.type);

    if (!isPresent(values, name)) {
      if (isValue) {
        if (spec.required === true) errors.push(`${where} is required but has no value`);
        continue;
      }
      if (unusable) errors.push(`${where} has no declared type`);
      else errors.push(...validateValues(spec, {}, where).errors);
      continue;
    }

    const stored = values[name];

    if (!isPlainObject(spec)) {
      // A declaration that is neither a value nor a container cannot be checked, and guessing a
      // rule for it would be inventing the schema.
      errors.push(`${where} has no declared shape`);
      continue;
    }

    if (unusable) {
      errors.push(`${where} has no declared type`);
      continue;
    }

    if (!isValue) {
      // A CONTAINER: its own declarations are walked, so a group that declares a field named
      // `type` is validated exactly like any other group.
      if (!isPlainObject(stored)) {
        errors.push(`${where} must be an object, and ${describeValue(stored)} is not`);
        continue;
      }
      errors.push(...validateValues(spec, stored, where).errors);
      continue;
    }

    const type = spec.type;
    const options = enumOptions(spec);

    // THE MANIFEST'S OWN OPTION VALUES ARE AUTHORITATIVE. A value that IS one of them is storable whatever
    // the declared `type` says: refusing it would be refusing the very value the manifest wrote, and a
    // `"type": "string"` declaration beside an object option is a contradiction for the manifest to own, not
    // a write for the operator to lose. Membership is structural and exact, so the option's WHOLE value
    // travels — object, array or primitive — and is never reduced, relabelled or stringified on the way in.
    if (options.some((option) => sameValue(option.value, stored))) continue;

    // EVERY OTHER VALUE IS FREE-FORM: only its TOP-LEVEL type has to match the declaration. Nothing inside
    // an object or an array is inspected — `type: "object"` states a shape, not a content — so any value the
    // declaration's type allows can be stored, and delivery hands back exactly the bytes that were stored.
    //
    // A DATETIME is the ONE EXCEPTION, because its shape IS its contract: a list of days, each a `date` and
    // its `times`. The problems are therefore per day rather than one sentence, and `required` means AT LEAST
    // ONE DAY — a day with no times is a whole day and satisfies it.
    if (type === 'datetime') {
      const normalized = normalizeDatetime(stored);
      if (normalized.ok !== true) {
        for (const problem of normalized.problems) errors.push(`${where} ${problem}`);
        continue;
      }
      if (normalized.value.length === 0 && spec.required === true) {
        errors.push(`${where} is required but has no value`);
      }
      continue;
    }

    if (!isDeclaredType(stored, type)) {
      errors.push(`${where} must be ${type}, and ${describeValue(stored)} is not`);
      continue;
    }

    if (options.length === 0 || type === 'file') continue;

    // A legacy BARE enumeration on an `array` declaration still lists the allowed ITEM values (the rule
    // this client has always applied to that shape), so an existing manifest keeps its exact meaning.
    // Declared options (`{ label, value }`) always describe the WHOLE selected value.
    if (type === 'array' && options.every((option) => option.bare === true)) {
      const at = stored.findIndex((item) => !options.some((option) => sameValue(option.value, item)));
      if (at !== -1) errors.push(`${where}[${at}] is not an allowed item value`);
      continue;
    }

    if (!options.some((option) => sameValue(option.value, stored))) {
      errors.push(`${where} is not an allowed value`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Reads a nested path from the stored root by OWN properties, and says whether the property was
 * there at all. `present: false` is the honest answer for "not populated": nothing is invented.
 */
export function readNested(root, segments) {
  if (!isPlainObject(root)) return { present: false, value: undefined };
  let current = root;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return { present: false, value: undefined };
    }
    current = current[segment];
    if (index < segments.length - 1 && !isPlainObject(current)) {
      return { present: false, value: undefined };
    }
  }

  return { present: true, value: current };
}

/**
 * The client-data controller.
 *
 * It answers ONE question for the runtime: "may THIS context read THIS path, and what is the
 * value?" Every input is either AUTHORITATIVE (the manifest from the payload gate, the sender's
 * tab/frame, the session record, the account snapshot) or CLAIMED and therefore cross-checked (the
 * page's own execution id, page id and payload version). Nothing claimed is trusted on its own.
 *
 * The authorization half is the SHARED rule (`../authorize.js`), built with the OWNER lifecycle:
 * the facade belongs to the DOCUMENT, so a run that has finished still serves declared reads while
 * the page is open — and the request must name that run's own execution id.
 */
export function createDataController({
  payloads,
  storage = clientDataStore,
  sessionVariables = sessionVariableStore,
  auth = null,
  sessions = null,
  files = null,
  profileId = null,
  now = () => new Date(),
  log = () => {}
} = {}) {
  if (!payloads || typeof payloads.active !== 'function') {
    throw new Error('the data controller needs the payload pipeline');
  }
  if (!storage || typeof storage.get !== 'function') {
    throw new Error('the data controller needs a storage adapter');
  }

  const iso = () => now().toISOString();
  const problems = [];
  const note = (step, detail) => {
    const entry = { step, detail: detail === undefined ? null : String(detail).slice(0, 160), at: iso() };
    problems.push(entry);
    if (problems.length > 20) problems.shift();
    // The sink may be a scoped logger or a plain function; both are accepted, and neither may break a
    // refusal that is already decided. The DETAIL goes with the step, because "rejected" alone says
    // nothing about WHAT was refused — the path is the one fact an operator needs from this line.
    if (typeof log?.problem === 'function') log.problem('data', { step, detail: entry.detail });
    else if (typeof log === 'function') log(step, detail);
  };

  const { authorize } = createAuthorizer({ sessions, auth, now, log, note, lifecycle: SESSION_LIFECYCLE.any });

  /**
   * The LOCAL automation session that owns the frame this request came from, or null.
   *
   * It is NOT the contract's per-run `SESS-*` id: it is the long-lived local session (the browser
   * context the user created), and it is what a per-session override is keyed by. The coordinator
   * answers from its live registry, so a frame that belongs to no session has no override — which is
   * the honest answer, not a fallback to somebody else's values.
   */
  function localSessionId(context) {
    if (typeof sessions?.localSessionFor !== 'function') return null;
    let answer = null;
    try {
      answer = sessions.localSessionFor({
        tabId: Number.isInteger(context?.tabId) ? context.tabId : null,
        frameId: Number.isInteger(context?.frameId) ? context.frameId : 0
      });
    } catch {
      return null;
    }
    if (typeof answer === 'string' && answer) return answer;
    if (answer && typeof answer.id === 'string' && answer.id) return answer.id;
    return null;
  }

  /**
   * One per-session override, at the exact path the read asked for — or `present: false`.
   *
   * A storage failure is REPORTED, never papered over: serving the profile value when the session
   * meant to override it would be answering a different question.
   */
  function readOverride(path, context) {
    const sessionId = localSessionId(context);
    if (!sessionId || !sessionVariables || typeof sessionVariables.get !== 'function') {
      return { ok: true, present: false, sessionId: null, value: undefined };
    }
    try {
      const found = sessionVariables.get(sessionId, path);
      return {
        ok: true,
        present: found?.present === true,
        sessionId,
        value: found?.value === undefined ? undefined : found.value
      };
    } catch (error) {
      note('session_storage', error?.message ?? error);
      return { ok: false, error: DATA_ERRORS.storage_failed };
    }
  }

  /** The ACTIVE VERIFIED manifest, or a structured refusal. */
  const activeManifest = () => {
    const active = payloads.active();
    if (active.ok !== true) {
      return {
        ok: false,
        error: DATA_ERRORS.payload_unavailable,
        message: active.message ?? 'the active payload is not available',
        blocked: active.blocked ?? active.error ?? null
      };
    }
    if (!isPlainObject(active.record?.manifest)) {
      return { ok: false, error: DATA_ERRORS.payload_unavailable, message: 'the active payload has no manifest' };
    }
    return { ok: true, active };
  };

  /**
   * Resolves one path for one context. Never throws: every outcome is a structured answer, so a
   * caller always learns WHY a read did not happen.
   *
   * `bytes: true` is the PAYLOAD lane: a file declaration's value then carries its `dataUrl`, because a
   * script in the page cannot open a local path. The panel's reads leave it off and get the reference and
   * its path, which is what a name and a preview need.
   */
  async function get({ path, context = {}, bytes = false } = {}) {
    const parsed = parseDataPath(path);
    if (parsed.ok !== true) return { ...parsed, at: iso() };

    const allowed = await authorize(context);
    if (allowed.ok !== true) return { ...allowed, path: parsed.path, at: iso() };

    const resolvedActive = activeManifest();
    if (resolvedActive.ok !== true) return { ...resolvedActive, path: parsed.path, at: iso() };
    const { active } = resolvedActive;
    const manifest = active.record.manifest;

    // A claim about WHICH payload the caller runs is checked against the active one.
    if (typeof context.payloadId === 'string' && context.payloadId && context.payloadId !== active.id) {
      return refusal(DATA_ERRORS.unauthorized, 'the request names another payload', {
        path: parsed.path,
        reason: 'payload_mismatch',
        at: iso()
      });
    }
    if (
      typeof context.payloadVersion === 'string' &&
      context.payloadVersion &&
      context.payloadVersion !== active.version
    ) {
      return refusal(DATA_ERRORS.unauthorized, 'the request names another payload version', {
        path: parsed.path,
        reason: 'payload_mismatch',
        at: iso()
      });
    }

    const resolved = resolveManifestPath(manifest, parsed.segments);
    if (resolved.ok !== true) return { ...resolved, path: parsed.path, at: iso() };

    if (isDataBearing(parsed.segments) !== true) {
      return refusal(
        DATA_ERRORS.unsupported_path,
        `"${parsed.path}" is manifest metadata, not client data: only ${DATA_SECTION.join('.')} carries runtime values`,
        { path: parsed.path, at: iso() }
      );
    }

    const override = readOverride(parsed.path, context);
    if (override.ok !== true) {
      return refusal(DATA_ERRORS.storage_failed, 'the session data could not be read', {
        path: parsed.path,
        at: iso()
      });
    }

    let value;
    let source = 'profile';
    // A DECLARED VALUE NOBODY HAS POPULATED IS NOT AN ERROR (see EMPTY_VALUES): the read carries on to the
    // DECLARATION, which is the only thing that knows what an absence of THIS variable looks like. "No data
    // root at all" is the same state as "this one value is unset" — an unopened store is not a different
    // question from an unwritten value, so it takes the same answer.
    let empty = false;

    if (override.present === true) {
      // The SESSION's own value wins, at the same path and under the same validation. A session that
      // stored `null` has no value there, exactly as the profile root treats it.
      if (override.value === null || override.value === undefined) {
        empty = true;
        source = 'session';
      } else {
        value = override.value;
        source = 'session';
      }
    } else {
      let stored;
      try {
        stored = storage.get(DATA_ROOT, null);
      } catch (error) {
        note('storage', error?.message ?? error);
        return refusal(DATA_ERRORS.storage_failed, 'the stored data could not be read', {
          path: parsed.path,
          at: iso()
        });
      }

      const found = isPlainObject(stored)
        ? readNested(stored, parsed.segments)
        : { present: false, value: undefined };
      // A stored `null` means "no value": this client's own data contract treats null and absent alike.
      if (found.present !== true || found.value === null) empty = true;
      else value = found.value;
    }

    // Validated against its OWN declaration: the manifest declares the structure, the stored value
    // is the value, and a value that does not satisfy its declaration is reported — never coerced,
    // never repaired, and never quoted.
    const declared = resolved.value;
    const leaf = parsed.segments[parsed.segments.length - 1];

    // THE DECLARATION ANSWERS, NOT THE STORE. The empty value is read off the declaration's own `type` and is
    // deliberately NOT validated against the rest of it: `required` (whether an absence is acceptable), an
    // `enum` (a list of CHOICES, none of which is "nothing") and a declaration that contradicts itself are all
    // the payload's business, and enforcing any of them here would refuse the very variable this rule is
    // about. A path naming no VALUE declaration (a group) has no value to invent, and neither has a type with
    // no empty value (a `file`) — both keep the honest `data_missing`.
    if (empty === true) {
      const fallback = isValueDeclaration(declared) ? emptyValueFor(declared.type) : undefined;
      if (fallback === undefined) {
        return refusal(DATA_ERRORS.missing, `"${parsed.path}" has not been populated`, {
          path: parsed.path,
          source,
          at: iso()
        });
      }

      // NOTHING IS WRITTEN: `empty: true` says the answer came from the DECLARATION, so a caller (and a test)
      // can tell it from a stored value. A `datetime` still arrives in its canonical form (`canonicalValue`).
      return {
        ok: true,
        path: parsed.path,
        value: canonicalValue(declared, fallback),
        source,
        empty: true,
        at: iso()
      };
    }
    const verdict = isValueDeclaration(declared)
      ? validateValues({ [leaf]: declared }, { [leaf]: value })
      : validateValues(declared, value);

    if (verdict.ok !== true) {
      note('invalid', parsed.path);
      return refusal(DATA_ERRORS.invalid, `"${parsed.path}" does not satisfy its declaration`, {
        path: parsed.path,
        problems: verdict.errors,
        at: iso()
      });
    }

    // A `datetime` is DELIVERED in its canonical form — sorted, de-duplicated, `HH:MM` — so a payload is
    // handed the shape `BlsSlot.plan()` reads even when a row was written before that rule existed. Every
    // other declaration delivers exactly the bytes that were stored.
    if (isValueDeclaration(declared) && declared.type === 'datetime') value = canonicalDateTime(value);

    // A FILE declaration is the one value whose contents are not in the data document. The stored
    // reference is metadata; a payload needs the actual file, so the path is resolved HERE, against
    // the CURRENT profile directory, and a file that disappeared is reported as missing rather than
    // handed to the browser as an unusable path. The PAYLOAD also asks for the bytes (`bytes`), which
    // arrive as a `dataUrl`: the script turns them into the Blob/File its upload needs.
    if (isValueDeclaration(declared) && declared.type === 'file' && typeof files?.resolveFile === 'function') {
      const resolvedFile = files.resolveFile(profileId, value, { bytes: bytes === true });
      if (resolvedFile.ok !== true) {
        note('file', resolvedFile.error ?? 'file_missing');
        return refusal(
          DATA_ERRORS.missing,
          `"${parsed.path}" file is ${resolvedFile.error === 'file_too_large' ? 'larger than a payload can carry' : 'no longer stored'}`,
          {
            path: parsed.path,
            reason: resolvedFile.error ?? 'file_missing',
            ...(resolvedFile.size !== undefined ? { size: resolvedFile.size } : {}),
            ...(resolvedFile.limit !== undefined ? { limit: resolvedFile.limit } : {}),
            at: iso()
          }
        );
      }
      value = resolvedFile.file;
    }

    return { ok: true, path: parsed.path, value, source, at: iso() };
  }

  /**
   * Resolves a DECLARED, data-bearing VALUE path against the ACTIVE VERIFIED manifest.
   *
   * The write paths share this, so a write and a read can never disagree about what a path means:
   * same parser, same own-property walk, same "metadata is not data" boundary.
   */
  async function locate(path) {
    const parsed = parseDataPath(path);
    if (parsed.ok !== true) return { ...parsed, at: iso() };

    const active = payloads.active();
    if (active.ok !== true) {
      return refusal(DATA_ERRORS.payload_unavailable, active.message ?? 'the active payload is not available', {
        path: parsed.path,
        blocked: active.blocked ?? active.error ?? null,
        at: iso()
      });
    }

    const manifest = active.record?.manifest ?? null;
    if (!isPlainObject(manifest)) {
      return refusal(DATA_ERRORS.payload_unavailable, 'the active payload has no manifest', {
        path: parsed.path,
        at: iso()
      });
    }

    const resolved = resolveManifestPath(manifest, parsed.segments);
    if (resolved.ok !== true) return { ...resolved, path: parsed.path, at: iso() };

    if (isDataBearing(parsed.segments) !== true) {
      return refusal(
        DATA_ERRORS.unsupported_path,
        `"${parsed.path}" is manifest metadata, not client data: only ${DATA_SECTION.join('.')} carries runtime values`,
        { path: parsed.path, at: iso() }
      );
    }

    const declared = resolved.value;
    if (!isValueDeclaration(declared)) {
      // A path naming a GROUP of declarations has no value to write: replacing it would replace
      // the schema's own structure.
      return refusal(DATA_ERRORS.invalid_path, `"${parsed.path}" is a group of declarations, not a value`, {
        path: parsed.path,
        at: iso()
      });
    }

    return {
      ok: true,
      path: parsed.path,
      segments: parsed.segments,
      leaf: parsed.segments[parsed.segments.length - 1],
      declared,
      payload: { id: active.id ?? null, version: active.version ?? null },
      at: iso()
    };
  }

  /**
   * The DECLARED client variables of the active verified payload, with the stored values and the
   * validation of each — the one read a management surface needs.
   *
   * It reports what is DECLARED and what is STORED, and never substitutes one for the other.
   */
  function snapshot() {
    const active = payloads.active();
    if (active.ok !== true) {
      return refusal(DATA_ERRORS.payload_unavailable, active.message ?? 'the active payload is not available', {
        blocked: active.blocked ?? active.error ?? null,
        at: iso()
      });
    }

    const manifest = active.record?.manifest ?? null;
    if (!isPlainObject(manifest)) {
      return refusal(DATA_ERRORS.payload_unavailable, 'the active payload has no manifest', { at: iso() });
    }

    const identity = { id: active.id ?? null, version: active.version ?? null, keyId: active.keyId ?? null };

    const declared = resolveManifestPath(manifest, [...DATA_SECTION]);
    if (declared.ok !== true) {
      // A payload that declares no variables at all is a truthful empty form, not an error.
      return {
        ok: true,
        payload: identity,
        section: DATA_SECTION.join('.'),
        declared: null,
        values: null,
        rootPresent: false,
        validation: { ok: true, errors: [] },
        at: iso()
      };
    }

    let stored;
    try {
      stored = storage.get(DATA_ROOT, null);
    } catch (error) {
      note('storage', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the stored data could not be read', { at: iso() });
    }

    const rootPresent = isPlainObject(stored);
    const found = rootPresent
      ? readNested(stored, [...DATA_SECTION])
      : { present: false, value: undefined };
    const values = found.present === true && isPlainObject(found.value) ? found.value : null;

    return {
      ok: true,
      payload: identity,
      section: DATA_SECTION.join('.'),
      declared: declared.value,
      values,
      rootPresent,
      validation: validateValues(declared.value, values ?? {}),
      at: iso()
    };
  }

  /**
   * Writes ONE declared client value.
   *
   * The path must be a declared, data-bearing VALUE of the active verified manifest, and the value
   * must satisfy its own declaration — type first, then `enum` — through the SAME rule the read
   * path uses. Nothing is coerced: a number that arrives as a string is refused, not parsed, and
   * `null` is refused outright because "no value" is `remove`, not a stored null.
   *
   * The write is a read-modify-write of the SINGLE `data` root: the new root is built structurally
   * (untouched branches are carried over), so no other value changes.
   */
  async function set({ path, value } = {}) {
    const located = await locate(path);
    if (located.ok !== true) return located;

    if (value === null || value === undefined) {
      return refusal(DATA_ERRORS.invalid, `"${located.path}" needs a value: remove it instead of writing null`, {
        path: located.path,
        at: iso()
      });
    }

    // THE CANONICAL VALUE IS WHAT IS VALIDATED AND WHAT IS STORED. For a `datetime` that is the sorted,
    // de-duplicated `[{ date, times }]` the payload reads; for every other type it is the value itself.
    // The server normalizes again rather than trusting the caller, so the database never holds a shape the
    // declaration does not define — and a value that cannot be normalized is refused, never repaired.
    const written = canonicalValue(located.declared, value);

    const verdict = validateValues({ [located.leaf]: located.declared }, { [located.leaf]: written });
    if (verdict.ok !== true) {
      note('rejected', located.path);
      return refusal(DATA_ERRORS.invalid, `"${located.path}" does not satisfy its declaration`, {
        path: located.path,
        problems: verdict.errors,
        at: iso()
      });
    }

    // THE WINDOW, JUDGED NOW. A `datetime` value may not hold a day before today, nor a time on today that
    // the clock has already passed — and the clock is THIS server's, read for THIS request. A browser that
    // says otherwise is simply not asked. (`datetimeWindowProblems` ignores a value of another shape, so an
    // allowed enum option is untouched.)
    const window = datetimeWindowProblems(written, now);
    if (window.ok !== true) {
      note('rejected', located.path);
      return refusal(DATA_ERRORS.invalid, `"${located.path}" cannot hold a date or time that has passed`, {
        path: located.path,
        problems: window.problems,
        at: iso()
      });
    }

    let stored;
    try {
      stored = storage.get(DATA_ROOT, null);
    } catch (error) {
      note('storage', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the stored data could not be read', {
        path: located.path,
        at: iso()
      });
    }

    // Built fresh along the path only, so nothing outside it is touched.
    const next = isPlainObject(stored) ? { ...stored } : {};
    let cursor = next;
    for (let index = 0; index < located.segments.length; index += 1) {
      const segment = located.segments[index];
      if (index === located.segments.length - 1) {
        cursor[segment] = written;
        break;
      }
      const branch = isPlainObject(cursor[segment]) ? { ...cursor[segment] } : {};
      cursor[segment] = branch;
      cursor = branch;
    }

    try {
      storage.set(DATA_ROOT, next);
    } catch (error) {
      note('write', error?.code ?? error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the value could not be stored', {
        path: located.path,
        at: iso()
      });
    }

    return { ok: true, path: located.path, value: written, at: iso() };
  }

  /**
   * Removes ONE declared client value, restoring "not populated".
   *
   * Absence is the honest state for a value nobody wrote — not `null`, not `""` and not a default —
   * so the read path reports `data_missing` for it again. Removing a value that is not there is
   * success, and removing the last value leaves the root in place.
   */
  async function remove({ path } = {}) {
    const located = await locate(path);
    if (located.ok !== true) return located;

    let stored;
    try {
      stored = storage.get(DATA_ROOT, null);
    } catch (error) {
      note('storage', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the stored data could not be read', {
        path: located.path,
        at: iso()
      });
    }

    if (!isPlainObject(stored)) return { ok: true, path: located.path, removed: false, at: iso() };

    const next = { ...stored };
    let cursor = next;
    for (let index = 0; index < located.segments.length - 1; index += 1) {
      const segment = located.segments[index];
      if (!isPlainObject(cursor[segment])) return { ok: true, path: located.path, removed: false, at: iso() };
      cursor[segment] = { ...cursor[segment] };
      cursor = cursor[segment];
    }

    if (!Object.prototype.hasOwnProperty.call(cursor, located.leaf)) {
      return { ok: true, path: located.path, removed: false, at: iso() };
    }
    delete cursor[located.leaf];

    try {
      storage.set(DATA_ROOT, next);
    } catch (error) {
      note('write', error?.code ?? error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the value could not be removed', {
        path: located.path,
        at: iso()
      });
    }

    return { ok: true, path: located.path, removed: true, at: iso() };
  }

  /**
   * The per-session overrides of one session, as paths and values.
   *
   * This is the FORM's counterpart for a session: it reports what that session stored, and nothing
   * else. A session with no overrides is an empty list — not an error, and not the profile's values
   * presented as though they were the session's.
   */
  function sessionValues(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) return refusal(DATA_ERRORS.invalid_path, 'a session id is required', { at: iso() });
    let entries;
    try {
      entries = sessionVariables.list(id);
    } catch (error) {
      note('session_storage', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the session data could not be read', { at: iso() });
    }
    return { ok: true, sessionId: id, values: entries, at: iso() };
  }

  /** Writes ONE declared value as a SESSION override, under the same declaration and rule. */
  async function setSession({ sessionId, path, value } = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) return refusal(DATA_ERRORS.invalid_path, 'a session id is required', { at: iso() });

    const located = await locate(path);
    if (located.ok !== true) return located;
    if (value === null || value === undefined) {
      return refusal(DATA_ERRORS.invalid, `"${located.path}" needs a value: remove it instead of writing null`, {
        path: located.path,
        at: iso()
      });
    }

    // The same canonical value the profile root stores: a session override must not be a second shape.
    const written = canonicalValue(located.declared, value);

    const verdict = validateValues({ [located.leaf]: located.declared }, { [located.leaf]: written });
    if (verdict.ok !== true) {
      note('rejected', located.path);
      return refusal(DATA_ERRORS.invalid, `"${located.path}" does not satisfy its declaration`, {
        path: located.path,
        problems: verdict.errors,
        at: iso()
      });
    }

    // The same WINDOW as the profile root, judged by the same clock: an override is not a way round the rule.
    const window = datetimeWindowProblems(written, now);
    if (window.ok !== true) {
      note('rejected', located.path);
      return refusal(DATA_ERRORS.invalid, `"${located.path}" cannot hold a date or time that has passed`, {
        path: located.path,
        problems: window.problems,
        at: iso()
      });
    }

    try {
      sessionVariables.set(id, located.path, written);
    } catch (error) {
      note('write', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the session value could not be stored', {
        path: located.path,
        at: iso()
      });
    }

    return { ok: true, sessionId: id, path: located.path, value: written, at: iso() };
  }

  /** Removes ONE session override, restoring the profile value for that path. */
  async function removeSession({ sessionId, path } = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) return refusal(DATA_ERRORS.invalid_path, 'a session id is required', { at: iso() });
    const located = await locate(path);
    if (located.ok !== true) return located;
    try {
      sessionVariables.remove(id, located.path);
    } catch (error) {
      note('write', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the session value could not be removed', {
        path: located.path,
        at: iso()
      });
    }
    return { ok: true, sessionId: id, path: located.path, removed: true, at: iso() };
  }

  /** Removes every override of one session. */
  function clearSession({ sessionId } = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) return refusal(DATA_ERRORS.invalid_path, 'a session id is required', { at: iso() });
    try {
      return { ok: true, sessionId: id, cleared: sessionVariables.clear(id), at: iso() };
    } catch (error) {
      note('write', error?.message ?? error);
      return refusal(DATA_ERRORS.storage_failed, 'the session values could not be removed', { at: iso() });
    }
  }

  /**
   * The DECLARED variables with what one SESSION would read: the profile root overlaid by that
   * session's overrides, plus the overrides themselves and the validation of the result.
   *
   * A surface shows all three, because they answer three different questions — what the payload
   * declares, what the account holds, and what this session will actually get.
   */
  function sessionSnapshot(sessionId) {
    const base = snapshot();
    if (base.ok !== true) return base;

    const overrides = sessionValues(sessionId);
    if (overrides.ok !== true) return overrides;

    const effective = isPlainObject(base.values) ? structuredClone(base.values) : {};
    for (const entry of overrides.values) {
      const segments = parseDataPath(entry.path);
      if (segments.ok !== true) continue;
      // `effective` is rooted at `schema.variables`, and an override is stored at the FULL path, so the
      // walk starts after that prefix. Overlaying the full path again would nest a second copy.
      const rest = segments.segments.slice(DATA_SECTION.length);
      if (rest.length === 0) continue;

      let cursor = effective;
      for (let index = 0; index < rest.length; index += 1) {
        const segment = rest[index];
        if (index === rest.length - 1) {
          cursor[segment] = entry.value;
          break;
        }
        const branch = isPlainObject(cursor[segment]) ? { ...cursor[segment] } : {};
        cursor[segment] = branch;
        cursor = branch;
      }
    }

    return {
      ...base,
      sessionId: overrides.sessionId,
      overrides: overrides.values,
      effective,
      effectiveValidation: base.declared ? validateValues(base.declared, effective) : { ok: true, errors: [] }
    };
  }

  return {
    get,
    snapshot,
    sessionSnapshot,
    set,
    remove,
    sessionValues,
    setSession,
    removeSession,
    clearSession,
    /** The section this controller serves, for a surface or a diagnostic. */
    sections: () => [...DATA_SECTION],
    problems: () => problems.map((entry) => ({ ...entry }))
  };
}
