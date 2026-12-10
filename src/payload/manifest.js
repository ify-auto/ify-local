/**
 * Payload manifest shape — the client half of the server's top-level contract.
 *
 * The server validates a delivered manifest strictly at the TOP LEVEL
 * (`server/src/config.js` -> `services/payload.js validateContract`): every root key must be one
 * the contract declares, every present key must carry its declared direct type, and every
 * required key must be present. Anything inside an approved key is free-form and owned by the
 * payload.
 *
 * This module mirrors that contract — the same mirror the retired `client/payload/manifest.js` kept — so a
 * manifest that could never have been served is refused before it is stored or used.
 */

/**
 * Every accepted top-level key and the direct type it must have.
 *   string  a non-empty string
 *   object  a plain object (never an array, never null)
 *   array   an array
 */
export const MANIFEST_KEYS = Object.freeze({
  id: 'string',
  version: 'string',
  engine: 'string',
  schema: 'object',
  pages: 'array'
});

/** Keys every manifest must carry. */
export const MANIFEST_REQUIRED = Object.freeze(['id', 'version', 'engine', 'schema', 'pages']);

/**
 * A VERSION LABEL — every version the main server delivers is accepted, and this is the only rule the local
 * side applies to it.
 *
 * The main server is the authority on which version is active, and this client never compares versions: a
 * newer release, a rollback to an older one, a pre-release label (`3.0.0-rc.1`) and a date-stamped version
 * (`2026.11.18`) are all accepted and all become the active reference. What a version may NOT be is
 * something that cannot be a directory name, because the store lays a version out as
 * `data/payloads/<id>/<version>/`: no empty label, no path separator, no traversal, no character Windows or
 * Linux refuse, and no trailing dot or space (Windows silently strips those, which would collide two
 * versions into one folder). The length cap is a filesystem bound, not a format.
 */
const VERSION_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9._+-]{0,190}[A-Za-z0-9])?$/;

/** Whether a value can be used as a payload version label (and, locally, as its directory name). */
export function isVersionLabel(value) {
  return typeof value === 'string' && VERSION_LABEL.test(value);
}

/** How a declared direct type reads in an error message. */
const DESCRIBE = { string: 'a non-empty string', object: 'an object', array: 'an array' };

/** Whether a value satisfies a declared direct type. No coercion. */
function isType(value, type) {
  switch (type) {
    case 'string':
      return typeof value === 'string' && value.trim().length > 0;
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    default:
      return false;
  }
}

/**
 * Validates the TOP-LEVEL manifest contract. Returns the manifest UNCHANGED on success (so it
 * can be used inline) and throws on refusal — the same shape of answer as the server's
 * `validateContract`, never a partially accepted copy.
 */
export function validateManifest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('manifest must be a JSON object');
  }

  const declared = (key) => Object.prototype.hasOwnProperty.call(MANIFEST_KEYS, key);
  const unknown = Object.keys(data).filter((key) => !declared(key));
  if (unknown.length) {
    throw new Error(
      `manifest has unsupported top-level key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} ` +
        `(supported: ${Object.keys(MANIFEST_KEYS).join(', ')})`
    );
  }

  for (const [key, value] of Object.entries(data)) {
    const expected = MANIFEST_KEYS[key];
    if (!DESCRIBE[expected]) {
      throw new Error(`manifest key "${key}" is configured with an unknown type: ${expected}`);
    }
    if (!isType(value, expected)) {
      throw new Error(`manifest.${key} must be ${DESCRIBE[expected]}`);
    }
  }

  const missing = MANIFEST_REQUIRED.filter((key) => !Object.prototype.hasOwnProperty.call(data, key));
  if (missing.length) {
    throw new Error(`manifest is missing required key${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }

  return data;
}
