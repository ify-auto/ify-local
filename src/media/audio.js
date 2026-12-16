/**
 * THE SOUNDS THIS CLIENT SHIPS — one definition, used by the two places that must agree.
 *
 * A payload asks for a sound by a LOGICAL NAME in a progress event (`data.audio`), never by a file name,
 * a path or a URL. Two surfaces have to honour exactly the same list:
 *
 *   - the local server: `server.js` serves `/media/<file>` for a fixed set of files, and
 *     `session/progress.js` keeps a progress event's `audio` only when it names one of these;
 *   - the cPanel: `public/js/core/audio.js` turns the same name into the URL it plays.
 *
 * The server may not decide WHICH sound a workflow moment deserves — that is the payload's decision, made
 * where the moment happens and carried in the event. This module only answers "is this a sound this client
 * has, and which file is it", so no request and no event can point the panel at anything else.
 *
 * `warning` is kept although it is not part of the current vocabulary: `warning.mp3` ships, and payloads
 * released before the eleven-name contract asked for it on a skipped step. Dropping it would silence a sound
 * an installed payload still requests, for no safety gained — the file is ours either way.
 */

/** The sound names a progress event may ask for. */
export const AUDIO_TYPES = Object.freeze([
  "success",
  "accept",
  "done",
  "next",
  "in",
  "out",
  "deny",
  "error",
  "stuck",
  "notice",
  "notification",
]);

/** Names an older payload may still request. Accepted, never advertised. */
export const LEGACY_AUDIO_TYPES = Object.freeze(["warning"]);

/** Every name this client can play, in the order a surface lists them. */
export const AUDIO_NAMES = Object.freeze([
  ...AUDIO_TYPES,
  ...LEGACY_AUDIO_TYPES,
]);

/** name → file. The one mapping; a file exists for every entry. */
export const AUDIO_FILES = Object.freeze(
  Object.fromEntries(AUDIO_NAMES.map((name) => [name, `${name}.mp3`])),
);

/** The file names the `/media/:file` route may serve. Nothing else is reachable. */
export const MEDIA_FILES = Object.freeze(
  new Set(Object.values(AUDIO_FILES)).add("warning.mp3"),
);

/**
 * A supported sound name, normalized, or null.
 *
 * Case and surrounding whitespace are not part of a logical name. Anything else — a path, a URL, a file
 * name, an unsupported word — is NOT a sound, and the caller decides what to do about that (the progress
 * normalizer drops it; the route answers 404).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function audioTypeOf(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  if (!name) return null;
  // A file name is not a logical name, even when the file is ours: the mapping has one direction.
  if (name.includes(".") || name.includes("/") || name.includes("\\"))
    return null;
  return Object.prototype.hasOwnProperty.call(AUDIO_FILES, name) ? name : null;
}

/**
 * The file a supported logical name plays, or null.
 * @param {unknown} value
 * @returns {string|null}
 */
export function audioFile(value) {
  const name = audioTypeOf(value);
  return name ? AUDIO_FILES[name] : null;
}

/**
 * Whether one file name may be served by the `/media` route.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isMediaFile(value) {
  return typeof value === "string" && MEDIA_FILES.has(value);
}
