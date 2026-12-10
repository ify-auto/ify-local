/**
 * BROWSER STATUS — the ONE reading of "which browser does this session run, and is it up?".
 *
 * WHY A COMPONENT: the browser is reported by the server on every session snapshot
 * (`browser: { open, running, headless, driver, channel, profile, proxy }`), and several surfaces
 * want to say something about it (the session card now, the dashboard next). Each of them reading the
 * snapshot by hand is how one of them ends up calling a headed browser "headless", or showing an empty
 * badge because the value was an object instead of a node.
 *
 * WHAT IT KNOWS: the snapshot, and the VOCABULARY of the two visibilities — `headful`, which the
 * backend stores and validates, is shown to a person as **Headed**. Nothing else: it never launches,
 * stops or reconfigures anything.
 *
 * WHAT IT DOES NOT KNOW: the page, the API, the payload, the proxy or the session lifecycle. It is a
 * read-only view of one object, so it can be dropped into any card without dragging behaviour along.
 *
 * A MISSING SNAPSHOT IS NOT "CLOSED". A session whose browser was never reported says so ("not
 * reported"), because "closed" would be a claim the server did not make.
 */

import { el } from '../core/ui.js';

/** The visibility vocabulary: what the API accepts, and what a person reads. */
export const VISIBILITY = Object.freeze({
  HEADFUL: 'headful',
  HEADLESS: 'headless'
});

/** Every visibility the API accepts, in the order a picker offers them. */
export const VISIBILITY_OPTIONS = Object.freeze([
  { value: VISIBILITY.HEADFUL, label: 'Headed', hint: 'a visible Chrome window you can watch and take over' },
  { value: VISIBILITY.HEADLESS, label: 'Headless', hint: 'a background browser with no window' }
]);

/** The word a surface shows for each visibility. `headful` is the API's name for "headed". */
export const VISIBILITY_LABELS = Object.freeze({
  [VISIBILITY.HEADFUL]: 'Headed',
  [VISIBILITY.HEADLESS]: 'Headless'
});

/** How each driver is named to a person, and the fallback for a driver this build does not know. */
const DRIVER_LABELS = Object.freeze({ chrome: 'Google Chrome', chromium: 'Chromium' });

/** The badge tones the shared stylesheet already has. Never a new colour, never a new word. */
const TONE = Object.freeze({ up: 'success', closed: 'idle', unknown: 'warning' });


export class BrowserStatus {
  #browser = null;

  /**
   * @param {object|null} browser - the session snapshot's `browser` field, verbatim.
   */
  constructor(browser = null) {
    this.#browser = browser && typeof browser === 'object' ? browser : null;
  }

  /** Whether the server reported a browser at all. */
  get known() {
    return this.#browser !== null;
  }

  /**
   * Whether that browser is UP.
   *
   * `open` is the runtime's own answer (its context exists); `running` is the manager's (the process is
   * alive). Either one is enough to say "up": a context that exists while its process is going away is
   * not something a surface should present as healthy.
   */
  get running() {
    if (!this.known) return false;
    return this.#browser.open === true || this.#browser.running === true;
  }

  /** The visibility the session was CREATED with: `headful` or `headless`, or null when not reported. */
  get visibility() {
    if (!this.known || typeof this.#browser.headless !== 'boolean') return null;
    return this.#browser.headless ? VISIBILITY.HEADLESS : VISIBILITY.HEADFUL;
  }

  /** "Headed" / "Headless" — or null when the snapshot does not say. */
  get visibilityLabel() {
    const visibility = this.visibility;
    return visibility ? VISIBILITY_LABELS[visibility] ?? visibility : null;
  }

  /** Whether the browser owns a private profile (one directory per session), not the operator's own. */
  get ownsProfile() {
    return this.known && this.#browser.profile === 'session';
  }

  /** "Google Chrome" / "Chromium" — the installed browser this session drives. */
  get driverLabel() {
    if (!this.known) return null;
    const channel = typeof this.#browser.channel === 'string' ? this.#browser.channel : null;
    if (channel && DRIVER_LABELS[channel]) return DRIVER_LABELS[channel];
    return channel ?? 'browser';
  }

  /** The ONE sentence the card's badge says. */
  get stateLabel() {
    if (!this.known) return 'browser not reported';
    return this.running ? 'browser up' : 'browser closed';
  }

  get tone() {
    if (!this.known) return TONE.unknown;
    return this.running ? TONE.up : TONE.closed;
  }

  /** The badge, as a NODE — the only thing a card's badge strip may receive. */
  badge({ className = '' } = {}) {
    return el('span', {
      class: `badge badge-${this.tone} session-browser-state${className ? ` ${className}` : ''}`,
      text: this.stateLabel,
      title: this.describe(),
      'data-browser-state': this.known ? (this.running ? 'up' : 'closed') : 'unknown'
    });
  }

  /**
   * The compact summary a card's `Browser` row shows: "Google Chrome · Headed · own profile".
   *
   * The visibility is part of the sentence because it is the fact that decides whether the operator
   * sees a window at all.
   */
  summary() {
    if (!this.known) {
      return el('span', { class: 'session-browser is-none', text: 'not reported' });
    }
    const parts = [this.driverLabel, this.visibilityLabel ?? 'visibility not reported'];
    if (this.ownsProfile) parts.push('own profile');
    return el('span', { class: 'session-browser', text: parts.join(' \u00b7 '), title: this.describe() });
  }

  /** The same facts as plain words, for a `title` or a diagnostic block. */
  describe() {
    if (!this.known) return 'the server did not report a browser for this session';
    return [
      this.driverLabel,
      this.visibilityLabel ? `${this.visibilityLabel} mode` : 'visibility not reported',
      this.running ? 'running' : 'closed',
      this.ownsProfile ? 'own persistent profile' : null
    ]
      .filter(Boolean)
      .join(', ');
  }
}

/** Shorthand for a surface: `browserStatus(session.browser).badge()`. */
export const browserStatus = (browser) => new BrowserStatus(browser);
