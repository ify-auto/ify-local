/**
 * PROXY SELECTOR — "runs direct" or one registered proxy, and why an entry cannot be chosen.
 *
 * ONE component for the two places that pick a session's proxy (the create dialog and the card's
 * "Change proxy" dialog), because a second copy is how they drift: one offering a proxy another
 * session already holds, the other offering one that is disabled.
 *
 * WHAT IT DOES NOT DECIDE: eligibility. The backend owns that rule — a proxy already reserved by
 * another session, or one that is switched off, is refused there (`proxy_reserved`,
 * `proxy_not_found`). This component only REPORTS what the collection it was given says, marks the
 * unusable entries, and lets the operator see the address they are choosing.
 *
 * The "direct" entry is a real option with the empty value, which is what the API means by
 * `proxyId: null` — a decision, not an absence.
 *
 * @param {object} options
 * @param {Array<object>} [options.proxies] - the `proxies` array from `GET /api/proxies`.
 * @param {string} [options.value] - the selected proxy id, or '' for "no proxy".
 * @param {Array<{ proxyId: string, ownerKey?: string }>} [options.owners] - live reservations.
 * @param {string[]} [options.inUse] - proxy ids a live session is holding.
 * @param {string} [options.heldBy] - the owner key whose reservations are NOT a conflict (this profile).
 * @param {string} [options.label]
 * @param {string} [options.description]
 * @param {(value: string, option: object) => void} [options.onChange]
 */

import { createDropdown } from './dropdown.js';

/** The address a person reads: `host:port`, with the label in front when there is one. */
export function proxyAddress(proxy) {
  if (!proxy?.host) return '';
  return `${proxy.host}:${proxy.port ?? ''}`.replace(/:$/, '');
}

/** Why a proxy cannot be chosen right now, or null. The backend still has the last word. */
export function proxyConflict(proxy, { owners = [], inUse = [], heldBy = null } = {}) {
  if (!proxy) return 'not configured';
  if (proxy.enabled === false) return 'disabled';
  const held = (owners ?? []).find((entry) => entry.proxyId === proxy.id);
  if (held && held.ownerKey !== heldBy) return 'in use by another profile';
  if (!held && (inUse ?? []).includes(proxy.id)) return 'in use by a session';
  return null;
}

export function createProxySelect({
  proxies = [],
  value = '',
  owners = [],
  inUse = [],
  heldBy = null,
  label = 'Proxy',
  description = '',
  onChange = null
} = {}) {
  const list = Array.isArray(proxies) ? proxies : [];

  const options = [
    {
      value: '',
      label: 'No proxy',
      hint: 'the browser connects directly, from this machine'
    },
    ...list.map((proxy) => {
      const conflict = proxyConflict(proxy, { owners, inUse, heldBy });
      const address = proxyAddress(proxy);
      const name = proxy.label ? `${proxy.label} \u00b7 ${address}` : address;
      return {
        value: String(proxy.id),
        label: conflict ? `${name} (${conflict})` : name,
        hint: proxy.username ? `authenticated as ${proxy.username}` : 'no credentials stored',
        disabled: false
      };
    })
  ];

  const dropdown = createDropdown({
    label,
    description,
    options,
    value: String(value ?? ''),
    placeholder: list.length ? 'Runs direct (no proxy)' : 'No proxy configured',
    emptyLabel: 'No proxy configured',
    onChange: (next) => {
      if (onChange) onChange(next, options.find((option) => String(option.value) === String(next)) ?? null);
    }
  });

  return {
    root: dropdown.root,
    get value() {
      return dropdown.value;
    },
    /** Whether the current choice is a proxy (as opposed to "runs direct"). */
    get enabled() {
      return dropdown.value !== '';
    },
    set(next) {
      dropdown.set(next);
    }
  };
}
