/**
 * THE main-server base URL — resolved in exactly one place.
 *
 * Every module that talks to the main server (authentication, payload retrieval, the
 * update stream, event reporting) asks THIS module for the base, so changing the
 * deployment means changing one value and nothing else.
 *
 * Resolution order, highest first:
 *
 *   1. `MAIN_URL` (environment). An operator/deployment override, exactly the seam the
 *      server itself uses (`server/src/config.js` reads its own environment this way).
 *   2. the stored local setting `mainUrl` (the local application's one deployment
 *      setting — the analogue of the extension's `chrome.storage.local.serverBase`).
 *   3. `config/default.json` → `mainUrl`, the shipped default. It is the repository's own
 *      documented default server address (`http://127.0.0.1:3000`: `server/.env.example`
 *      HOST/PORT, and the retired `client/auth/account-store.js` DEFAULT_SERVER_BASE).
 *
 * A configured value is VALIDATED, never repaired: http/https only, no credentials in the
 * URL, no query and no fragment, and the trailing slash is normalised away so
 * `new URL(path, base)` cannot produce a double slash. An invalid override is reported as
 * `invalid_main_url` instead of being silently ignored — a client that quietly calls a
 * different server than the operator configured is worse than one that refuses.
 */

import { defaultConfig } from '../paths.js';

/** The shipped default. `config/default.json` wins so there is one literal in the tree. */
export const DEFAULT_MAIN_URL = String(defaultConfig?.mainUrl ?? 'http://127.0.0.1:3000');

/** Structured refusal code for a configured address that cannot be used. */
export const MAIN_URL_ERROR = 'invalid_main_url';

/**
 * Normalises one configured base URL.
 *
 * @param {string} value - the raw configured value.
 * @returns {string} the canonical base, with no trailing slash.
 * @throws {Error & {code: string}} when the value is not a usable http(s) base.
 */
export function normalizeMainUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const refuse = (message) => {
    const error = new Error(message);
    error.code = MAIN_URL_ERROR;
    throw error;
  };

  if (!raw) refuse('the main server URL is empty');

  let url;
  try {
    url = new URL(raw);
  } catch {
    return refuse('the main server URL is not a usable address');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    refuse(`the main server URL must be http or https, got ${url.protocol.replace(':', '')}`);
  }
  // A credential in the URL would travel in every request line and every log that quotes
  // it. The client's credentials are headers, never userinfo.
  if (url.username || url.password) refuse('the main server URL must not carry credentials');
  if (url.search || url.hash) refuse('the main server URL must not carry a query or a fragment');
  if (!url.hostname) refuse('the main server URL has no host');

  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * Resolves the base URL a caller must use.
 *
 * @param {object} [options]
 * @param {string|null} [options.override] - the stored local `mainUrl` setting, if any.
 * @param {object} [options.env] - the environment (defaults to `process.env`).
 * @returns {string} the canonical base URL.
 */
export function resolveMainUrl({ override = null, env = process.env } = {}) {
  const fromEnv = typeof env?.MAIN_URL === 'string' && env.MAIN_URL.trim() ? env.MAIN_URL : null;
  if (fromEnv) return normalizeMainUrl(fromEnv);

  const stored = typeof override === 'string' && override.trim() ? override : null;
  if (stored) return normalizeMainUrl(stored);

  return normalizeMainUrl(DEFAULT_MAIN_URL);
}

/** Where the resolved base came from — a diagnostic, never a secret. */
export function describeMainUrl({ override = null, env = process.env } = {}) {
  if (typeof env?.MAIN_URL === 'string' && env.MAIN_URL.trim()) return 'environment';
  if (typeof override === 'string' && override.trim()) return 'setting';
  return 'default';
}
