/**
 * THE ENUM CONTRACT — the ONE implementation, read by the local server and by its pages.
 *
 * A declared variable may carry `enum`. The manifest, and only the manifest, decides what that means:
 *
 *   1. OPTION. An option is `{ label, value }`. `label` is DISPLAY TEXT. `value` is the selected DATA
 *      the local server stores, restores, validates and delivers — a primitive (`"First time"`, `2`) or
 *      an object (`{ "value": 2, "type": "hub" }`). The whole value is the value: it is never
 *      stringified, flattened, reduced to an inner field, or coerced. Nothing here names a field.
 *   2. BARE ENTRY. A manifest that writes `"enum": ["TETOUAN", 2]` lists raw VALUES: the entry is both
 *      the value and, read as text, its own label. That legacy shape keeps its meaning.
 *   3. `under`. Optional matching metadata: an object whose KEYS are OTHER variable names and whose
 *      VALUES are the matching value, or a list of allowed values. Every declared criterion must hold
 *      for the option to be eligible. It is never part of the option's `value`.
 *   4. MATCHING a selection. A selection is FREE-FORM: no field name is assumed. An `under` KEY names the
 *      variable, and may name a FIELD PATH inside its selection after it:
 *        "location": 2               → the earlier contract: an object's inner `value`, else the selection
 *        "location.id": 2            → the selection's `id`
 *        "applicant.location.id": 2  → the same, by the dotted variable name
 *        "location.*": 2             → ANY field of the selection
 *      The LONGEST DECLARED VARIABLE NAME wins, so a real declaration is never mistaken for a field, and a
 *      key that names no declared variable has no selection (it is not split on a guess). Comparison is
 *      structural and exact: no string/number coercion in either direction.
 *
 * WHY THIS FILE SITS UNDER `public/js/core/`: the SAME rules have to answer on the server (validation,
 * persistence, delivery) and in the panel (rendering, eligibility). A second copy would be a second
 * contract and the two would eventually disagree — so the server imports this module exactly as the
 * unit suites already import `variables-schema.js`. It is pure: no DOM, no I/O, no state.
 */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (source, name) => isPlainObject(source) && Object.prototype.hasOwnProperty.call(source, name);

/** Whether one `enum` entry DECLARES an option (`label`/`under` beside `value`) instead of being a value. */
export function isOptionDeclaration(entry) {
  return isPlainObject(entry) && hasOwn(entry, 'value') && (hasOwn(entry, 'label') || hasOwn(entry, 'under'));
}

/** A value's own text, for an option that declared no `label`. Never an invention — only a rendering. */
export function valueLabel(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null) return 'null';
  return '';
}

/** A value as a form may show it when it carries no manifest label: JSON, so an object stays readable. */
export function displayLabel(value) {
  const own = valueLabel(value);
  if (own) return own;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/**
 * One declaration's `enum`, NORMALISED — never rewritten.
 *
 * Each entry keeps `value` exactly as the manifest wrote it, and carries the `under` it declared (or
 * `null`). `bare` says the entry was a raw value rather than an option declaration.
 */
export function enumOptions(spec) {
  const declared = Array.isArray(spec?.enum) ? spec.enum : [];
  return declared.map((entry) => {
    if (isOptionDeclaration(entry)) {
      const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : valueLabel(entry.value);
      return { label, value: entry.value, under: isPlainObject(entry.under) ? entry.under : null, bare: false };
    }
    return { label: valueLabel(entry), value: entry, under: null, bare: true };
  });
}

/**
 * The options of ONE declaration as a FORM renders them.
 *
 * It accepts what the local API delivers (`{ label, value, under, eligible, pending }`) and a raw manifest
 * `enum` (`{ label, value, under }` or a bare value), so a page never has to know which of the two it holds.
 * `eligible` defaults to true and `pending` to false: a declaration that delivered no verdict declared no
 * `under`.
 */
export function formOptions(source) {
  const entries = Array.isArray(source) ? source : Array.isArray(source?.enum) ? source.enum : [];
  return entries.map((entry, index) => {
    if (isOptionDeclaration(entry)) {
      return {
        index,
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : valueLabel(entry.value),
        value: entry.value,
        under: isPlainObject(entry.under) ? entry.under : null,
        eligible: entry.eligible !== false,
        pending: entry.pending === true
      };
    }
    return { index, label: valueLabel(entry), value: entry, under: null, eligible: true, pending: false };
  });
}

/**
 * THE CHOICES ONE ENUM FIELD OFFERS — INCLUDING THE VALUE THE SCOPE ALREADY HOLDS.
 *
 * A form may only OFFER what the manifest allows (`eligible`), but it must never lose sight of what is
 * already STORED. A payload can change its option values between versions, which leaves a profile holding
 * a value that is no longer one of them; and a `stored` value whose `under` no longer holds belongs to the
 * same problem. Dropping such a value would hide the truth or silently re-write it, and excluding every
 * option would leave nothing to choose at all.
 *
 * So the visible list always carries the held value exactly once:
 *   - the option it still equals, when there is one — shown even when `under` denies it, never offered;
 *   - otherwise a `stale` entry built from the value itself, marked `stale: true` so a caller can display
 *     it, select it, and refuse to WRITE it back (the payload would reject it).
 *
 * `current` is the entry representing the stored value (or null) — the one a control selects. `visible` is
 * empty only when the manifest genuinely leaves nothing to choose and nothing is held.
 */
export function enumChoices(options, { value = undefined, configured = false } = {}) {
  const choices = formOptions(options);
  const offered = choices.filter((choice) => choice.eligible !== false);
  const stored = configured === true ? choices.find((choice) => sameValue(choice.value, value)) ?? null : null;
  const stale =
    configured === true && stored === null
      ? {
          index: -1,
          label: `${displayLabel(value)} (stored)`,
          value,
          under: null,
          eligible: true,
          pending: false,
          stale: true
        }
      : null;
  const visible = [...(stale ? [stale] : []), ...(stored && !offered.includes(stored) ? [stored] : []), ...offered];

  return { choices, offered, stored, stale, visible, current: stored ?? stale };
}


/** Structural equality WITHOUT coercion: `"2"` is not `2`, and an object is only itself. */
export function sameValue(left, right) {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') return Number.isNaN(left) && Number.isNaN(right);
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameValue(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const names = Object.keys(left);
    if (names.length !== Object.keys(right).length) return false;
    return names.every((name) => hasOwn(right, name) && sameValue(left[name], right[name]));
  }
  return false;
}

/**
 * The field an `under` KEY reads when it names NO field: `value` — the inner field every earlier payload
 * wrote. A key that names a field (`"location.id"`) reads that field instead; nothing is assumed.
 */
export const INNER_VALUE = 'value';

/**
 * The value ONE selection is MATCHED by when the criterion names no field.
 *
 * This is the earlier contract exactly: an object carrying an inner `value` is matched by that field, and
 * anything else (a primitive, or an object with another shape) is matched whole. A free-form selection
 * therefore needs its field named in the `under` key — see {@link parseCriterionKey}.
 */
export function selectionValue(selection) {
  if (isPlainObject(selection) && hasOwn(selection, INNER_VALUE)) return selection[INNER_VALUE];
  return selection;
}

/**
 * A criterion KEY → the VARIABLE it names and the FIELD PATH inside that selection.
 *
 *   "location"            → { name: 'location', fields: [] }            (the earlier contract)
 *   "location.id"         → { name: 'location', fields: ['id'] }
 *   "location.*"          → { name: 'location', fields: ['*'] }         (ANY field)
 *   "applicant.location"  → { name: 'applicant.location', fields: [] } (a dotted variable name)
 *   "applicant.location.id" → { name: 'applicant.location', fields: ['id'] }
 *
 * THE LONGEST DECLARED VARIABLE NAME WINS, so a real declaration can never be mistaken for a field: if the
 * manifest declares `location.id` as a variable, that key names that variable and reads no field. A key
 * that names no declared variable at all stays whole, so it resolves to "no selection" (unknown) rather
 * than being split on a guess.
 */
export function parseCriterionKey(key, declares = () => false) {
  const text = typeof key === 'string' ? key.trim() : '';
  const segments = text
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;

  const known = typeof declares === 'function' ? declares : () => false;
  for (let at = segments.length; at >= 1; at -= 1) {
    const name = segments.slice(0, at).join('.');
    if (known(name) === true) return { name, fields: segments.slice(at) };
  }
  return { name: segments.join('.'), fields: [] };
}

/**
 * Every value one FIELD PATH reaches inside a selection — empty when it reaches nothing.
 *
 * `*` fans out over any own key of an object (and any index of an array), so `"location.*": 2` asks "does
 * ANY field of this selection equal 2?". A path segment on an object is one own key; on an array it is a
 * canonical index. Nothing is interpreted, coerced or invented: a field the selection does not have is
 * simply not a value.
 */
export function fieldValues(selection, fields) {
  let current = [selection];
  for (const segment of fields ?? []) {
    const next = [];
    for (const value of current) {
      if (segment === '*') {
        if (Array.isArray(value)) next.push(...value);
        else if (isPlainObject(value)) next.push(...Object.values(value));
        continue;
      }
      if (Array.isArray(value)) {
        const index = /^(0|[1-9][0-9]*)$/.test(segment) ? Number(segment) : -1;
        if (index >= 0 && index < value.length) next.push(value[index]);
        continue;
      }
      if (isPlainObject(value) && hasOwn(value, segment)) next.push(value[segment]);
    }
    current = next;
    if (current.length === 0) return [];
  }
  return current;
}

/**
 * Whether one selection satisfies ONE `under` criterion.
 *
 * `fields` is the field path the KEY named (empty for the earlier contract). The criterion is a single
 * matching value, or a list of allowed values — any one of them. A selection that is absent, or a field
 * the selection does not have, matches nothing: nothing is assumed.
 *
 * This is the STRICT predicate (`false` covers both "no such field" and "a different value"). It answers
 * "does this hold?"; {@link underVerdict} answers the question a FORM needs — whether the selection states
 * anything at all about the criterion.
 */
export function matchesCriterion(selection, criterion, fields = []) {
  if (selection === undefined || selection === null) return false;
  const path = Array.isArray(fields) ? fields : [];
  const candidates = path.length === 0 ? [selectionValue(selection)] : fieldValues(selection, path);
  if (candidates.length === 0) return false;
  return candidates.some((value) =>
    Array.isArray(criterion) ? criterion.some((allowed) => sameValue(value, allowed)) : sameValue(value, criterion)
  );
}

/**
 * The verdict ONE criterion gives, as a whole:
 *
 *   'match'     the selection carries the value the criterion names, and it is one of the allowed ones;
 *   'mismatch'  the selection CARRIES that value and it is NOT allowed — a real contradiction;
 *   'unknown'   there is no selection, or the selection HAS NO SUCH FIELD, so nothing was stated about it.
 *
 * The last case is why this is not {@link matchesCriterion}: `"location.id": 2` against a profile holding
 * `{ value: 6, type: "hub" }` — an EARLIER payload's option shape, whose identity field was `value` — says
 * NOTHING about `id`. It is unanswered, not contradicted, and a form must keep offering the options
 * instead of dead-ending on a field the manifest renamed.
 */
function criterionVerdict(selection, criterion, fields) {
  if (selection === undefined || selection === null) return 'unknown';
  const path = Array.isArray(fields) ? fields : [];
  const candidates = path.length === 0 ? [selectionValue(selection)] : fieldValues(selection, path);
  if (candidates.length === 0) return 'unknown';
  const allowed = (value) =>
    Array.isArray(criterion) ? criterion.some((entry) => sameValue(value, entry)) : sameValue(value, criterion);
  return candidates.some(allowed) ? 'match' : 'mismatch';
}


/** The selection and field path ONE `under` key names, resolved through the caller's lookup. */
function criterionOf(lookup, key) {
  const declares = typeof lookup?.declares === 'function' ? lookup.declares : () => false;
  const target = parseCriterionKey(key, declares);
  if (!target) return null;
  return { ...target, selection: typeof lookup === 'function' ? lookup(target.name) : undefined };
}

/**
 * Whether an option is ELIGIBLE under its `under` object, given the current selections.
 *
 * EVERY criterion has to hold. `lookup(name)` returns the selection currently held for that variable
 * name, and `lookup.declares(name)` says whether the manifest declares one — that is what lets a key name
 * a field (`location.id`) without the module knowing any field name. An `under` that names nothing, or
 * that is not an object, is no restriction at all.
 *
 * This is the STRICT predicate: a criterion with no selection does NOT hold. Rendering uses
 * {@link underVerdict} instead, because a rule that cannot be answered yet must not hide its options.
 */
export function matchesUnder(under, lookup) {
  if (!isPlainObject(under)) return true;
  const names = Object.keys(under);
  if (names.length === 0) return true;
  if (typeof lookup !== 'function') return false;
  return names.every((name) => {
    const target = criterionOf(lookup, name);
    return target === null ? false : matchesCriterion(target.selection, under[name], target.fields);
  });
}

/**
 * The verdict ONE option's `under` gives, given the current selections:
 *
 *   'match'     every declared criterion holds;
 *   'mismatch'  a criterion is CONTRADICTED by a selection that has the value it names and differs;
 *   'unknown'   a criterion names something the current values do not answer — a variable with no
 *               selection at all (undeclared by the manifest, or simply not chosen yet) OR a selection that
 *               carries no such FIELD — and nothing else is contradicted.
 *
 * THE DISTINCTION IS THE POINT. `visaType` may be gated on a name the payload never declares (it comes
 * from the page's own run), a group is filled in an order the operator chooses, and an option value may
 * have been stored by an EARLIER version of the payload whose selection had another shape
 * (`{ value: 6 }` where the manifest now asks for `location.id`). If any of those made an option
 * ineligible, every option of a not-yet-answerable enum would disappear and the form could never be
 * filled. Only a contradiction excludes an option: it says "this selection excludes that option", which is
 * the one thing the manifest actually stated.
 */
export function underVerdict(under, lookup) {
  if (!isPlainObject(under)) return 'match';
  const names = Object.keys(under);
  if (names.length === 0) return 'match';
  if (typeof lookup !== 'function') return 'unknown';

  let unanswered = false;
  for (const name of names) {
    const target = criterionOf(lookup, name);
    if (target === null) return 'mismatch';
    const verdict = criterionVerdict(target.selection, under[name], target.fields);
    if (verdict === 'mismatch') return 'mismatch';
    if (verdict === 'unknown') unanswered = true;
  }
  return unanswered ? 'unknown' : 'match';
}

/**
 * The options of one declaration, with the eligibility each one has under the current selections.
 *
 * `eligible` says the form MAY OFFER the option (nothing contradicts it); `pending` says its `under` is
 * not answered yet, so the verdict is an absence of contradiction rather than a match. An option is only
 * withheld when the current selections CONTRADICT it.
 *
 * `null` says the declaration carries no `enum` at all — an absence, never an empty invention.
 */
export function describeEnumOptions(spec, lookup = () => undefined) {
  const options = enumOptions(spec);
  if (options.length === 0) return null;
  return options.map((option) => {
    const verdict = underVerdict(option.under, lookup);
    return {
      label: option.label || displayLabel(option.value),
      value: option.value,
      under: option.under,
      // `bare` travels with the option so a surface can tell a CHOICE LIST from an `array` declaration's
      // list of raw ITEMS without seeing the manifest again — {@link offersChoices} is that decision.
      bare: option.bare === true,
      eligible: verdict !== 'mismatch',
      pending: verdict === 'unknown'
    };
  });
}

/**
 * Whether a declaration's `enum` is a CHOICE LIST — alternative VALUES of the variable, exactly one of which
 * a selection IS — rather than the raw ITEMS an `array` value is made of.
 *
 * A choice list is a picker: choosing one option chooses the whole value. An `array` declaration whose every
 * entry is BARE (`"enum": ["A", "B"]`) lists items instead, so choosing one item is not choosing the value —
 * a form has to edit the array itself. The distinction is READ from the manifest, never assumed, and it
 * accepts both shapes a surface may hold: raw `enum` entries and the options the API delivered.
 *
 * An empty list is not a choice list: a declaration with no `enum` is free-form within its declared type.
 */
export function offersChoices(options, type = undefined) {
  const list = Array.isArray(options) ? options : [];
  if (list.length === 0) return false;
  if (String(type ?? '') !== 'array') return true;
  // An entry is a CHOICE when it declares one — a raw `{ label, value }`, or a delivered option that says so
  // itself — and an ITEM when it is a raw value or a delivered option carrying `bare: true`.
  const isDeclaredChoice = (entry) => {
    if (isPlainObject(entry) && entry.bare === true) return false;
    if (isPlainObject(entry) && entry.bare === false) return true;
    return isOptionDeclaration(entry);
  };
  return list.some(isDeclaredChoice);
}

/** The option whose `value` IS this value, or null. Membership only — eligibility is a form concern. */
export function enumOptionFor(spec, value) {
  return enumOptions(spec).find((option) => sameValue(option.value, value)) ?? null;
}

/** Whether a selected value is one of a declaration's option values (never whether it is eligible). */
export function enumAllows(spec, value) {
  return enumOptionFor(spec, value) !== null;
}

/**
 * The option VALUE a caller's answer means.
 *
 * A form that carries the option's value itself matches exactly. A legacy form that can only say text
 * matches a PRIMITIVE option whose own rendering is that text — one comparison, no parsing, no
 * extraction. Anything else is `undefined`: the answer is not one of the options.
 */
export function matchEnumValue(options, input) {
  // Both shapes are accepted: a raw value (`"Rabat"`) and an option declaration (`{ label, value }`).
  const list = (Array.isArray(options) ? options : []).map((entry) => (isOptionDeclaration(entry) ? entry : { value: entry }));
  const exact = list.find((option) => sameValue(option?.value, input));
  if (exact) return exact.value;
  if (typeof input !== 'string') return undefined;
  const textual = list.find((option) => {
    const value = option?.value;
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? valueLabel(value) === input
      : false;
  });
  return textual ? textual.value : undefined;
}

/**
 * The lookup `under` names resolve through: a variable NAME (leaf or dotted path) → its current value.
 *
 * It is built from the declarations the manifest wrote and the values the caller holds, so a name the
 * manifest does not declare has no selection and therefore matches nothing. A leaf name that appears in
 * more than one group resolves to the first declaration in schema order — one answer, never an average.
 *
 * The returned function also answers `declares(name)`: whether the manifest declares a VALUE at that name
 * (leaf or dotted path). That is the only thing {@link parseCriterionKey} needs to split an `under` key
 * into "the variable" and "the field path inside its selection" — so no field name is written here.
 */
export function createSelectionLookup(declared, values) {
  const byPath = new Map();
  const byName = new Map();

  const walk = (node, current, prefix) => {
    if (!isPlainObject(node)) return;
    for (const [name, spec] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${name}` : name;
      if (isPlainObject(spec) && typeof spec.type === 'string' && spec.type.trim() !== '') {
        const selected = hasOwn(current, name) ? current[name] : undefined;
        byPath.set(path, selected);
        if (!byName.has(name)) byName.set(name, selected);
        continue;
      }
      if (isPlainObject(spec)) walk(spec, hasOwn(current, name) ? current[name] : undefined, path);
    }
  };

  walk(declared, values, '');

  const lookup = (name) => {
    const key = typeof name === 'string' ? name.trim() : '';
    if (!key) return undefined;
    if (byPath.has(key)) return byPath.get(key);
    if (byName.has(key)) return byName.get(key);
    return undefined;
  };

  /** Whether the manifest declares a VALUE at this name — what makes `location.id` a field, not a name. */
  lookup.declares = (name) => {
    const key = typeof name === 'string' ? name.trim() : '';
    if (!key) return false;
    return byPath.has(key) || byName.has(key);
  };

  return lookup;
}
