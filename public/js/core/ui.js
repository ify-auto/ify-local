/**
 * Small DOM builders and formatters — the panel's vocabulary.
 *
 * Text is ALWAYS inserted with `textContent` (through `el`'s `text` prop or a text node),
 * so nothing the main server, a payload manifest or a mailbox returns is ever parsed as
 * HTML. There is deliberately no `html` prop: the only module allowed to build markup is
 * `components/icon.js`, from a static literal it owns.
 */

import { icon } from '../components/icon.js';

/**
 * Builds one element.
 *
 * @param {string} tag
 * @param {object} [props] - `class`, `text`, `value`, `on*` handlers, and any attribute.
 * @param {...any} children - nodes, strings, arrays, `null`.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);

  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;

    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = value === true;
    else if (key === 'disabled') node.disabled = value === true;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }

  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }

  return node;
}

/** Replaces a container's children. */
export function replace(container, ...children) {
  container.replaceChildren(...children.flat(4).filter((child) => child !== null && child !== undefined));
}

/**
 * A button with a variant (`primary`, `secondary`, `ghost`, `danger`), a size (`sm`, `lg`), an optional
 * icon, and a LOADING state that never lies about what happened.
 *
 * `kind` is the historical name for the variant and stays supported; `variant` is the same thing said
 * once. A loading button sets `aria-busy`, keeps its label (so the action still reads), and shows a
 * spinner — the caller decides WHEN it stops being busy, from the answer it gets back.
 *
 * @param {string} label
 * @param {object} [options]
 * @param {'primary'|'secondary'|'ghost'|'danger'|''} [options.variant] - `kind` is accepted as an alias.
 * @param {'sm'|'md'|'lg'|''} [options.size]
 * @param {string} [options.iconName] - a key of the icon registry.
 * @param {boolean} [options.loading]
 * @param {boolean} [options.block] - full width (a dialog's submit).
 * @param {string} [options.ariaLabel]
 */
export function button(
  label,
  {
    kind = '',
    variant = '',
    size = '',
    iconName = '',
    loading = false,
    block = false,
    onclick = null,
    title = '',
    disabled = false,
    type = 'button',
    ariaLabel = ''
  } = {}
) {
  const tone = variant || kind;
  const classes = [
    'btn',
    tone ? `btn-${tone}` : '',
    size ? `btn-${size}` : '',
    block ? 'btn-block' : '',
    loading ? 'is-loading' : ''
  ]
    .filter(Boolean)
    .join(' ');

  const node = el('button', {
    class: classes,
    type,
    title: title || null,
    disabled: disabled === true,
    'aria-label': ariaLabel || null,
    'aria-busy': loading ? 'true' : null,
    ...(onclick ? { onclick } : {})
  });

  if (loading) node.append(spinner({ size: 'sm' }));
  if (iconName) node.append(icon(iconName, 'btn-icon'));
  node.append(el('span', { class: 'btn-label', text: label }));

  return node;
}

/**
 * Marks a button busy, or settles it back to its resting state — IN PLACE.
 *
 * WHY IT EXISTS: a card must be able to say "Starting…" for the action that is running without being
 * rebuilt, and must be able to stop saying it when the answer arrives (successfully or not). This is
 * the one implementation of that transition, so a stuck button is a bug in ONE place.
 *
 * @param {HTMLElement} node - a button built by `button()`.
 * @param {boolean} busy
 * @param {{ label?: string }} [options] - the label to show while busy; the resting one is restored.
 */
export function setBusy(node, busy, { label = '' } = {}) {
  if (!node) return null;

  const labelNode = node.querySelector?.('.btn-label') ?? null;
  // The resting label is remembered ONCE, so a second busy state cannot overwrite it with "…".
  if (!node.dataset.restLabel && labelNode) node.dataset.restLabel = labelNode.textContent ?? '';

  const spinnerNode = node.querySelector?.(':scope > .spinner') ?? null;

  if (busy) {
    node.disabled = true;
    node.setAttribute('aria-busy', 'true');
    node.classList.add('is-loading');
    if (!spinnerNode) node.prepend(spinner({ size: 'sm' }));
    if (labelNode && label) labelNode.textContent = `${label}\u2026`;
    return node;
  }

  node.disabled = false;
  node.removeAttribute('aria-busy');
  node.classList.remove('is-loading');
  spinnerNode?.remove();
  if (labelNode && node.dataset.restLabel) labelNode.textContent = node.dataset.restLabel;
  return node;
}

/**
 * A status badge: a tone, its dot and a WORD. Never colour alone (KIT.md's status-cue rule).
 *
 * @param {string} label
 * @param {object} [options]
 * @param {'success'|'warning'|'error'|'danger'|'info'|'running'|'idle'|'neutral'|'disabled'|'loading'} [options.tone]
 * @param {'sm'|''} [options.size]
 * @param {boolean} [options.plain] - no dot (a count or a label that is not a state).
 * @param {string} [options.title]
 */
export function badge(label, { tone = 'idle', size = '', plain = false, title = '' } = {}) {
  return el('span', {
    class: `badge badge-${tone}${size ? ` badge-${size}` : ''}${plain ? ' is-plain' : ''}`,
    text: label,
    title: title || null
  });
}

/**
 * A spinner. `sm` is the inline one a button or a badge row uses; the default is the block one a
 * loading state uses.
 *
 * @param {{ size?: 'sm'|'md', label?: string }} [options]
 */
export function spinner({ size = 'md', label = '' } = {}) {
  return el('span', {
    class: `spinner${size === 'sm' ? ' spinner-sm' : ''}`,
    'aria-hidden': 'true',
    ...(label ? { role: 'status', 'aria-label': label } : {})
  });
}

/** A labelled control. The id is generated, so a label always points at its input. */
export function field(labelText, control, { hint = '' } = {}) {
  const id = `f-${Math.random().toString(36).slice(2, 8)}`;
  control.id = id;
  return el(
    'div',
    { class: 'field' },
    el('label', { for: id, text: labelText }),
    control,
    hint ? el('div', { class: 'state-msg', text: hint }) : null
  );
}

/** A text/number input. */
export function input({
  value = '',
  placeholder = '',
  type = 'text',
  mono = false,
  autocomplete = 'off',
  oninput = null
} = {}) {
  return el('input', {
    class: `input${mono ? ' mono' : ''}`,
    type,
    value: value === null || value === undefined ? '' : String(value),
    placeholder: placeholder || null,
    autocomplete,
    ...(oninput ? { oninput } : {})
  });
}

/** A native select built from `[{ value, label }]`. */
export function select(options, { value = '', onchange = null, title = '' } = {}) {
  const node = el('select', { class: 'input', title: title || null, ...(onchange ? { onchange } : {}) });
  for (const option of options) {
    node.append(
      el('option', { value: option.value, text: option.label, selected: String(option.value) === String(value) })
    );
  }
  node.value = String(value);
  return node;
}

/** A muted dash standing in for an absent value. */
export const dash = () => el('span', { class: 'empty-value', text: '\u2014' });

/** A value, or a dash when there is nothing to show. */
export const valueOr = (value) => (value === null || value === undefined || value === '' ? dash() : String(value));

/** A definition list. Values may be strings, numbers or nodes. */
export function kv(entries) {
  const dl = el('dl', { class: 'kv' });
  for (const [label, value] of entries) {
    dl.append(el('dt', { text: label }), el('dd', {}, value === null || value === undefined ? dash() : value));
  }
  return dl;
}

/** An inline explanation that is neither an error nor decoration. */
export const notice = (message, tone = '') => el('div', { class: `notice${tone ? ` is-${tone}` : ''}`, text: message });

/** "1 session" / "3 sessions". */
export const plural = (count, one, many = `${one}s`) => `${count} ${Number(count) === 1 ? one : many}`;

/** Pretty JSON for a diagnostic block. */
export const json = (value) => JSON.stringify(value, null, 2);
