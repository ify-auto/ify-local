/**
 * Profiles, as the local API exposes them.
 *
 * LOCAL OWNERSHIP, stated once: everything here is the agency owner's own data on this machine. The
 * main-server account is read by the auth controller and is not consulted for anything in this file.
 *
 * Each profile owns three things and shares nothing: its identity (id, label, Gmail), its Google OAuth
 * configuration, and its declared-variable values. The definitions of those variables always come from
 * the payload manifest (`schema.variables`); the VALUES belong to the profile.
 */

import * as store from './store.js';
import { isValueDeclaration } from '../data/index.js';
// THE ENUM CONTRACT — the same implementation the data controller validates with, so a form can never
// offer an option the server would refuse (or hide one it accepts).
import { createSelectionLookup, describeEnumOptions, matchEnumValue } from '../../public/js/core/enums.js';
// THE DATETIME CONTRACT — the same normalization the data layer stores and delivers, so a form's value and
// a stored value are one shape (`[{ date, times }]`).
import { normalizeDatetime, datetimeWindowProblems } from '../../public/js/core/datetime.js';
import {
  fileAccept,
  isFileReference,
  preferredFileType,
  removeFile,
  removeProfileFiles,
  storeFile
} from '../media/files.js';

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The declared types this surface can render an editor for. Anything else is read-only. */
const EDITABLE_TYPES = Object.freeze(['string', 'number', 'boolean', 'array', 'object', 'file', 'datetime']);

/**
 * A declaration that NAMES AN EMAIL ADDRESS — the only thing a profile's own Gmail may fill.
 *
 * The test is the LEAF of the path (`email`, `e-mail`, `e_mail`, `gmail`) on a `string` declaration, and
 * nothing else. A payload is free to call a field "contact", to hold a mailbox id, or to label something
 * "email" that is not one; guessing from a label would write to a variable nobody asked about.
 */
export function isEmailDeclaration(entry) {
  if (!entry || entry.type !== 'string') return false;
  const leaf = String(entry.path ?? '').split('.').pop() ?? '';
  return /^(e[-_]?mail|gmail)$/i.test(leaf.trim());
}

/**
 * Flattens `schema.variables` into one entry per VALUE declaration, with a dotted path.
 *
 * Containers are walked, never rendered: `account.email` is a variable and `account` is the group it
 * lives in. A declaration that carries `label`/`description` keeps them for the dialog; anything else the
 * payload writes is ignored rather than shown.
 *
 * `options` is the declaration's OWN `enum`, described — `{ label, value, under, eligible }` per option.
 * `label` is display text, `value` is the data a selection stores (primitive or object, untouched), and
 * `eligible` is the verdict `under` gives against the values this profile currently holds. `under` is
 * matching metadata: it never enters a value, and the page renders from it without knowing any name.
 */
export function flattenDeclarations(node, values = null, prefix = '', selections = null) {
  const out = [];
  if (!node || typeof node !== 'object' || Array.isArray(node)) return out;

  // One lookup for the WHOLE tree the first call was given: `under` names other variables, which may
  // live in any group, so a per-branch view would answer "no selection" for a value that exists.
  const lookup = selections ?? createSelectionLookup(node, values);

  for (const [name, spec] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;

    if (isValueDeclaration(spec)) {
      const raw = values && typeof values === 'object' ? values[name] : undefined;
      const type = String(spec.type);
      out.push({
        path,
        name,
        group: prefix || null,
        type,
        required: spec.required === true,
        options: describeEnumOptions(spec, lookup),
        label: typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : null,
        description: typeof spec.description === 'string' && spec.description.trim() ? spec.description.trim() : null,
        // A FILE declaration carries the manifest's own picker hint and preferred type. The default
        // `image` is metadata, not a restriction; `accept` defaults to every type.
        fileType: type === 'file' ? preferredFileType(spec) : null,
        accept: type === 'file' ? fileAccept(spec) : null,
        editable: EDITABLE_TYPES.includes(type),
        configured: raw !== undefined && raw !== null,
        value: raw === undefined ? null : raw
      });
      continue;
    }

    const nested = values && typeof values === 'object' ? values[name] : null;
    out.push(...flattenDeclarations(spec, nested, path, lookup));
  }

  return out;
}

/**
 * The profile surface.
 *
 * @param {object} options
 * @param {(profileId: string) => object} options.dataForProfile - a data controller bound to that profile
 * @param {object} [options.profiles] - the store (injectable for tests)
 */
export function createProfilesController({ dataForProfile, profiles = store, now = () => new Date() } = {}) {
  if (typeof dataForProfile !== 'function') throw new Error('the profiles controller needs a per-profile data controller');

  /** One profile's declared variables: definitions from the manifest, values from this profile. */
  function variables(profileId) {
    const profile = profiles.get(profileId);
    if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

    const snapshot = dataForProfile(profile.id).snapshot();
    if (snapshot.ok !== true) {
      // The payload gate not having accepted a payload means there are no declarations to show. That is a
      // truthful empty state, never a fabricated list.
      return {
        ok: true,
        profile,
        payload: null,
        variables: [],
        validation: { ok: true, errors: [] },
        unavailable: snapshot.error ?? 'payload_unavailable',
        message: snapshot.message ?? 'the active payload is not available'
      };
    }

    return {
      ok: true,
      profile,
      payload: snapshot.payload,
      section: snapshot.section,
      variables: flattenDeclarations(snapshot.declared, snapshot.values),
      validation: snapshot.validation,
      at: snapshot.at ?? null
    };
  }

  /**
   * Converts what a form submits into the value the manifest declares.
   *
   * Deliberate, per type: a number arrives as text from an input, a boolean as "true"/"false", a compound
   * value as JSON. An ENUM answer is resolved to the option's own `value`, so the complete selected data
   * — object or primitive — is what gets written. Anything that cannot be a value of the declared type is
   * REFUSED with a sentence rather than coerced into something else, and the data layer then validates it
   * strictly as usual. `under` plays no part here: eligibility decides what a form OFFERS, never which
   * stored values are acceptable.
   */
  function coerce(declaration, input) {
    const type = declaration.type;

    if (type === 'file') {
      return isFileReference(input)
        ? { ok: true, value: input }
        : refusal('value_invalid', 'Choose a file to upload.');
    }

    if (Array.isArray(declaration.options) && declaration.options.length) {
      const value = matchEnumValue(declaration.options, input);
      if (value === undefined) return refusal('value_not_allowed', 'Choose one of the listed values.');
      return { ok: true, value };
    }

    if (type === 'string') {
      if (typeof input === 'number' || typeof input === 'boolean') return { ok: true, value: String(input) };
      if (typeof input !== 'string') return refusal('value_invalid', 'This variable needs text.');
      return { ok: true, value: input };
    }

    if (type === 'number') {
      const number = typeof input === 'number' ? input : Number(String(input ?? '').trim());
      if (!Number.isFinite(number)) return refusal('value_invalid', 'This variable needs a number.');
      return { ok: true, value: number };
    }

    if (type === 'boolean') {
      if (typeof input === 'boolean') return { ok: true, value: input };
      const text = String(input ?? '').toLowerCase();
      if (text === 'true') return { ok: true, value: true };
      if (text === 'false') return { ok: true, value: false };
      return refusal('value_invalid', 'This variable needs true or false.');
    }

    // A DATETIME declaration is a LIST OF DAYS — `[{ date, times }]` — normalized by the shared contract so
    // what leaves this form is already the shape the data layer stores and the payload reads. `[]` is a
    // value (nothing selected); a day with no times is a whole day.
    if (type === 'datetime') {
      const normalized = normalizeDatetime(input);
      if (normalized.ok !== true) {
        return refusal('value_invalid', normalized.message, { problems: normalized.problems });
      }
      // THE WINDOW, on the SERVER's clock: this route is an API, and an API does not take the browser's word
      // for what time it is. The data layer checks again on the way in; both read the same contract.
      const window = datetimeWindowProblems(normalized.value, now);
      if (window.ok !== true) {
        return refusal('value_invalid', window.message, { problems: window.problems });
      }
      return { ok: true, value: normalized.value };
    }

    if (type === 'array' || type === 'object') {
      let parsed = input;
      if (typeof input === 'string') {
        try {
          parsed = JSON.parse(input);
        } catch {
          return refusal('value_invalid', type === 'array' ? 'This variable needs a JSON list.' : 'This variable needs a JSON object.');
        }
      }
      const shapeOk = type === 'array' ? Array.isArray(parsed) : parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
      if (!shapeOk) return refusal('value_invalid', type === 'array' ? 'This variable needs a JSON list.' : 'This variable needs a JSON object.');
      return { ok: true, value: parsed };
    }

    return refusal('type_unsupported', 'This variable type cannot be edited here.');
  }


  /** Writes ONE variable's value for ONE profile. Validation stays the data layer's, unchanged. */
  async function setVariable(profileId, { path, value } = {}) {
    const profile = profiles.get(profileId);
    if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

    const declaration = (variables(profile.id).variables ?? []).find((entry) => entry.path === path);
    if (!declaration) return refusal('variable_unknown', 'That variable is not declared by the payload.');
    if (!declaration.editable) return refusal('type_unsupported', 'This variable type cannot be edited here.');

    const coerced = coerce(declaration, value);
    if (coerced.ok !== true) return coerced;

    const written = await dataForProfile(profile.id).set({ path: `schema.variables.${path}`, value: coerced.value });
    if (written.ok !== true) {
      return refusal(written.error ?? 'value_invalid', 'The value does not satisfy the declaration.', {
        problems: written.problems ?? []
      });
    }

    return { ok: true, variable: (variables(profile.id).variables ?? []).find((entry) => entry.path === path) ?? null };
  }

  /**
   * Stores ONE uploaded file for ONE file declaration and writes its reference into the profile.
   *
   * The bytes go through the media store (which never consults the data document), and only the
   * returned reference is written through the SAME per-path data contract every other value uses, so
   * the manifest validation is unchanged. A replacement removes the previous bytes only after the new
   * reference was stored; a failed write removes the new bytes, leaving the old value untouched.
   */
  async function uploadFile(profileId, { path, name = '', mime = '', data = null } = {}) {
    const profile = profiles.get(profileId);
    if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

    const declared = variables(profile.id).variables ?? [];
    const declaration = declared.find((entry) => entry.path === path);
    if (!declaration) return refusal('variable_unknown', 'That variable is not declared by the payload.');
    if (declaration.type !== 'file') {
      return refusal('type_unsupported', 'This variable does not take a file.');
    }

    const stored = storeFile(profile.id, {
      name,
      mime,
      fileType: declaration.fileType ?? 'image',
      data
    });
    if (stored.ok !== true) return stored;

    const written = await dataForProfile(profile.id).set({
      path: `schema.variables.${declaration.path}`,
      value: stored.file
    });
    if (written.ok !== true) {
      removeFile(profile.id, stored.file);
      return refusal(written.error ?? 'value_invalid', 'The file reference could not be stored.', {
        problems: written.problems ?? []
      });
    }

    const previous = isFileReference(declaration.value) ? declaration.value : null;
    if (previous && previous.stored !== stored.file.stored) removeFile(profile.id, previous);

    return {
      ok: true,
      file: stored.file,
      variable: (variables(profile.id).variables ?? []).find((entry) => entry.path === path) ?? null
    };
  }

  /** Clears one variable's stored value. The declaration stays: it belongs to the payload. */
  async function removeVariable(profileId, path) {
    const profile = profiles.get(profileId);
    if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

    const declaration = (variables(profile.id).variables ?? []).find((entry) => entry.path === path);
    if (!declaration) return refusal('variable_unknown', 'That variable is not declared by the payload.');

    // The bytes belong to this ONE value; clearing the value must not leave an orphan file behind.
    // The reference is removed first, so the file cannot be read through a value that is already gone.
    const removed = await dataForProfile(profile.id).remove({ path: `schema.variables.${path}` });
    if (removed.ok !== false && declaration.type === 'file' && isFileReference(declaration.value)) {
      removeFile(profile.id, declaration.value);
    }
    return { ok: removed.ok !== false, cleared: true };
  }

  /**
   * WRITES A PROFILE'S OWN GMAIL ADDRESS INTO THE EMAIL VARIABLES THE PAYLOAD DECLARES.
   *
   * A profile is CREATED with an address, and `account.email` is the value the automation signs in with,
   * so asking an operator to type the same address twice is a mistake waiting to happen. This fills it
   * from the profile — through the SAME per-path contract every other value uses, so the manifest still
   * validates it as usual.
   *
   * WHAT MAY BE WRITTEN is decided by `previous`:
   *
   *   - absent (a NEW profile)    only a variable that is still EMPTY is filled;
   *   - the OLD address (an edit) only a variable that still holds that address follows the change, so a
   *                               value an operator typed by hand is never overwritten.
   *
   * A payload that is not available declares nothing: the answer says so (`unavailable`) and nothing is
   * written, which is a truthful empty result rather than a failure.
   *
   * @param {string} profileId
   * @param {object} [options]
   * @param {string|null} [options.previous] - the address this profile held BEFORE an edit, if any.
   * @returns {Promise<{ ok: boolean, written: string[], skipped: string[], address?: string, unavailable?: string }>}
   */
  async function syncEmailVariables(profileId, { previous = null } = {}) {
    const profile = profiles.get(profileId);
    if (!profile) return refusal('profile_not_found', 'That profile does not exist.');

    const address = String(profile.gmail ?? '').trim();
    if (!address) return { ok: true, written: [], skipped: [], unavailable: 'profile_has_no_gmail' };

    const snapshot = variables(profile.id);
    if (snapshot.ok !== true) return snapshot;
    if (snapshot.unavailable) {
      return {
        ok: true,
        written: [],
        skipped: [],
        address,
        unavailable: snapshot.unavailable,
        message: snapshot.message ?? 'the active payload declares no variables'
      };
    }

    const wanted = String(previous ?? '').trim().toLowerCase();
    const written = [];
    const skipped = [];

    for (const entry of snapshot.variables ?? []) {
      if (!isEmailDeclaration(entry) || entry.editable !== true) continue;

      const current = entry.value === null || entry.value === undefined ? '' : String(entry.value).trim();
      // Already the address: there is nothing to write.
      if (current === address) continue;

      const ours = wanted ? current.toLowerCase() === wanted : current === '';
      if (!ours) {
        skipped.push(entry.path);
        continue;
      }

      const result = await dataForProfile(profile.id).set({
        path: `schema.variables.${entry.path}`,
        value: address
      });
      if (result.ok === true) written.push(entry.path);
      else skipped.push(entry.path);
    }

    return { ok: true, written, skipped, address };
  }

  return {
    /** Everything the Profiles tab lists. */
    list: () => ({ ok: true, profiles: profiles.list(), limits: { total: store.PROFILE_LIMITS.total } }),

    /**
     * Creates ONE profile.
     *
     * The shape the page sends is `{ label, gmail }`; `entries` (the old bulk payload) is deliberately
     * NOT accepted — one operation creates one profile.
     */
    create: (input = {}) => {
      if (Array.isArray(input?.entries)) {
        return {
          ok: false,
          error: 'bulk_removed',
          message: 'Create one profile at a time.'
        };
      }
      if (input?.extensions !== undefined) {
        // A field that no longer means anything is REFUSED BY NAME: silently ignoring a selection would
        // let an operator believe a profile holds a browser it does not have.
        return {
          ok: false,
          error: 'extensions_removed',
          message: 'This build has no extension assignments: every session owns its own browser.',
          field: 'extensions'
        };
      }
      return profiles.create({ label: input?.label, gmail: input?.gmail });
    },
    update: (id, patch = {}) => profiles.update(id, patch),
    remove: (id) => {
      const removed = profiles.remove(id);
      // A deleted profile's uploads are as private as its values. The database row is gone first; the
      // directory cleanup is best-effort and never turns a successful delete into a failure.
      if (removed.ok === true) removeProfileFiles(id);
      return removed;
    },

    variables,
    setVariable,
    uploadFile,
    removeVariable,

    /**
     * The Gmail address a profile was created with, written into the payload's email declarations. Called
     * by the create and edit routes — never by a read, because a read must not write.
     */
    syncEmailVariables

    // A profile has NO OAuth application configuration any more: the client id and secret belong to the
    // agency (Account -> Agency) and the profile holds only its own authorization, which
    // `/api/profiles/:id/gmail` manages. The `oauth`/`setOauth`/`clearOauth` surface was removed with
    // that ownership, so there is exactly one place a credential can be written.
  };
}

