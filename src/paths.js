/**
 * Where everything lives at runtime.
 *
 * Mirrors `server/src/paths.js`: every mutable location is relocatable by an environment
 * variable, and every default lives inside `local/` so a fresh clone works with no setup.
 *
 *   LOCAL_DATA_DIR  the whole local state directory          (default local/data)
 *   LOCAL_DB        the SQLite file itself                   (default <data>/ify-local.db)
 *   MAIN_URL        the main-server base URL override        (see ./config/main-server.js)
 *   LOCAL_HOST      the local control API bind address       (default 127.0.0.1)
 *   LOCAL_PORT      the local control API port               (default 4319)
 *
 * Nothing generated lives in version control: the database, the downloaded payloads, the
 * logs and the browser profile directory are all under `data/`, which is git-ignored.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** The `local/` directory. */
export const localRoot = resolve(here, '..');

const fromEnv = (name, fallback) => (process.env[name] ? resolve(process.env[name]) : fallback);

/** The mutable local state directory. */
export const dataDir = fromEnv('LOCAL_DATA_DIR', resolve(localRoot, 'data'));

/** The SQLite file holding payload metadata, configuration records and session history. */
export const databaseFile = fromEnv('LOCAL_DB', resolve(dataDir, 'ify-local.db'));

/** Downloaded payload content, one directory per `<id>/<version>`. */
export const payloadDir = resolve(dataDir, 'payloads');

/** Local logs. */
export const logDir = resolve(dataDir, 'logs');

/**
 * Where local secrets live: the Gmail token-encryption key, and nothing else.
 *
 * It is OUTSIDE the database on purpose. A SQLite file is copied and backed up casually; its
 * ciphertext must not be readable by whoever holds a copy, so the key is a separate file in
 * `data/config/` that the operator can protect (and delete, which invalidates every stored token).
 * The directory is created on first use by the module that needs it, never here.
 */
export const configDir = resolve(dataDir, 'config');

/**
 * Where the DISPOSABLE Chrome user data directories live.
 *
 * One directory per session, named after the session id, created before the browser starts and removed
 * only when that session is deleted. It is inside `data/` by default so a clone needs no setup, and it
 * is relocatable because a profile can be large: point `CHROME_PROFILE_ROOT` at another disk.
 *
 * This is NOT the operator's own Chrome profile. IFY never reads, writes or locks that one.
 */
export const chromeProfileDir = fromEnv('CHROME_PROFILE_ROOT', resolve(dataDir, 'chrome-profiles'));

/**
 * The ONE persistent Chrome profile the Google Console session uses.
 *
 * It is where the operator signs in to Google ONCE, and what later audience/console operations reuse. It
 * is a DEDICATED profile — never the operator's own Chrome profile (Chrome 136+ refuses remote debugging
 * against a default user-data-dir, and automating a person's real profile is exactly what this must not
 * do). Nothing here is copied from that profile; the session starts empty and the operator signs in.
 *
 * Stored under IFY's private data directory, like every other piece of local state.
 */
export const googleConsoleProfileDir = fromEnv(
  'GOOGLE_CONSOLE_PROFILE_ROOT',
  resolve(dataDir, 'google-console', 'profile')
);

/** The Gmail token-encryption key. Generated once, 0600 where the platform supports it. */
export const gmailKeyFile = fromEnv('LOCAL_GMAIL_KEY_FILE', resolve(configDir, 'gmail.key'));

/**
 * The key that seals the SAVED BLS access key at rest.
 *
 * Separate from the Gmail key on purpose: revoking one must not invalidate the other, and an operator
 * who deletes this single file forgets the saved sign-in without touching the mailbox.
 */
export const accessKeyFile = fromEnv('LOCAL_ACCESS_KEY_FILE', resolve(configDir, 'access-key.key'));

/**
 * The key that seals the configured TELEGRAM BOT TOKEN at rest.
 *
 * A third file, for the same reason the first two are separate: forgetting the bot token must not
 * invalidate a mailbox or a saved sign-in, and deleting this one file is a working "disconnect
 * Telegram". The token itself is never written to the database in clear text.
 */
export const telegramKeyFile = fromEnv('LOCAL_TELEGRAM_KEY_FILE', resolve(configDir, 'telegram.key'));

/** The static control surface served by the local HTTP server. */
export const publicDir = resolve(localRoot, 'public');

/**
 * The IFY avatar uploaded to a newly connected bot.
 *
 * It is the SAME shipped brand asset the page shows, resized once to a square 512×512 JPEG at build
 * time — Telegram accepts a static profile photo only as a JPG, and the full-resolution wordmark is
 * larger than a bot profile needs. Nothing is generated at runtime and no placeholder is ever used:
 * if this file cannot be read, branding reports that instead of pretending it succeeded.
 */
export const telegramBrandLogoFile = fromEnv(
  'LOCAL_TELEGRAM_LOGO_FILE',
  resolve(publicDir, 'assets', 'brand', 'ify-bot.jpg')
);

/**
 * The notification sounds shipped with the panel (read-only, served under `/media/<name>.mp3`).
 *
 * A static asset of the repository, never generated and never user-supplied: the server serves only the
 * fixed set of names its route allows, so no path can escape this directory.
 */
export const mediaDir = resolve(localRoot, 'src', 'media');

/**
 * Where a profile's uploaded file variables live.
 *
 * One directory per local profile (`<data>/media/files/<profile-id>/`), with the file itself named
 * by this server rather than by the upload. The manifest declares a variable of `type: "file"`;
 * the contents live here and only a small reference lives in `profile_data`.
 */
export const uploadedFilesDir = resolve(dataDir, 'media', 'files');

/** The shipped defaults (`config/default.json`). Read once; never written. */
export const defaultConfig = JSON.parse(readFileSync(resolve(localRoot, 'config', 'default.json'), 'utf8'));
