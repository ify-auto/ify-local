/**
 * The local application's own settings.
 *
 * Deliberately small: exactly what the local runtime needs and nothing more.
 *
 *   mainUrl        an optional main-server base override (validated, one place resolves it)
 *   selectedProxy  which stored proxy configuration a session must run through (or none)
 *   browser        launch preferences (headless, navigation timeout)
 *   execution      the target url a run navigates to, and whether a navigation may start one
 *   proxy          the proxy-test destination and its timeout
 *
 * The shipped defaults live in `config/default.json`; a stored row WINS over a default, and
 * `MAIN_URL` (environment) wins over both, exactly as `./main-server.js` documents. Nothing
 * here ever holds a credential.
 */

import * as db from '../sqlite/index.js';
import { defaultConfig } from '../paths.js';
import { normalizeMainUrl } from './main-server.js';
// THE REGION VOCABULARY HAS ONE OWNER. `chrome.js` is a leaf module (it imports `paths.js` and nothing
// else), so reading its defaults and validators here cannot create a cycle — and it means the settings
// surface and the launch can never disagree about what "a valid time zone / locale / coordinate" is.
import { LAUNCH_DEFAULTS, normaliseGeolocation, resolveLocale, resolveTimeZone } from '../browser/chrome.js';

/** The settings keys this application owns. Exactly these. */
export const SETTING_KEYS = Object.freeze({
  mainUrl: 'mainUrl',
  selectedProxy: 'selectedProxy',
  selectedPayload: 'selectedPayload',
  browser: 'browser',
  execution: 'execution',
  proxy: 'proxy',
  sessions: 'sessions',
  mail: 'mail'
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** Reads one stored setting value, or `fallback` when it was never written. */
export function read(key, fallback = null) {
  const row = db.get().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  return db.readJson(row.value, fallback);
}

/** Writes one setting. The value is JSON, so a record is stored as a record. */
export function write(key, value) {
  db.get()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(key, db.writeJson(value), new Date().toISOString());
  return value;
}

/** Removes one setting (restoring its default). */
export function remove(key) {
  db.get().prepare('DELETE FROM settings WHERE key = ?').run(key);
}

/** The stored main-server override, or null. Never validated here — resolution does that. */
export function mainUrlOverride() {
  const value = read(SETTING_KEYS.mainUrl, null);
  return isNonEmptyString(value) ? value.trim() : null;
}

/** Which proxy configuration a run must use, or null. */
export function selectedProxyId() {
  const value = read(SETTING_KEYS.selectedProxy, null);
  return isNonEmptyString(value) ? value.trim() : null;
}

/** Selects (or clears) the proxy configuration a run must use. */
export function selectProxy(id) {
  if (id === null || id === undefined) {
    remove(SETTING_KEYS.selectedProxy);
    return null;
  }
  if (!isNonEmptyString(id)) throw new Error('a proxy id must be a non-empty string');
  write(SETTING_KEYS.selectedProxy, id.trim());
  return id.trim();
}

/**
 * Which payload this client runs: the id the OPERATOR SELECTED, or null when none was selected.
 *
 * There is deliberately NO default. The identity of a run comes from the manifest of the payload that was
 * actually loaded and activated (`payload.manifest.id@version`), so a shipped literal here would be a
 * second source of truth that silently disagrees with it. When nothing is selected, the payload layer falls
 * back to whatever is already stored and active — and if nothing is, it REFUSES to run rather than
 * pretending to be a payload nobody chose.
 */
export function payloadId() {
  const value = read(SETTING_KEYS.selectedPayload, null);
  return isNonEmptyString(value) ? value.trim() : null;
}

/**
 * Selects the payload this client runs — the ONE way a local id is chosen, and it is chosen by NAME from
 * something that announced itself (the main server's update stream, or an operator through the API). There
 * is no shipped value to fall back to.
 */
export function selectPayload(id) {
  if (id === null || id === undefined) {
    remove(SETTING_KEYS.selectedPayload);
    return null;
  }
  const value = typeof id === 'string' ? id.trim() : '';
  if (!value) throw new Error('a payload id must be a non-empty string');
  write(SETTING_KEYS.selectedPayload, value);
  return value;
}

/**
 * THE BROWSER SETTINGS — how Playwright launches the installed Google Chrome, and how long one run may
 * take.
 *
 * `headless` defaults to FALSE (a visible window): this is an automation client an operator watches.
 * `locale` and `timezoneId` are the documented launch values, and `viewport` stays null so the browser
 * uses the window's own size. They live in the settings store so the panel can change them, and the
 * runtime reads the CURRENT value at launch time.
 */
export function browserSettings() {
  const stored = read(SETTING_KEYS.browser, {});
  const merged = { ...(defaultConfig.browser ?? {}), ...(isPlainObject(stored) ? stored : {}) };
  const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback);
  return {
    headless: merged.headless === true,
    // THE REGION THE PORTAL EXPECTS. `en-MA` keeps the interface English while announcing Morocco to
    // `navigator.language`, `Intl` and `Accept-Language`; `en-US` announced the United States and a region
    // gate reads exactly that.
    locale: resolveLocale(merged.locale),
    timezoneId: resolveTimeZone(merged.timezoneId),
    /** What `getCurrentPosition()` answers. Casablanca unless an operator stores a Moroccan coordinate. */
    geolocation: normaliseGeolocation(merged.geolocation) ?? { ...LAUNCH_DEFAULTS.geolocation },
    /** `null` means "the window's own size", which is what `viewport: null` asks Playwright for. */
    viewport: merged.viewport === undefined ? null : merged.viewport,
    /** How long a payload's scripts may run before the run reports that they did not finish. */
    payloadTimeoutMs: positive(merged.payloadTimeoutMs, 600000),
    /** How long one navigation or one DOM wait may take. */
    navigationTimeoutMs: positive(merged.navigationTimeoutMs, merged.timeoutMs ?? 30000)
  };
}

/**
 * Whether a navigation may start a run.
 *
 * THE TARGET IS NOT HERE, and it must not come back: which url a run opens, and which urls are eligible for
 * injection, are declared by the ACTIVE MANIFEST (`pages[].target`, `pages[].match`). A second list in local
 * configuration could only ever disagree with it.
 */
export function executionSettings() {
  const stored = read(SETTING_KEYS.execution, {});
  const merged = { ...(defaultConfig.execution ?? {}), ...(isPlainObject(stored) ? stored : {}) };
  return {
    runOnNavigation: merged.runOnNavigation !== false
  };
}

/** How a new automation session behaves. There is no session limit: a session exists until deleted. */
export function sessionSettings() {
  const stored = read(SETTING_KEYS.sessions, {});
  const merged = { ...(defaultConfig.sessions ?? {}), ...(isPlainObject(stored) ? stored : {}) };
  return {
    // HEADED IS THE DEFAULT, and only an explicit, validated `headless` changes it: this client drives a
    // browser an operator watches, and a missing setting must never quietly hide the window.
    defaultMode: merged.defaultMode === 'headless' ? 'headless' : 'headful'
  };
}

/**
 * How many messages a mailbox read returns by default.
 *
 * One documented limit, in the ONE settings store this application owns, so `IFY.mail.get()` and the
 * panel obey the same number: `defaultLimit` (50 unless changed) is what a call gets when it does not ask
 * for a size, and the mailbox service clamps anything above `MAIL_LIMITS.maxLimit`. A mailbox read never
 * fetches an unbounded account.
 */
export function mailSettings() {
  const stored = read(SETTING_KEYS.mail, {});
  const merged = { ...(defaultConfig.mail ?? {}), ...(isPlainObject(stored) ? stored : {}) };
  return {
    defaultLimit:
      Number.isFinite(merged.defaultLimit) && merged.defaultLimit > 0 ? Math.trunc(merged.defaultLimit) : 50
  };
}

/**
 * Applies one validated settings update.
 *
 * Every field is validated BEFORE anything is written, so a refused update changes nothing.
 * `null` clears a setting back to its default. Unknown keys are refused rather than stored.
 */
export function update(input = {}) {
  if (!isPlainObject(input)) throw new Error('a settings update must be an object');

  const supported = new Set([
    'mainUrl',
    'selectedProxy',
    'selectedPayload',
    'browser',
    'execution',
    'proxy',
    'sessions',
    'mail'
  ]);
  const unknown = Object.keys(input).filter((key) => !supported.has(key));
  if (unknown.length) throw new Error(`unsupported setting: ${unknown[0]}`);

  const plan = [];

  if (Object.prototype.hasOwnProperty.call(input, 'selectedPayload')) {
    const value = input.selectedPayload;
    if (value === null || value === '') plan.push([SETTING_KEYS.selectedPayload, null]);
    else {
      if (!isNonEmptyString(value)) throw new Error('selectedPayload must be a payload id or null');
      plan.push([SETTING_KEYS.selectedPayload, value.trim()]);
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'mainUrl')) {
    const value = input.mainUrl;
    if (value === null || value === '') plan.push([SETTING_KEYS.mainUrl, null]);
    else plan.push([SETTING_KEYS.mainUrl, normalizeMainUrl(value)]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'selectedProxy')) {
    const value = input.selectedProxy;
    if (value === null || value === '') plan.push([SETTING_KEYS.selectedProxy, null]);
    else if (!isNonEmptyString(value)) throw new Error('selectedProxy must be a proxy id or null');
    else plan.push([SETTING_KEYS.selectedProxy, value.trim()]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'browser')) {
    const value = input.browser;
    if (value !== null && !isPlainObject(value)) throw new Error('browser settings must be an object or null');
    if (value && value.headless !== undefined && typeof value.headless !== 'boolean') {
      throw new Error('browser.headless must be true or false');
    }
    for (const key of ['payloadTimeoutMs', 'navigationTimeoutMs', 'timeoutMs']) {
      if (value && value[key] !== undefined && !(Number.isFinite(value[key]) && value[key] > 0)) {
        throw new Error(`browser.${key} must be a positive number of milliseconds`);
      }
    }
    if (value && value.locale !== undefined && !isNonEmptyString(value.locale)) {
      throw new Error('browser.locale must be a locale name such as en-US');
    }
    if (value && value.timezoneId !== undefined && !isNonEmptyString(value.timezoneId)) {
      throw new Error('browser.timezoneId must be a time zone name such as Africa/Casablanca');
    }
    // A COORDINATE IS EITHER A MOROCCAN ONE OR NOT ACCEPTED. The portal decides region from it, so a value
    // outside the country is refused here — by name — instead of at launch, or worse, by the site.
    if (value && value.geolocation !== undefined && value.geolocation !== null) {
      if (!normaliseGeolocation(value.geolocation)) {
        throw new Error('browser.geolocation must be a Moroccan coordinate: { latitude, longitude, accuracy? }');
      }
    }
    plan.push([SETTING_KEYS.browser, value]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'execution')) {
    const value = input.execution;
    if (value !== null && !isPlainObject(value)) throw new Error('execution settings must be an object or null');
    // A navigation TARGET is refused by name: the active manifest declares it (`pages[].target`), and a
    // local copy would be a second source of truth that the runtime would have to choose between.
    if (value && value.targetUrl !== undefined && value.targetUrl !== null) {
      throw new Error('execution.targetUrl is not a local setting: the active payload manifest declares its pages');
    }
    if (value && value.runOnNavigation !== undefined && typeof value.runOnNavigation !== 'boolean') {
      throw new Error('execution.runOnNavigation must be true or false');
    }
    plan.push([SETTING_KEYS.execution, value]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'proxy')) {
    const value = input.proxy;
    if (value !== null && !isPlainObject(value)) throw new Error('proxy settings must be an object or null');
    // REMOVED WITH TEST PROXY: the test destination and its timeout are refused by name, so a stored
    // setting learns that it no longer exists instead of being silently ignored.
    if (value && (value.testUrl !== undefined || value.testTimeoutMs !== undefined)) {
      throw new Error('proxy.testUrl and proxy.testTimeoutMs no longer exist: a proxy is not tested');
    }
    if (value && value.rotation !== undefined && value.rotation !== null) {
      // REMOVED WITH THE SESSION'S ROTATION POLICY: a stored policy is refused by name instead of being
      // silently ignored, so an operator learns that the setting no longer exists.
      throw new Error('proxy.rotation no longer exists: proxy rotation belongs to the proxy component');
    }
    plan.push([SETTING_KEYS.proxy, value]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'sessions')) {
    const value = input.sessions;
    if (value !== null && !isPlainObject(value)) throw new Error('session settings must be an object or null');
    if (value && value.defaultMode !== undefined && !['headful', 'headless'].includes(value.defaultMode)) {
      throw new Error('sessions.defaultMode must be "headful" or "headless"');
    }
    if (value && value.maxSessions !== undefined) {
      throw new Error('sessions.maxSessions no longer exists: sessions are kept until they are deleted');
    }
    plan.push([SETTING_KEYS.sessions, value]);
  }

  if (Object.prototype.hasOwnProperty.call(input, 'mail')) {
    const value = input.mail;
    if (value !== null && !isPlainObject(value)) throw new Error('mail settings must be an object or null');
    if (value && value.defaultLimit !== undefined) {
      if (!(Number.isFinite(value.defaultLimit) && value.defaultLimit > 0 && value.defaultLimit <= 100)) {
        throw new Error('mail.defaultLimit must be a whole number between 1 and 100');
      }
    }
    plan.push([SETTING_KEYS.mail, value]);
  }

  db.tx(() => {
    for (const [key, value] of plan) {
      if (value === null) remove(key);
      else write(key, value);
    }
  });

  return publicSettings();
}

/** The settings document the local API returns. It never carries a credential. */
export function publicSettings() {
  return {
    mainUrl: { override: mainUrlOverride() },
    selectedPayload: payloadId(),
    selectedProxy: selectedProxyId(),
    browser: browserSettings(),
    execution: executionSettings(),
    sessions: sessionSettings(),
    mail: mailSettings()
  };
}
