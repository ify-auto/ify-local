/**
 * NOTIFICATION SOUNDS — the five MP3s that ship with this client, and the rules for playing them.
 *
 * THE PAYLOAD CHOOSES A LOGICAL NAME, never a filename and never a URL: `notification`, `notice`,
 * `error`, `warning`, `success`. This module is the ONE place those names become files, so no page can
 * invent a sixth sound and no event can point the panel at a remote URL. An unknown (or missing) name is
 * simply not played — it is not an error, and it never blocks the progress update it arrived with.
 *
 * EVERY PROGRESS EVENT THAT NAMES A SOUND IS HEARD. A progress report is a thing the payload SAID, so two
 * reports that happen to repeat a status word are two events, not one: a payload that reports
 * `success`/`success`/`success` for three steps plays three sounds. Suppressing a repeat would silently
 * swallow the sounds the payload attached, and the status word is not a substitute for the event — the
 * message, the numbers and the step list move while the status stays the same.
 *
 * WHAT IS *NOT* HEARD: a bookkeeping republish of the stored value (a stop reopening a finished display, a
 * cleared progress, a page repaint, a reconnect). Those frames carry `silent: true`, so a surface can tell
 * "the payload reported this" from "the record changed shape". Rendering never plays anything.
 *
 * AUTOPLAY: a browser may refuse `play()` before a user gesture. That refusal is caught and reported as a
 * result — never thrown — so a blocked sound can never stop a progress update. `prime()` is the optional
 * unlock, called once from the page's first gesture, and it is silent by construction.
 */

/** Where the local server serves the shipped sounds. */
export const AUDIO_BASE = '/media/';

/** The five logical names a progress event may ask for, and the actual file each one uses. */
export const AUDIO_FILES = Object.freeze({
  notification: 'notification.mp3',
  notice: 'notice.mp3',
  error: 'error.mp3',
  warning: 'warning.mp3',
  success: 'success.mp3'
});

/**
 * The local URL for a logical audio type, or null when this client has no such sound.
 *
 * @param {unknown} type
 * @returns {string|null}
 */
export function audioUrl(type) {
  if (typeof type !== 'string') return null;
  // The request is a logical name, so case and surrounding whitespace are not part of it.
  const key = type.trim().toLowerCase();
  const file = Object.prototype.hasOwnProperty.call(AUDIO_FILES, key) ? AUDIO_FILES[key] : null;
  return file ? `${AUDIO_BASE}${file}` : null;
}

/** The status a progress object displays, or null. Never a lifecycle state. */
export function progressStatusOf(progress) {
  if (typeof progress?.status !== 'string') return null;
  const status = progress.status.trim();
  return status ? status : null;
}

/**
 * Whether a progress event is eligible to play a sound.
 *
 * EVERY event that names a sound the client ships is eligible — a repeated status is a second event, not a
 * duplicate (see the module note). The event's own `audio` is the whole input, so a frame the panel
 * republished to announce a stored change is heard too; `silent` frames are the caller's own concern
 * (`silentProgress(event)` below states that rule once).
 *
 * @param {{status?: unknown, audio?: unknown}|null} progress
 * @returns {boolean}
 */
export function shouldPlayProgressAudio(progress) {
  return audioUrl(progress?.audio) !== null;
}

/**
 * Whether one stream frame is a BOOKKEEPING republish (a stop reopening a finished display, an explicit
 * clear) rather than something the payload reported. Such a frame updates the card and plays nothing.
 *
 * @param {{silent?: unknown}|null} event - the `session.progress` frame
 * @returns {boolean}
 */
export function silentProgress(event) {
  return event?.silent === true;
}

/**
 * The shared audio service: one element per sound, reused for every render and every event.
 *
 * @param {{AudioCtor?: typeof Audio}} [options]
 */
export function createAudioService({ AudioCtor = globalThis.Audio } = {}) {
  /** url -> Audio. Created on first USE, never per render. */
  const elements = new Map();
  let primed = false;

  function elementFor(type) {
    const url = audioUrl(type);
    if (!url || typeof AudioCtor !== 'function') return null;
    if (!elements.has(url)) {
      const audio = new AudioCtor(url);
      audio.preload = 'auto';
      elements.set(url, audio);
    }
    return elements.get(url);
  }

  /**
   * Plays one sound. Resolves to a result, never rejects.
   *
   * @param {unknown} type - the payload's logical name
   * @returns {Promise<{ok: true}|{ok: false, reason: string, error?: string}>}
   */
  async function play(type) {
    const audio = elementFor(type);
    if (!audio) return { ok: false, reason: 'unknown_type' };
    try {
      // A sound is always audible; `prime()` may still be flipping its own elements back from muted.
      audio.muted = false;
      audio.currentTime = 0;
      await audio.play();
      return { ok: true };
    } catch (error) {
      // NotAllowedError is the autoplay refusal a gesture can clear. A decode, unsupported
      // source or interrupted play is not fixed by another gesture, so it is a different reason
      // and the notification center will not queue it for a retry.
      return {
        ok: false,
        reason: error?.name === 'NotAllowedError' ? 'blocked' : 'unavailable',
        error: error?.name ?? String(error)
      };
    }
  }

  /**
   * Silently unlocks the elements on the first user gesture.
   *
   * Muted playback is permitted by the autoplay policy and produces no sound; pausing immediately after
   * leaves the five elements usable for the stream-driven notifications that follow. Run once.
   */
  function prime() {
    if (primed) return { ok: true, primed: false };
    primed = true;
    for (const type of Object.keys(AUDIO_FILES)) {
      const audio = elementFor(type);
      if (!audio) continue;
      // Never prime over an audible sound: muting it here would cut off a notification that
      // started before this gesture. The element is already unlocked; it needs no priming.
      if (audio.paused === false && audio.muted === false) continue;
      try {
        audio.muted = true;
        const started = audio.play();
        if (started && typeof started.then === 'function') {
          started
            .then(() => {
              // A page may have started an UNMUTED sound on this same element while the muted
              // priming play was resolving. Never pause that sound: only reset an element that
              // is still in its muted priming state.
              if (audio.muted) {
                audio.pause();
                audio.currentTime = 0;
              }
              audio.muted = false;
            })
            .catch(() => {
              audio.muted = false;
            });
        } else {
          if (audio.muted) {
            audio.pause();
            audio.currentTime = 0;
          }
          audio.muted = false;
        }
      } catch {
        audio.muted = false;
      }
    }
    return { ok: true, primed: true };
  }

  return { play, prime, urlFor: audioUrl };
}
