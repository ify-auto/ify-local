/**
 * NOTIFICATION SOUNDS — the MP3s that ship with this client, and the rules for playing them.
 *
 * THE PAYLOAD CHOOSES A LOGICAL NAME, never a filename and never a URL. The vocabulary is fixed here (and
 * in `src/media/audio.js`, which the server validates against): `success`, `accept`, `done`, `next`, `in`,
 * `out`, `deny`, `error`, `stuck`, `notice`, `notification` — plus `warning`, which older payloads still ask
 * for and whose file still ships. This module is the ONE place those names become files, so no page can
 * invent a twelfth sound and no event can point the panel at a remote URL. An unknown (or missing) name is
 * simply not played — it is not an error, and it never blocks the progress update it arrived with.
 *
 * ONE SOUND PER EVENT, AND THE SAME SOUND NEVER LAYERS ITSELF. A progress report is a thing the payload
 * SAID, so two reports that happen to repeat a status word are two events: a payload that reports
 * `success`/`success` for two steps plays its sound for each. What is NOT heard twice is the SAME event: the
 * server marks a bookkeeping republish `silent` (a stop reopening a finished display, a clear, a reconnect, a
 * page repaint), and the page only calls `play()` for a frame that actually changed the record — so a
 * re-delivered frame is never heard again.
 *
 * THE PLAYBACK POLICY, stated once: a sound that names the one already playing RESTARTS it (the newest event
 * is the one that matters, and four skipped steps do not stack four copies of the same refusal); a DIFFERENT
 * sound plays immediately, beside it, because it carries different information and delaying it would report
 * the workflow later than it happened. Nothing waits in a queue, so no sound plays after the moment it
 * describes — and a refused or failing sound is a result, never an interruption of the progress it came with.
 *
 * AUTOPLAY: a browser may refuse `play()` before a user gesture. That refusal is caught and reported as a
 * result — never thrown — so a blocked sound can never stop a progress update. `prime()` is the optional
 * unlock, called once from the page's first gesture, and it is silent by construction.
 */

/** Where the local server serves the shipped sounds. */
export const AUDIO_BASE = '/media/';

/** The sound names a progress event may ask for — the same list the server validates. */
export const AUDIO_TYPES = Object.freeze([
  'success',
  'accept',
  'done',
  'next',
  'in',
  'out',
  'deny',
  'error',
  'stuck',
  'notice',
  'notification'
]);

/** Names an older payload may still request (`warning.mp3` still ships). Accepted, never advertised. */
export const LEGACY_AUDIO_TYPES = Object.freeze(['warning']);

/** name → file. The one mapping on this side of the wire. */
export const AUDIO_FILES = Object.freeze(
  Object.fromEntries([...AUDIO_TYPES, ...LEGACY_AUDIO_TYPES].map((name) => [name, `${name}.mp3`]))
);

/** How long a sound is considered "still playing" when its element never reports a length (ms). */
export const AUDIO_SLOT_MS = 4000;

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

  /** The sound started most recently (its logical name), or null once it ended or failed. */
  let playing = null;
  /** Clears `playing` when an element never reports its own end. */
  let slotTimer = null;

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

  /** Forgets the playing sound, so the next distinct event starts cleanly. Safe to call twice. */
  function release() {
    if (slotTimer !== null) {
      clearTimeout(slotTimer);
      slotTimer = null;
    }
    playing = null;
  }

  /**
   * Starts one sound. Never throws: a refusal is returned as a result by the caller that asked for it, and
   * the progress update it came with has already been applied.
   */
  function start(type) {
    const audio = elementFor(type);
    if (!audio) {
      if (playing === type) release();
      return Promise.resolve({ ok: false, reason: 'unknown_type' });
    }
    playing = type;
    /**
     * A REAL media element says when it ended; a STUB (a test double, an exotic host) may not. An element
     * without an event API is treated as finished as soon as `play()` settles, so the recorded state stays
     * honest; a real browser fires `ended`, and the timer is the fallback for one that never does.
     */
    const reportsEnd = typeof audio.addEventListener === 'function';
    const finish = () => {
      if (playing === type) release();
    };
    if (reportsEnd) {
      try {
        audio.addEventListener('ended', finish, { once: true });
      } catch {
        // An element that refuses a listener is treated as one without the API.
      }
    }
    try {
      // A sound is always audible; `prime()` may still be flipping its own elements back from muted.
      audio.muted = false;
      audio.currentTime = 0;
      const started = audio.play();
      const length = Number(audio.duration);
      const ms = Number.isFinite(length) && length > 0 ? length * 1000 : AUDIO_SLOT_MS;
      if (slotTimer !== null) clearTimeout(slotTimer);
      slotTimer = setTimeout(finish, ms + 50);
      if (typeof started === 'object' && started && typeof started.then === 'function') {
        return started.then(
          () => {
            if (!reportsEnd) finish();
            return { ok: true };
          },
          (error) => {
            // NotAllowedError is the autoplay refusal a gesture can clear. A decode, unsupported
            // source or interrupted play is not fixed by another gesture, so it is a different reason
            // and the notification center will not queue it for a retry.
            finish();
            return {
              ok: false,
              reason: error?.name === 'NotAllowedError' ? 'blocked' : 'unavailable',
              error: error?.name ?? String(error)
            };
          }
        );
      }
      if (!reportsEnd) finish();
      return Promise.resolve({ ok: true });
    } catch (error) {
      finish();
      return Promise.resolve({ ok: false, reason: 'unavailable', error: error?.name ?? String(error) });
    }
  }

  /**
   * Plays one sound. Resolves to a result, never rejects.
   *
   * - the SAME sound that is already playing is RESTARTED (one refusal is heard once, not four times);
   * - a DIFFERENT sound plays immediately, beside it, because it carries different information;
   * - an unknown name → `{ ok: false, reason: 'unknown_type' }` and nothing is played.
   *
   * @param {unknown} type - the payload's logical name
   * @returns {Promise<{ok: true, played: true, restarted?: true}|{ok: false, reason: string, error?: string}>}
   */
  async function play(type) {
    const audio = elementFor(type);
    if (!audio) return { ok: false, reason: 'unknown_type' };
    const name = String(type).trim().toLowerCase();
    const restarted = playing === name;
    const result = await start(name);
    return result.ok ? { ...result, played: true, ...(restarted ? { restarted: true } : {}) } : result;
  }

  /** The element `ended` handler: the sound is over. */
  function ended(type) {
    if (playing !== type) return;
    release();
  }

  /** What is playing (and whether the page has been unlocked), for a surface and a test to read. */
  function state() {
    return { playing, primed };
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

  return { play, prime, urlFor: audioUrl, ended, state, release };
}
