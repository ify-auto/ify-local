/**
 * The device identity — the value the `X-BLS-CLIENT` header carries.
 *
 * IT IS THE WINDOWS INSTALLATION, not this process, this directory or this database:
 *
 *     device-client-id = machineId()          // node-machine-id, DEFAULT output
 *
 * `machineId()` with no options returns the SHA-256 of the registry's `MachineGuid`, so the same
 * Windows installation always produces the same value, and a re-installed Windows produces a
 * different one — which is exactly what the server should see: a new device.
 *
 * WHAT THIS MODULE DOES NOT DO
 *   - it does not GENERATE an identifier, and there is no random fallback: if the machine cannot be
 *     identified, the caller gets a typed error and no header is built;
 *   - it does not PERSIST the identifier — not in SQLite, not in `config/`, not in `data/`. It is
 *     read from the installation whenever the authentication flow needs it, and held only in this
 *     process's memory so concurrent callers share ONE answer;
 *   - it does not derive anything from the installation directory, the local database, a browser or
 *     a Playwright profile, and it uses no other fingerprinting library.
 *
 * FAILING CLOSED is the contract. `readDeviceClientId()` throws
 *   `device_identification_failed`  the provider could not read this machine (or is not installed);
 *   `device_identifier_invalid`     what came back is not a header-safe token.
 * Both codes reach the surface as themselves, neither is replaced by a guess, and a failed
 * resolution is NOT cached — so retrying is a real retry.
 */

import { createRequire } from 'node:module';

/** The package that owns the Windows identifier. Required lazily, so a missing install is a code. */
const require = createRequire(import.meta.url);

/** Structured identity failures — the values a surface and a log may show. */
export const DEVICE_ID_ERRORS = Object.freeze({
  unavailable: 'device_identification_failed',
  invalid: 'device_identifier_invalid'
});

/**
 * The shape a value must have to become a header value.
 *
 * It is the token rule this client has always applied to `X-BLS-CLIENT`: letters, digits, dot,
 * underscore and dash, starting with a letter or digit, at most 128 characters. `machineId()` returns
 * 64 lowercase hex characters, which satisfies it. Anything with a space, a newline or a colon could
 * not travel in a header unambiguously, so it is refused instead of being sent.
 */
const DEVICE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function identityError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** True for a value that may be used as `X-BLS-CLIENT`. */
export function isValidDeviceId(value) {
  return typeof value === 'string' && DEVICE_ID_SHAPE.test(value);
}

/** The provider, or a typed refusal. Never a substitute implementation. */
function loadProvider() {
  let loaded = null;
  try {
    loaded = require('node-machine-id');
  } catch (error) {
    throw identityError(
      DEVICE_ID_ERRORS.unavailable,
      'the device identifier provider (node-machine-id) is not available',
      error
    );
  }
  if (!loaded || typeof loaded.machineId !== 'function') {
    throw identityError(
      DEVICE_ID_ERRORS.unavailable,
      'the device identifier provider (node-machine-id) does not export machineId()'
    );
  }
  return loaded.machineId;
}

/** Validates whatever the provider answered. No value is repaired, trimmed into shape or coerced. */
function validated(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw identityError(DEVICE_ID_ERRORS.invalid, 'the device identifier provider returned nothing');
  }
  if (!isValidDeviceId(value)) {
    throw identityError(DEVICE_ID_ERRORS.invalid, 'the device identifier is not a header-safe token');
  }
  return value;
}


/**
 * The in-flight or resolved identifier for THIS process.
 *
 * One resolution per process: `machineId()` reads the registry, and every caller in a running client
 * must send the same value. Memory only — a restart re-reads the installation.
 */
let resolved = null;
/** The identifier once it is known, so a status surface can read it without a lookup. */
let resolvedValue = null;

/**
 * Reads the device identifier.
 *
 * @param {object} [options]
 * @param {() => Promise<string>} [options.machineId] - an injected provider (tests); when omitted the
 *   real `node-machine-id` is used.
 * @returns {Promise<string>} the SHA-256 of this machine's `MachineGuid`.
 * @throws {Error & {code: string}} `device_identification_failed` or `device_identifier_invalid`.
 */
export async function readDeviceClientId({ machineId = null } = {}) {
  // An injected provider is never cached: it is a test seam, and caching it would leak between cases.
  if (typeof machineId === 'function') {
    let injected = null;
    try {
      injected = await machineId();
    } catch (error) {
      throw identityError(
        DEVICE_ID_ERRORS.unavailable,
        'the Windows machine identifier could not be read',
        error
      );
    }
    return validated(injected);
  }

  if (resolved !== null) return resolved;

  const attempt = (async () => {
    const provider = loadProvider();
    let value = null;
    try {
      value = await provider();
    } catch (error) {
      throw identityError(DEVICE_ID_ERRORS.unavailable, 'the Windows machine identifier could not be read', error);
    }
    return validated(value);
  })();

  resolved = attempt;
  try {
    const value = await attempt;
    resolvedValue = value;
    return value;
  } catch (error) {
    // Nothing is cached on failure: a retry must actually retry.
    resolved = null;
    resolvedValue = null;
    throw error;
  }
}

/** The name the auth controller uses: the identifier to submit as `X-BLS-CLIENT`. */
export function clientId(options) {
  return readDeviceClientId(options);
}


/**
 * Forgets the answer this process resolved, so the next call re-reads the installation.
 *
 * Used by the tests and by nothing else: a running client keeps sending one stable value.
 */
export function resetDeviceClientId() {
  resolved = null;
  resolvedValue = null;
}

/**
 * The identifier this process has ALREADY resolved, or null.
 *
 * It never reads the registry: a status surface must not spawn a lookup on every poll. A null
 * answer means not resolved yet in this process, which is exactly what a surface can say before
 * the authentication flow asks for it.
 */
export function peekDeviceClientId() {
  return resolvedValue;
}
