/**
 * A SMALL SEGMENTED CHOICE — two or three mutually exclusive options, side by side.
 *
 * WHY NOT A `<select>`: a choice of two (Headed / Headless) is a decision the operator should be able
 * to see the whole of, and the option's own explanation is part of the decision. A dropdown hides the
 * alternative and its reason behind a click.
 *
 * WHY NATIVE RADIOS INSIDE IT: keyboard support, focus order, `aria-checked` and screen-reader
 * announcement are then the platform's, not something this file re-invents. The wrapper only presents
 * them as segments (`.choice`), and the arrow keys move between them for free.
 *
 * The value is the API's own vocabulary (`headful` / `headless`), never a label: a surface that shows
 * "Headed" still sends `headful`, and `VISIBILITY` (browser-status.js) is the one place that knows it.
 *
 * @param {object} options
 * @param {string} [options.label] - the visible label of the whole group.
 * @param {Array<{ value: string, label: string, hint?: string, disabled?: boolean }>} options.options
 * @param {string} [options.value] - the selected value.
 * @param {string} [options.name] - the radio group's name; generated when omitted.
 * @param {(value: string, option: object) => void} [options.onChange]
 * @returns {{ root: HTMLElement, value: string, set: (value: string) => void, setDisabled: (disabled: boolean) => void }}
 */

import { el } from '../core/ui.js';

let sequence = 0;

export function createChoice({ label = '', options = [], value = '', name = '', onChange = null } = {}) {
  const group = `choice-${(sequence += 1)}`;
  const groupName = name || group;
  const items = Array.isArray(options) ? options.filter((option) => option && option.value !== undefined) : [];

  let current = String(value ?? (items[0]?.value ?? ''));
  const radios = new Map();

  const root = el('div', { class: 'field choice-field' });

  if (label) {
    // A group is labelled by its own heading, not by a `<label for>` (there is no single control to point at).
    root.append(el('span', { class: 'choice-label', id: `${group}-label`, text: label }));
  }

  const track = el('div', {
    class: 'choice',
    role: 'radiogroup',
    'aria-labelledby': label ? `${group}-label` : null
  });

  for (const option of items) {
    const id = `${group}-${option.value}`;
    const radio = el('input', {
      type: 'radio',
      class: 'choice-input',
      name: groupName,
      id,
      value: String(option.value),
      checked: String(option.value) === current,
      disabled: option.disabled === true,
      onchange: () => {
        if (String(option.value) === current) return;
        current = String(option.value);
        if (onChange) onChange(current, option);
      }
    });

    const caption = el(
      'label',
      { class: 'choice-option', for: id, title: option.hint || option.label || '' },
      radio,
      el('span', { class: 'choice-text' }, el('span', { class: 'choice-title', text: option.label ?? String(option.value) }))
    );

    radios.set(String(option.value), { radio, node: caption, option });
    track.append(caption);
  }

  root.append(track);

  /** The hint of the SELECTED option, under the track: one line, and it changes with the choice. */
  const hint = el('p', { class: 'field-hint choice-hint' });
  const renderHint = () => {
    const selected = radios.get(current);
    hint.textContent = selected?.option?.hint ?? '';
    hint.hidden = !hint.textContent;
  };
  root.append(hint);
  renderHint();

  return {
    root,
    get value() {
      return current;
    },
    /** Selects a value without firing `onChange` (the caller drives the state). */
    set(next) {
      const wanted = String(next ?? '');
      if (!radios.has(wanted)) return;
      current = wanted;
      for (const [key, entry] of radios) entry.radio.checked = key === wanted;
      renderHint();
    },
    setDisabled(disabled) {
      for (const entry of radios.values()) entry.radio.disabled = disabled === true || entry.option.disabled === true;
    }
  };
}
