/**
 * THE BROWSER IFY DRIVES, AND THE PERSISTENT PROFILE ONE SESSION OWNS.
 *
 * Playwright launches the INSTALLED Google Chrome (`channel: 'chrome'`), and every session owns ONE
 * persistent user-data directory named after its session id:
 *
 *   IFY profile A
 *     ├── Session 1 → <root>/SESSION-XXXXXXXX  (Chrome profile 1)
 *     ├── Session 2 → <root>/SESSION-YYYYYYYY  (Chrome profile 2)
 *     └── Session 3 → …
 *
 * THE RULES THIS MODULE EXISTS FOR
 *
 *   1. The browser is Google Chrome. `channel: 'chrome'` is the default, and an operator may name an
 *      explicit binary with `CHROME_EXECUTABLE_PATH`; a configured path that does not exist is an
 *      ERROR that names it, never a silent fall back to another browser.
 *   2. A session's directory is derived from its id and nothing else, so the words in the path can
 *      never come from a request. The same session always resolves to the same directory — that is
 *      what makes a STOP preserve the browser data and the next START reuse it.
 *   3. A directory in use by a RUNNING browser is refused (`profile_busy`), never worked around: two
 *      Chrome processes on one profile corrupt it.
 *   4. A STALE lock left by an abnormal termination is cleared before a launch, and only when the
 *      process that wrote it is gone.
 *   5. Removal is guarded: only a directory DIRECTLY under the configured root and named like a
 *      session can be removed, so a corrupted row cannot point at `C:\`.
 *
 * Nothing here launches anything: `manager.js` does, with the options built here.
 */

import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { chromeProfileDir as defaultProfileRoot, configDir as defaultConfigDir } from '../paths.js';

/** The environment variable names this client answers to, in one place. */
export const CHROME_ENV = Object.freeze({
  executable: 'CHROME_EXECUTABLE_PATH',
  profileRoot: 'CHROME_PROFILE_ROOT'
});

/** Structured refusals, in the shape every other module uses. */
export const CHROME_ERRORS = Object.freeze({
  missing: 'chrome_missing',
  invalid_session_id: 'invalid_session_id',
  profile_create_failed: 'chrome_profile_create_failed',
  profile_busy: 'profile_busy',
  profile_outside_root: 'chrome_profile_outside_root',
  profile_remove_failed: 'chrome_profile_remove_failed',
  launch_failed: 'chrome_launch_failed'
});

/**
 * The ONLY shape a session id may have, and therefore the only shape a directory name may have.
 *
 * `store.newSessionId()` generates `SESSION-XXXXXXXX`; nothing else is accepted, so a path can never
 * be derived from anything a caller supplied.
 */
export const SESSION_PROFILE_PATTERN = /^SESSION-[0-9A-Z]{6,16}$/;

/** Chrome's own single-instance files, in the profile directory it was given. */
const LOCK_FILES = Object.freeze(['SingletonLock', 'SingletonSocket', 'SingletonCookie']);

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');


/**
 * The Chrome binary this client runs, or the reason it cannot be run.
 *
 * Checked BEFORE every launch, so a typo in `.env` is a clear refusal instead of a driver exception
 * from inside Playwright.
 */
export function resolveChromeExecutable({ executable = process.env[CHROME_ENV.executable], exists = existsSync } = {}) {
  const path = trimmed(executable);
  // No path configured: `channel: 'chrome'` asks Playwright for the installed Google Chrome, which is
  // the default this client is specified to run.
  if (!path) return { ok: true, executablePath: null, source: 'channel' };
  if (!isAbsolute(path)) {
    return refusal(CHROME_ERRORS.missing, `the configured Chrome executable must be an absolute path: ${path}`, {
      executablePath: path
    });
  }
  let present = false;
  try {
    present = exists(path) === true;
  } catch {
    present = false;
  }
  if (!present) {
    return refusal(CHROME_ERRORS.missing, `the configured Chrome executable does not exist: ${path}`, {
      executablePath: path
    });
  }
  return { ok: true, executablePath: path, source: 'env' };
}

/** The profile ROOT every session directory lives under (`CHROME_PROFILE_ROOT` or `<data>/chrome-profiles`). */
export function resolveProfileRoot({ root = process.env[CHROME_ENV.profileRoot], fallback = defaultProfileRoot } = {}) {
  const configured = trimmed(root);
  if (!configured) return fallback;
  return resolve(configured);
}

/** The directory ONE session owns: the root plus its id, and nothing else. */
export function sessionProfileDir({ root = defaultProfileRoot, sessionId } = {}) {
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (!SESSION_PROFILE_PATTERN.test(id)) return null;
  if (!trimmed(root)) return null;
  return join(root, id);
}

/**
 * WHERE THE BROWSER LAYER REMEMBERS WHAT EACH CHROME BUILD CALLS ITSELF.
 *
 * A CACHE, not a setting: it holds what the browser said about itself (`Browser.getVersion`), and its one
 * job is to exist BEFORE the next launch, so a headless session announces the windowed name from its very
 * first request — including a popup's server redirect, which is the one request a per-page override cannot
 * reach (`tools/probe-popup.mjs` measured it). Losing the file costs one launch that has to learn again;
 * nothing a session does depends on it.
 */
export function agentCacheFile({ dir = defaultConfigDir } = {}) {
  return join(dir, 'browser-agent.json');
}

/** The learned agents on disk, keyed by launch identity: `{ 'channel:chrome': { build, agent } }`. */
export function readAgentCache({ file = agentCacheFile(), read = readFileSync } = {}) {
  try {
    const parsed = JSON.parse(String(read(file, 'utf8')));
    const stored = parsed && typeof parsed === 'object' && parsed.agents && typeof parsed.agents === 'object' ? parsed.agents : null;
    if (!stored) return {};
    const agents = {};
    for (const [identity, entry] of Object.entries(stored)) {
      if (entry && typeof entry.build === 'string' && entry.build && typeof entry.agent === 'string' && entry.agent) {
        agents[identity] = { build: entry.build, agent: entry.agent };
      }
    }
    return agents;
  } catch {
    // Absent, unreadable, or not ours: the cache is simply empty.
    return {};
  }
}

/** Writes the cache back, best effort — a read-only data directory must never stop a session. */
export function writeAgentCache({ agents, file = agentCacheFile(), write = writeFileSync, mkdir = mkdirSync } = {}) {
  try {
    mkdir(dirname(file), { recursive: true });
    write(file, `${JSON.stringify({ version: 1, agents: agents ?? {} }, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Establishes a session's directory. IDEMPOTENT BY DESIGN: creating a session prepares its directory,
 * and starting a session that was stopped before reuses the one that already holds its cookies.
 */
export function ensureSessionProfile({ root = defaultProfileRoot, sessionId, mkdir = mkdirSync } = {}) {
  const dir = sessionProfileDir({ root, sessionId });
  if (!dir) {
    return refusal(CHROME_ERRORS.invalid_session_id, `not a session id: ${String(sessionId ?? '')}`, {
      sessionId: sessionId ?? null
    });
  }
  try {
    mkdir(dir, { recursive: true });
  } catch (error) {
    return refusal(
      CHROME_ERRORS.profile_create_failed,
      `the session's browser profile directory could not be created: ${dir}`,
      { dir, detail: String(error?.message ?? error).slice(0, 200) }
    );
  }
  return { ok: true, sessionId, dir };
}

/** Whether `dir` is a session directory DIRECTLY under `root` — the only thing removal may touch. */
export function isSessionProfileDir({ dir, root } = {}) {
  if (!trimmed(dir) || !trimmed(root)) return false;
  const resolvedRoot = resolve(root);
  const resolvedDir = resolve(dir);
  if (resolvedDir === resolvedRoot) return false;
  if (!resolvedDir.startsWith(resolvedRoot + sep)) return false;
  if (resolvedDir.slice(resolvedRoot.length + 1).includes(sep)) return false;
  return SESSION_PROFILE_PATTERN.test(basename(resolvedDir));
}

/**
 * Removes ONE session's directory, safely and idempotently.
 *
 * - a path that is not a session directory under the root is REFUSED, which is what keeps a corrupted
 *   row from deleting something else;
 * - a missing directory is a SUCCESS (`missing: true`): the goal is "it does not exist";
 * - a directory a RUNNING browser still holds is refused by the caller (`manager.js`) before this is
 *   reached — a stop never deletes browser data, only a delete does.
 */
export async function removeSessionProfile({ dir, root = defaultProfileRoot, remove = rm } = {}) {
  if (!isSessionProfileDir({ dir, root })) {
    return refusal(CHROME_ERRORS.profile_outside_root, 'that directory is not a session profile under the profile root', {
      dir: dir ?? null
    });
  }
  try {
    await remove(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
    return { ok: true, removed: true, dir };
  } catch (error) {
    return refusal(CHROME_ERRORS.profile_remove_failed, 'the browser profile directory could not be removed', {
      dir,
      detail: String(error?.message ?? error).slice(0, 200)
    });
  }
}

/** Synchronously discards a directory a session creation ALLOCATED but never used (a later refusal). */
export function discardSessionProfile({ dir, root = defaultProfileRoot, remove = rmSync } = {}) {
  if (!isSessionProfileDir({ dir, root })) {
    return refusal(CHROME_ERRORS.profile_outside_root, 'that directory is not a session profile under the profile root', {
      dir: dir ?? null
    });
  }
  try {
    remove(dir, { recursive: true, force: true });
    return { ok: true, removed: true, dir };
  } catch (error) {
    return refusal(CHROME_ERRORS.profile_remove_failed, 'the browser profile directory could not be removed', {
      dir,
      detail: String(error?.message ?? error).slice(0, 200)
    });
  }
}

/** Whether a recorded lock owner (`hostname-pid`) is still alive on THIS host. */
function ownerAlive(owner) {
  const text = trimmed(owner);
  const separator = text.lastIndexOf('-');
  if (separator <= 0) return true; // An unreadable owner is treated as alive: never delete blindly.
  const host = text.slice(0, separator);
  const pid = Number(text.slice(separator + 1));
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const thisHost = trimmed(process.env.COMPUTERNAME) || trimmed(process.env.HOSTNAME);
  if (host && thisHost && host.toLowerCase() !== thisHost.toLowerCase()) {
    // Another machine wrote it (a shared drive). Its liveness cannot be known from here.
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Clears a SINGLE-INSTANCE lock a crashed Chrome left behind.
 *
 * Chrome creates `SingletonLock` (a symlink to `hostname-pid`) while a profile is open. After an
 * abnormal termination the symlink can survive, and Chrome then refuses to start on that profile. The
 * lock is removed ONLY when its recorded owner is gone; an unreadable or foreign owner is left alone,
 * because deleting the lock of a live browser is the one thing that must never happen.
 */
export function releaseStaleLock({
  dir,
  exists = existsSync,
  link = readlinkSync,
  remove = unlinkSync,
  alive = ownerAlive
} = {}) {
  if (!trimmed(dir)) return { ok: true, released: false };
  const lock = join(dir, 'SingletonLock');
  let present = false;
  try {
    present = exists(lock) === true;
  } catch {
    present = false;
  }
  if (!present) return { ok: true, released: false };

  let owner = '';
  try {
    owner = String(link(lock) ?? '');
  } catch {
    owner = '';
  }
  if (alive(owner) === true) {
    return { ok: true, released: false, busy: true, owner: owner || null };
  }

  for (const name of LOCK_FILES) {
    try {
      remove(join(dir, name));
    } catch {
      // A lock file that cannot be removed is reported by the launch that follows, never invented here.
    }
  }
  return { ok: true, released: true, owner: owner || null };
}


/**
 * The proxy Playwright takes, from the proxy record this client already stores.
 *
 * `null` when the session has no proxy — the caller must then pass NO `proxy` option at all, which is
 * what keeps the default egress direct. Authentication is preserved when the record carries it.
 *
 * @param {object|null} connection - a proxy record from `../proxy/index.js`
 */
export function playwrightProxy(connection) {
  if (!connection || typeof connection !== 'object') return null;
  const server = trimmed(connection.server);
  if (!server) return null;
  const proxy = { server };
  const username = trimmed(connection.username);
  const password = typeof connection.password === 'string' ? connection.password : '';
  if (username || password) {
    proxy.username = username;
    proxy.password = password;
  }
  const bypass = trimmed(connection.bypass);
  if (bypass) proxy.bypass = bypass;
  return proxy;
}

/**
 * The observable browser settings, with the shipped defaults this architecture is specified with.
 *
 * THE REGION THE PORTAL EXPECTS IS MOROCCO, and a page can read that from four different signals. All four
 * are set here, because a site that answers "we're unable to initialize the application for your region"
 * is checking at least one of them:
 *
 *   `timezoneId`   the page's clock           Africa/Casablanca
 *   `locale`       `navigator.language`, `Intl…locale` and `Accept-Language`   en-MA (English UI text,
 *                  Moroccan region — NOT en-US, which announces the United States)
 *   `geolocation`  `getCurrentPosition()`     Casablanca's coordinates, granted below
 *   `permissions`  the grant that makes the above answer instead of erroring
 *
 * The language stays ENGLISH on purpose: the payload automates English labels, and only the REGION has to
 * be Morocco.
 */
export const LAUNCH_DEFAULTS = Object.freeze({
  headless: false,
  viewport: null,
  locale: 'en-MA',
  timezoneId: 'Africa/Casablanca',
  geolocation: Object.freeze({ latitude: 33.5731, longitude: -7.5898, accuracy: 100 }),
  permissions: Object.freeze(['geolocation'])
});

/** Morocco's own bounding box, used to refuse a coordinate that is not in the country at all. */
export const MOROCCO_BOUNDS = Object.freeze({
  latitude: [27.6, 35.98],
  longitude: [-13.3, -0.95]
});

/**
 * A usable `geolocation` option, or null.
 *
 * Playwright refuses a malformed coordinate at launch, so a stored value is checked first: numbers, inside
 * the planet, and inside Morocco — a session that reports Paris would fail the portal's own check just as
 * surely as one that reports nothing.
 */
export function normaliseGeolocation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const latitude = Number(value.latitude);
  const longitude = Number(value.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  if (latitude < MOROCCO_BOUNDS.latitude[0] || latitude > MOROCCO_BOUNDS.latitude[1]) return null;
  if (longitude < MOROCCO_BOUNDS.longitude[0] || longitude > MOROCCO_BOUNDS.longitude[1]) return null;
  const accuracy = Number.isFinite(Number(value.accuracy)) && Number(value.accuracy) > 0 ? Number(value.accuracy) : 100;
  return { latitude, longitude, accuracy };
}

/**
 * Whether a time zone NAME is one this machine's ICU understands.
 *
 * Playwright hands `timezoneId` to Chrome and Chrome refuses an unknown zone at launch, which would turn a
 * typo in a setting into a session that cannot start. The check is done here, with the same ICU data the
 * browser process uses, so a bad value can fall back to the documented default instead.
 */
export function isValidTimeZone(value) {
  const name = trimmed(value);
  if (!name) return false;
  try {
    // Throws `RangeError` for a name ICU does not know.
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The time zone a launch uses: the configured name when it is valid, otherwise `Africa/Casablanca`. */
export function resolveTimeZone(value) {
  return isValidTimeZone(value) ? trimmed(value) : LAUNCH_DEFAULTS.timezoneId;
}

/**
 * The locale a launch uses: the configured one when ICU accepts it, otherwise the Moroccan default.
 *
 * AN EXPLICIT LOCALE IS HONOURED AS GIVEN — an operator who sets `fr-FR` asked for French, and this function
 * does not quietly rewrite it. Only the DEFAULT names Morocco, which is what makes an untouched
 * installation present the region the portal expects.
 */
export function resolveLocale(value) {
  const name = trimmed(value);
  if (!name) return LAUNCH_DEFAULTS.locale;
  try {
    // A locale ICU does not understand is refused here rather than by Chrome at launch.
    new Intl.DateTimeFormat(name);
  } catch {
    return LAUNCH_DEFAULTS.locale;
  }
  return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(name) ? name : LAUNCH_DEFAULTS.locale;
}

/**
 * THE LANGUAGE PREFERENCE LIST a real browser would send for `locale`: the regional tag first, then its
 * base language.
 *
 * `en-MA` is one entry of Chrome's preference list, not a whole browser profile: a person who uses English
 * with Morocco as their region sends `en-MA, en` and the browser adds `;q=0.9` itself. THIS IS THE FIX FOR
 * A LIVE BLOCK: announcing `en-MA` ALONE (no base language, no quality value) is a shape no browser
 * produces, and the portal's fraud check flagged the session after some requests because of it.
 */
export function languageList(locale) {
  const tag = resolveLocale(locale);
  const [base] = tag.split('-');
  return base && base !== tag ? [tag, base] : [tag];
}

/** The same list as one `--accept-lang` value: `en-MA,en`. Chrome formats the header's q-values itself. */
export function acceptLanguage(locale) {
  return languageList(locale).join(',');
}

/**
 * THE PLAYWRIGHT OPTIONS FOR ONE SESSION.
 *
 * Exactly the documented set: `channel: 'chrome'`, the automation flag removed, the automation blink
 * feature disabled, no viewport override, the fixed time zone, the language profile, and `proxy` ONLY when
 * the session has one. Nothing else is added: an unrelated launch flag changes what a site can measure,
 * and this client is not in the business of pretending to be something it is not.
 *
 * THE REGION IS MOROCCO, and that is decided by four options, not one: `timezoneId` (the clock), the
 * language profile (`navigator.language`, `navigator.languages`, `Accept-Language`), `geolocation` (what
 * `getCurrentPosition` answers) and `permissions` (the grant that lets it answer at all, instead of failing
 * the way a site's region gate reports "unable to initialize the application for your region").
 *
 * WHY THERE IS NO PLAYWRIGHT `locale` OPTION, and this is the whole point of the two flags below: the
 * `locale` option makes Playwright override the language itself, and it sends `Accept-Language: en-MA`
 * with a single-entry `navigator.languages` — an impossible browser, flagged by the portal's own fraud
 * check after a few requests. Chrome's own `--accept-lang` produces exactly what a real user's browser
 * sends (`en-MA,en;q=0.9`, `navigator.languages = ['en-MA', 'en']`) with no script patching at all.
 *
 * AND NO `--no-sandbox`. Playwright disables Chrome's sandbox by default, which (a) makes Chrome show
 * "You are using an unsupported command-line flag: --no-sandbox", (b) leaves the renderer unsandboxed, and
 * (c) launches a browser configured in a way no visitor's browser is. `chromiumSandbox: true` keeps the
 * sandbox on, and `--no-sandbox` is listed in `ignoreDefaultArgs` so it can never be re-added.
 *
 * `userAgent` IS A SWITCH, NOT A PATCH — and it is the ONLY way to correct a headless browser for every
 * request it makes. MEASURED (`tools/probe-popup.mjs`, one headless launch, one popup opened exactly as the
 * payload opens the consent link):
 *
 *   the portal page                       Chrome/158.0.0.0
 *   the popup's first request             Chrome/158.0.0.0     (the per-page CDP override holds)
 *   the popup's redirect hop              HeadlessChrome/…     ← the browser's own header, no override
 *   the popup's favicon after that hop    Chrome/158.0.0.0
 *
 * Playwright drives the user agent per PAGE (`Emulation.setUserAgentOverride`, see `manager.js`), and a
 * popup is attached AFTER it starts navigating, so whatever the page requests in between — a server
 * redirect above all — announces the browser as headless. The consent link is exactly such a redirect, so
 * the one request a site's guard reads is the one that says `HeadlessChrome`. `--user-agent` is applied by
 * the browser process itself, so it covers the redirect hop, the favicon and the popup at once.
 *
 * The string is NEVER built from a template: the caller passes the agent the browser reported of its own
 * accord (`Browser.getVersion`), so it cannot become a lie the day Chrome updates.
 */
export function launchOptions({
  headless = LAUNCH_DEFAULTS.headless,
  proxy = null,
  executablePath = null,
  settings = {},
  userAgent = null
} = {}) {
  const configured = settings && typeof settings === 'object' ? settings : {};
  const languages = languageList(configured.locale);
  const agent = typeof userAgent === 'string' && userAgent ? userAgent : null;
  const options = {
    headless: headless === true,
    // THE INSTALLED GOOGLE CHROME — never Playwright's bundled Chromium.
    channel: 'chrome',
    // THE BROWSER A PERSON WOULD RUN: Chrome's own sandbox, and neither of the flags that announce control.
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--enable-automation', '--no-sandbox'],
    args: [
      // THE BROWSER'S OWN LANGUAGE, so Chrome's own requests agree with `navigator.language`.
      `--lang=${languages[languages.length - 1]}`,
      // THE PREFERENCE LIST: the region first, its base language second. This is what produces both
      // `Accept-Language: en-MA,en;q=0.9` and `navigator.languages = ['en-MA','en']`.
      `--accept-lang=${languages.join(',')}`,
      // `navigator.webdriver` IS CLEARED THE WAY CHROME CLEARS IT, in the engine, not in the page.
      //
      // MEASURED (tools/probe-guard.mjs): Playwright drives Chrome over CDP, and a CDP-controlled browser
      // reports `navigator.webdriver === true` even with `--enable-automation` removed. The client used to
      // answer `false` from a document-start script — which is exactly what a bot guard looks for: it reads
      // `Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get` and sees a JAVASCRIPT
      // function where every real Chrome has a native accessor, so a value of `false` with a non-native
      // getter is a confession. With this blink feature off the engine itself reports `false` and the
      // accessor stays native — the browser is then indistinguishable from one a person launched.
      '--disable-blink-features=AutomationControlled',
      // A HEADLESS BROWSER WITHOUT A WINDOW IS A SHAPE NO VISITOR HAS: its viewport is 800x600, its
      // layout is the site's smallest one, and a login form that fits a real window does not fit it. The
      // window size is what a person's browser has, so headless gets the same one.
      ...(headless === true ? ['--window-size=1280,900'] : []),
      // THE HEADLESS NAME, CORRECTED BY THE BROWSER ITSELF — every request, redirect hops included (see the
      // note above). Only a headless launch has a name to correct, and only the caller that has heard the
      // browser's own agent can pass one.
      ...(headless === true && agent ? [`--user-agent=${agent}`] : [])
    ],
    viewport: configured.viewport === undefined ? LAUNCH_DEFAULTS.viewport : configured.viewport,
    timezoneId: resolveTimeZone(configured.timezoneId),
    geolocation: { ...(normaliseGeolocation(configured.geolocation) ?? LAUNCH_DEFAULTS.geolocation) },
    // WITHOUT THIS GRANT `getCurrentPosition()` answers with an error, and a region gate reads that error as
    // "we do not know where you are" — which is exactly the refusal this client must not produce.
    permissions: [...LAUNCH_DEFAULTS.permissions]
  };
  if (executablePath) {
    // An explicit binary replaces `channel`: Playwright refuses both at once, and the operator's path
    // is the more specific instruction.
    delete options.channel;
    options.executablePath = executablePath;
  }
  const proxyOptions = playwrightProxy(proxy);
  if (proxyOptions) options.proxy = proxyOptions;
  return options;
}

