/**
 * THE SHARED CARD SHELL — one card, FIVE regions, and NO opinion about what is in them.
 *
 *   CARD = HEADER → BADGES → BODY → PROGRESS → FOOTER
 *
 * A gallery card on Profiles, Sessions and Proxies is the same object to look at, so it is the same
 * object to build: this module owns the structure, the padding, the dividers and the alignment, and the
 * page owns every word, value, badge and action inside it.
 *
 * WHY BADGES HAVE THEIR OWN SECTION: a status is a fact about the whole record, not part of its
 * identity and not one of its fields. Giving it a strip of its own means the header always reads as
 * title + actions and the body always reads as label/value pairs — on every card, on every page.
 *
 * WHY PROGRESS IS ITS OWN SECTION: live progress is not a fact about the record (it changes while the
 * card is on screen), and it is not an action. It sits between the body and the footer, and it is
 * OPTIONAL in exactly the same way: no progress means no element, no gap and no divider.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT KNOW:
 *
 *   - no record type (a profile, a session, a proxy and an extension are all just content);
 *   - no field names and no fixed number of fields;
 *   - no labels, no status words, no actions and no handlers;
 *   - no API shape and no idea where the content came from.
 *
 * A region is OPTIONAL and independently optional: pass `null` and nothing is rendered — not an empty
 * box, not a gap. A region may be a single node, an array of nodes, or `{ start, end }` when the page
 * wants left- and right-aligned content in the same strip. The shell never decides which is which.
 */

import { el, dash } from '../core/ui.js';
import { icon } from './icon.js';

/** A region's element, so the five parts are distinguishable to a reader. */
const TAG = { head: 'header', badges: 'div', body: 'div', progress: 'div', foot: 'footer' };

/** Region class names — the only names the stylesheet has to know. */
const REGION = {
  head: 'card-shell-head',
  badges: 'card-shell-badges',
  body: 'card-shell-body',
  progress: 'card-shell-progress',
  foot: 'card-shell-foot'
};

/** Flattens anything a page may hand over into the list of nodes that will actually be appended. */
function contentOf(value) {
  if (value === null || value === undefined || value === false) return [];
  const list = Array.isArray(value) ? value.flat(4) : [value];
  return list.filter((child) => child !== null && child !== undefined && child !== false && child !== '');
}

/**
 * True when a region was described as `{ start, end }` rather than handed content directly.
 *
 * A DOM node is never mistaken for this shape (`nodeType` is set on it), and an array never is either.
 */
const isSplit = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !value.nodeType &&
  ('start' in value || 'end' in value || 'class' in value);

/**
 * ONE region.
 *
 * Rendered only when it has something in it, which is what keeps an optional region from leaving an
 * empty strip (and its divider) behind.
 */
function region(kind, value) {
  if (value === null || value === undefined) return null;

  const tag = TAG[kind];
  const base = REGION[kind];

  if (!isSplit(value)) {
    const content = contentOf(value);
    return content.length ? el(tag, { class: base }, content) : null;
  }

  const start = contentOf(value.start);
  const end = contentOf(value.end);
  if (start.length === 0 && end.length === 0) return null;

  return el(
    tag,
    { class: `${base}${value.class ? ` ${value.class}` : ''}` },
    start.length ? el('div', { class: 'card-region card-region-start' }, start) : null,
    end.length ? el('div', { class: 'card-region card-region-end' }, end) : null
  );
}

/**
 * A card.
 *
 * The four regions are rendered in the ONE order a card may have them — header, badges, body, footer —
 * and each is skipped when it has nothing in it.
 *
 * @param {object} [options]
 * @param {string} [options.as] - element name (`article` by default).
 * @param {string} [options.class] - the PAGE's own hooks (`session-card is-open`, `record-card`, …).
 * @param {object} [options.attrs] - any attribute: `data-session`, `role`, `id`, `aria-*`.
 * @param {*} [options.header] - nodes, an array, or `{ start, end, class }`.
 * @param {*} [options.badges] - status/metadata badges, in their OWN strip under the header.
 * @param {*} [options.body] - the label/value fields (`cardFields`), plus any extra body node.
 * @param {*} [options.progress] - live progress content, between the body and the footer.
 * @param {*} [options.footer] - nodes, an array, or `{ start, end, class }`.
 * @param {boolean} [options.divided] - a subtle divider between the header and the rest.
 * @returns {HTMLElement}
 */
export function cardShell({
  as = 'article',
  class: extra = '',
  attrs = {},
  header = null,
  badges = null,
  body = null,
  progress = null,
  footer = null,
  divided = false
} = {}) {
  const classes = ['card-shell', ...(divided ? ['is-divided'] : []), ...(extra ? [extra] : [])].join(' ');

  return el(
    as,
    { class: classes, ...attrs },
    region('head', header),
    region('badges', badges),
    region('body', body),
    region('progress', progress),
    region('foot', footer)
  );
}

/**
 * Sets, updates or removes the PROGRESS ROW of a card that is ALREADY on screen.
 *
 * WHY THIS EXISTS: a live progress report changes one region and nothing else. Rebuilding the card (what
 * the gallery does for a changed record) replaces the whole node — its actions, its focus and its identity —
 * for a change that belongs to one row. This helper keeps the row where `cardShell` puts it:
 *
 *   - content → replace the row's content, or insert the row between the body and the footer;
 *   - null/empty → remove the row, leaving no empty strip behind.
 *
 * It is the SAME region the shell builds (`REGION.progress`), so there is one progress layout and one owner
 * of the card structure.
 *
 * @param {HTMLElement} card - a card built by `cardShell`
 * @param {*} content - `sessionProgress(progress)`, or null to remove the row
 * @returns {HTMLElement|null} the region, or null when it was removed
 */
export function setCardProgress(card, content) {
  if (!card || typeof card.querySelector !== 'function') return null;

  const existing = card.querySelector(':scope > .card-shell-progress');
  const nodes = contentOf(content);
  if (nodes.length === 0) {
    if (existing) existing.remove();
    return null;
  }

  if (existing) {
    existing.replaceChildren(...nodes);
    return existing;
  }

  const progress = region('progress', nodes);
  if (!progress) return null;
  const foot = card.querySelector(':scope > .card-shell-foot');
  const body = card.querySelector(':scope > .card-shell-body');
  if (foot) foot.before(progress);
  else if (body) body.after(progress);
  else card.append(progress);
  return progress;
}

/**
 * The card's IDENTITY, as one block: an optional icon, a title, an optional second line.
 *
 * The page decides the words. `titleClass` exists so a page that must keep a legacy hook (or a test
 * that reads it) can name the title element without the shell hard-coding a name.
 *
 * @param {object} [options]
 * @param {string} [options.iconName] - a key of the icon registry.
 * @param {string} [options.title]
 * @param {string} [options.subtitle]
 * @param {string} [options.titleClass]
 * @param {string} [options.subtitleClass]
 */
export function cardHeading({
  iconName = '',
  title = '',
  subtitle = '',
  titleClass = 'card-title',
  subtitleClass = 'card-subtitle'
} = {}) {
  return el(
    'div',
    { class: 'card-heading' },
    iconName ? el('span', { class: 'card-icon', 'aria-hidden': 'true' }, icon(iconName)) : null,
    el(
      'div',
      { class: 'card-heading-text' },
      title ? el('h3', { class: titleClass, text: title }) : null,
      subtitle ? el('p', { class: subtitleClass, text: subtitle }) : null
    )
  );
}

/** A right-aligned group of badges/indicators. The shell does not decide which ones exist. */
export const cardBadges = (...children) =>
  el('div', { class: 'card-badges' }, ...children.flat(4).filter((child) => child !== null && child !== undefined));

/**
 * THE BODY: label/value pairs, one FIELD each.
 *
 * Every field is a stack — the LABEL on top, the VALUE underneath — and consecutive fields are separated
 * by a subtle divider, so a card reads as a list of facts rather than a table with two columns. That is
 * the contract every shared card follows; the page decides which facts exist and what they say.
 *
 * `columns` lays the fields out in more than one column when a page asks for it, but each pair stays
 * VERTICALLY STACKED whatever the column count: a label never moves beside its value.
 *
 * The last row carries no divider (a trailing line under the body would read as a second footer rule),
 * so the row each field lands on is worked out here rather than guessed in CSS.
 *
 * @param {Array<[string, unknown]|[string, unknown, { wide?: boolean }]>} entries
 * @param {{ columns?: number }} [options]
 */
export function cardFields(entries = [], { columns = 1 } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => Array.isArray(entry) && entry.length > 0)
    .map(([name, content, options = {}]) => ({ name, content, wide: options?.wide === true }));

  const width = Math.max(1, Math.floor(Number(columns) || 1));

  // WHICH ROW EACH FIELD LANDS ON: a wide field takes a row of its own, so the divider can stop exactly
  // after the last row instead of after every field.
  let row = 0;
  let used = 0;
  const placed = list.map((field) => {
    if (field.wide) {
      if (used > 0) {
        row += 1;
        used = 0;
      }
      const own = row;
      row += 1;
      return { ...field, row: own };
    }
    if (used === width) {
      row += 1;
      used = 0;
    }
    const own = row;
    used += 1;
    return { ...field, row: own };
  });
  const lastRow = placed.length > 0 ? placed[placed.length - 1].row : -1;
  // No fields, no body: an empty list would still cost the card a gap around an empty grid.
  if (placed.length === 0) return null;

  const absent = (content) => content === null || content === undefined || content === '';

  const node = el(
    'dl',
    { class: 'card-fields' },
    placed.map(({ name, content, wide, row: line }) =>
      el(
        'div',
        { class: `card-field${wide ? ' is-wide' : ''}${line === lastRow ? ' is-last-row' : ''}` },
        el('dt', { class: 'card-label', text: String(name ?? '') }),
        el('dd', { class: 'card-value' }, absent(content) ? dash() : content)
      )
    )
  );

  node.style.setProperty('--card-field-columns', String(width));
  return node;
}

/** One line of content inside a body — metadata, a state, a hint. */
export const cardLine = (...children) =>
  el('div', { class: 'card-line' }, ...children.flat(4).filter((child) => child !== null && child !== undefined));

/** A value the record does not have, said in words rather than left blank. */
export const cardEmpty = (label = 'Unavailable') => el('span', { class: 'empty-value', text: label });
