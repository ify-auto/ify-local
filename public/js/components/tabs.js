/**
 * THE SHARED TAB STRIP — one tablist, the panels it controls, and the keyboard rules that make a tab
 * strip a tab strip rather than a row of buttons.
 *
 * WHY IT IS SHARED: Profiles, Sessions and Proxies each had their own copy of this wiring, and three
 * copies drift (one forgets `aria-selected`, another forgets that a hidden panel must stay hidden, a
 * third loses the selected tab when a page re-renders). The strip owns the STRUCTURE and the keyboard;
 * the page owns what each panel says.
 *
 * WHAT IT KNOWS NOTHING ABOUT: any page, any record, any API. A tab is `{ id, title, iconName }`.
 *
 * THE CONTRACT A PAGE GETS:
 *   - `element`  the strip + the panels, ready to append;
 *   - `panels`   a Map of id → panel element, so a page can fill its own panel;
 *   - `select`   activates a tab (and calls `onSelect` once per real change);
 *   - `selected` the active id;
 *   - `setBadge` a count/hint inside a tab, without rebuilding the strip;
 *   - `destroy`  removes the keyboard listener (a page whose DOM is gone calls it).
 *
 * KEYBOARD: Left/Right move to the previous/next tab, Home/End to the first/last, and the selection
 * follows the focus — the automatic-activation pattern the ARIA authoring practices describe. Each
 * panel is labelled by its tab, so a screen reader announces the relationship.
 */

import { el } from '../core/ui.js';
import { icon } from './icon.js';

let sequence = 0;

/**
 * @param {object} options
 * @param {Array<{ id: string, title: string, iconName?: string }>} options.tabs
 * @param {string} [options.ariaLabel] - the tablist's accessible name ("Session sections").
 * @param {string} [options.className] - extra classes for the strip.
 * @param {string} [options.contentClassName] - extra classes for the panels' container.
 * @param {string} [options.initial] - the tab to start on; the first one by default.
 * @param {(id: string, tab: object) => void} [options.onSelect] - called when the ACTIVE tab changes.
 */
export function createTabs({
  tabs = [],
  ariaLabel = 'Sections',
  className = '',
  contentClassName = '',
  initial = '',
  onSelect = null
} = {}) {
  const items = (Array.isArray(tabs) ? tabs : []).filter(
    (tab) => tab && typeof tab.id === 'string' && tab.id
  );
  if (items.length === 0) throw new TypeError('createTabs needs at least one tab');

  const group = `tabs-${(sequence += 1)}`;
  const strip = el('div', {
    class: `tabs${className ? ` ${className}` : ''}`,
    role: 'tablist',
    'aria-label': ariaLabel
  });
  const content = el('div', { class: `tab-content${contentClassName ? ` ${contentClassName}` : ''}` });

  /** id → { tab, button, panel } — the only place the two halves are related. */
  const entries = new Map();
  let selected = '';

  for (const tab of items) {
    const panelId = `${group}-${tab.id}-panel`;
    const tabId = `${group}-${tab.id}-tab`;

    const node = el('button', {
      class: 'tab',
      type: 'button',
      role: 'tab',
      id: tabId,
      'aria-controls': panelId,
      'aria-selected': 'false',
      tabindex: '-1'
    });
    node.dataset.tab = tab.id;
    if (tab.iconName) node.append(icon(tab.iconName, 'tab-icon'));
    node.append(el('span', { class: 'tab-label', text: tab.title }));

    const panel = el('div', {
      class: 'tab-panel',
      role: 'tabpanel',
      id: panelId,
      'aria-labelledby': tabId,
      hidden: true
    });

    entries.set(tab.id, { tab, button: node, panel });
    strip.append(node);
    content.append(panel);
  }

  /** Activates one tab. Re-selecting the current one is not a change, so nothing is announced. */
  function select(id, { focus = false } = {}) {
    const wanted = entries.has(id) ? id : selected || items[0].id;
    const changed = wanted !== selected;
    selected = wanted;

    for (const [key, entry] of entries) {
      const active = key === wanted;
      entry.panel.hidden = !active;
      entry.button.setAttribute('aria-selected', active ? 'true' : 'false');
      entry.button.tabIndex = active ? 0 : -1;
      entry.button.classList.toggle('is-active', active);
    }

    if (focus) entries.get(wanted)?.button.focus();
    if (changed) onSelect?.(wanted, entries.get(wanted)?.tab ?? null);
    return wanted;
  }

  /** Arrow keys / Home / End move the selection, which is the platform's tab-strip behaviour. */
  function onKeydown(event) {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;

    const order = [...entries.keys()];
    const index = order.indexOf(selected);
    if (index < 0) return;

    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? order.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length;

    event.preventDefault();
    select(order[next], { focus: true });
  }

  function onClick(event) {
    const node = event.target.closest?.('.tab');
    if (!node || !strip.contains(node)) return;
    select(node.dataset.tab);
  }

  // ONE listener per event on the strip itself, so a repaint of a tab's contents cannot leave a stale
  // handler behind (and `destroy` has exactly two things to remove).
  strip.addEventListener('keydown', onKeydown);
  strip.addEventListener('click', onClick);

  // Start on the requested tab, or the first one.
  select(initial || items[0].id);

  return {
    element: el('div', { class: 'tabs-host' }, strip, content),
    /** The strip itself, for a page that places its panels somewhere of its own. */
    list: strip,
    /** The panels' container. */
    body: content,
    /** id → panel, so a page fills the panel it owns. */
    panels: new Map([...entries].map(([id, entry]) => [id, entry.panel])),

    select,

    /** The active tab's id. */
    get selected() {
      return selected;
    },

    /** The tab descriptors, in order. */
    get tabs() {
      return items.map((tab) => ({ ...tab }));
    },

    /** Puts a count/hint inside a tab — in place, so switching tabs never rebuilds the strip. */
    setBadge(id, text) {
      const entry = entries.get(id);
      if (!entry) return null;
      let node = entry.button.querySelector('.tab-count');
      if (text === null || text === undefined || text === '') {
        node?.remove();
        return null;
      }
      if (!node) {
        node = el('span', { class: 'tab-count' });
        entry.button.append(node);
      }
      node.textContent = String(text);
      return node;
    },

    /** Removes the strip's listeners. Called when the page that owns it is torn down. */
    destroy() {
      strip.removeEventListener('keydown', onKeydown);
      strip.removeEventListener('click', onClick);
      entries.clear();
      return null;
    }
  };
}
