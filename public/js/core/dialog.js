/**
 * Dialogs — ONE implementation for every modal in the panel.
 *
 * THE STRUCTURE, and it is the same everywhere: an optional icon, a title, an optional one-sentence
 * description, a close control, a body that scrolls when it has to, and a footer that does not. The
 * header and the footer stay reachable whatever the body contains — which is the whole point of putting
 * the scroll on the body instead of on the dialog.
 *
 * WHY IT EXISTS AS ONE COMPONENT: a modal that invents its own padding, its own close button or its own
 * action row is how a product starts looking assembled from parts. Every dialog here goes through
 * `openModal`, and every FORM goes through `formModal`, so a fix to the rhythm is a fix everywhere.
 */

import { el, button } from './ui.js';
import { icon } from '../components/icon.js';
import { afterExit } from './motion.js';

/**
 * THE OPEN MODAL LAYERS, oldest first. The LAST entry is the topmost.
 *
 * WHY A STACK AND NOT ONE DIALOG. A modal is a layer, not a page: opening a confirmation from inside a full-screen
 * Manage view must put a SMALL dialog on top of the big one — not replace it. Before this, every `openModal` cleared
 * `#modal-root`, so a child action inside Manage destroyed the Manage view (its category, its page, its scroll) and
 * closing the confirmation left the operator on the Sessions page. Now each layer owns its own backdrop, the topmost
 * layer owns Escape and the backdrop click, and closing a layer reveals the one beneath it exactly as it was.
 */
const layers = [];

let sequence = 0;

/** How many modal layers are open. A test reads it; nothing else needs to. */
export function modalLayerCount() {
  return layers.length;
}

/** The topmost open layer, or null. */
const topLayer = () => layers[layers.length - 1] ?? null;

/** Focuses the first real control in a dialog, or the dialog itself when it has none. */
function focusInto(modal) {
  const target = modal.querySelector('input, select, textarea, button:not(.modal-close)') ?? modal;
  target?.focus?.();
}

/**
 * Opens a modal and returns its parts.
 *
 * `full` makes it a FULL-SCREEN frame overlay: the whole window, above the panel, with nothing of the page
 * behind it competing for the eye. It is still the same modal (one close control, the same header and footer,
 * Escape to close) — a page that needs the whole window says so instead of inventing a second overlay.
 *
 * A SECOND modal opens ABOVE the first and leaves it mounted: see `layers` above. Escape, the backdrop and the
 * close control all dismiss only the layer that owns them, and closing a layer restores focus to where the
 * operator was before it opened — which is the layer beneath it, when there is one.
 *
 * @param {string} title
 * @param {{ wide?: boolean, full?: boolean, size?: ''|'auto', desc?: string, iconName?: string, onClose?: () => void }} [options]
 *   `size: 'auto'` measures the dialog by its CONTENT (`max-content`, clamped to a minimum, a maximum and
 *   the window) instead of fixing its width — for a body that is itself a layout, such as a calendar. It is
 *   opt-in on purpose: every other dialog keeps the width it was designed for. `onClose` is called once,
 *   after the layer is gone, for a wizard that has to stop an in-flight wait or refresh the page behind it.
 * @returns {{ body: HTMLElement, footer: HTMLElement, close: () => void }}
 */
export function openModal(title, { wide = false, full = false, size = '', desc = '', iconName = '', onClose = null } = {}) {
  const root = document.getElementById('modal-root');

  // WHERE THE OPERATOR WAS, so closing puts them back instead of dropping focus on the document.
  const previous = typeof document !== 'undefined' ? document.activeElement : null;

  const id = `modal-${(sequence += 1)}`;
  const backdrop = el('div', { class: `modal-backdrop${full ? ' modal-backdrop-full' : ''}` });
  const closeButton = el('button', {
    class: 'modal-close',
    type: 'button',
    'aria-label': 'Close',
    title: 'Close',
    onclick: () => close()
  });
  closeButton.append(icon('close'));

  const body = el('div', { class: 'modal-body' });
  const footer = el('footer', { class: 'modal-footer' });

  const modal = el(
    'div',
    {
      class: `modal${wide ? ' modal-wide' : ''}${full ? ' modal-full' : ''}${size === 'auto' ? ' modal-auto' : ''}`,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': `${id}-title`
    },
    el(
      'header',
      { class: 'modal-head' },
      iconName ? el('span', { class: 'modal-icon', 'aria-hidden': 'true' }, icon(iconName)) : null,
      el(
        'div',
        { class: 'modal-heading' },
        el('h2', { class: 'modal-title', id: `${id}-title`, text: title }),
        desc ? el('p', { class: 'modal-desc', text: desc }) : null
      ),
      closeButton
    ),
    body,
    footer
  );

  backdrop.append(modal);

  // THE LAYER THAT WAS ON TOP IS COVERED, NOT CLOSED. It keeps its DOM, its scroll position and its state; it is
  // made unreachable by pointer and hidden from assistive tech until this layer goes away.
  for (const below of layers) {
    below.backdrop.classList.add('is-covered');
    below.modal.setAttribute('aria-hidden', 'true');
  }
  layers.push({ id, backdrop, modal, close });
  root.append(backdrop);

  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    // ONLY THE TOPMOST LAYER DISMISSES. Every open layer listens (so Escape works after a re-render), and a lower
    // one that is not on top must do nothing at all — otherwise one key press would close the whole stack.
    if (topLayer()?.id !== id) return;
    // A guarded call: a real DOM event always has these, and a synthetic one (a test) may not.
    event.preventDefault?.();
    event.stopPropagation?.();
    close();
  };

  function close() {
    const index = layers.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    layers.splice(index, 1);
    document.removeEventListener('keydown', onKey);

    // THE LAYER IS GONE FROM THE STACK NOW, and it leaves the screen over one short breath. The bookkeeping
    // is synchronous on purpose — the count, the layer beneath becoming interactive again and the focus
    // going back are all settled before the animation starts, so nothing can act on a dialog that is on its
    // way out. `.is-closing` also drops its pointer events, so a click during the exit lands on what is real.
    // The class is applied defensively: a synthetic DOM (a unit test's stub) has no class list, and the
    // bookkeeping above is what matters there. `afterExit` already removes the node at once in that case.
    backdrop.classList?.add('is-closing');
    afterExit(backdrop, () => backdrop.remove());

    // THE LAYER BENEATH COMES BACK, exactly as it was — interactive again, and announced again.
    const below = topLayer();
    if (below) {
      below.backdrop.classList.remove('is-covered');
      below.modal.removeAttribute('aria-hidden');
    }

    // Focus goes back to the control that opened this dialog, when the page still has it; otherwise into the layer
    // that is now on top (so a keyboard user is never dropped onto the page behind a modal).
    if (previous && typeof previous.focus === 'function' && previous.isConnected) previous.focus();
    else if (below) focusInto(below.modal);

    // THE CALLER'S OWN EXIT HOOK, once. It runs after the layer is gone so a wizard can stop a wait or
    // refresh the panel without touching a dialog that is still on its way out.
    if (typeof onClose === 'function') {
      try {
        onClose();
      } catch {
        // A close callback must never make dismissal fail.
      }
    }
  }

  backdrop.addEventListener('pointerdown', (event) => {
    // A click on the backdrop dismisses the layer it belongs to — and only if that layer is the one on top.
    if (event.target === backdrop && topLayer()?.id === id) close();
  });
  document.addEventListener('keydown', onKey);

  // Focus the first control, or the dialog itself when it has none — never the page behind it.
  modal.tabIndex = -1;
  focusInto(modal);

  return { body, footer, close };
}

/**
 * Asks for confirmation of a destructive action.
 *
 * @param {string} title
 * @param {string} message - the consequence, in the user's terms.
 * @param {{ confirmLabel?: string, danger?: boolean }} [options]
 * @returns {Promise<boolean>} `true` only when the user confirms.
 */
export function confirmModal(title, message, { confirmLabel = 'Confirm', danger = true } = {}) {
  return new Promise((resolve) => {
    const { body, footer, close } = openModal(title, { iconName: danger ? 'warning' : 'shield' });

    const done = (value) => {
      close();
      resolve(value);
    };

    body.append(el('p', { class: 'modal-text', text: message }));
    footer.append(
      el(
        'div',
        { class: 'modal-actions' },
        button('Cancel', { onclick: () => done(false) }),
        button(confirmLabel, { kind: danger ? 'danger' : 'primary', onclick: () => done(true) })
      )
    );
  });
}

/**
 * Deletes one identified thing, with the standard confirmation.
 *
 * `what` is the item in the user's words ("profile “Casablanca”"), so the confirmation states exactly
 * what disappears — and the sentence says what does NOT: no other record, setting or credential is
 * touched, which is the promise a user needs before pressing a red button.
 */
export function confirmDelete({ title = 'Delete', what, detail = '', confirmLabel = 'Delete' } = {}) {
  const message = detail
    ? `${what} will be deleted. ${detail} Nothing else is affected.`
    : `${what} will be deleted. Nothing else is affected.`;
  return confirmModal(title, message, { confirmLabel, danger: true });
}


/**
 * The standard form dialog: header, description, fields, footer.
 *
 * The submit button locks while the work is in flight (no duplicate submissions), a failure is shown IN
 * the dialog instead of closing it (the typed values survive), and the dialog closes only after the work
 * succeeded. `fields` may be nodes or `{ label, control, hint }` descriptors, which are wrapped in a
 * `.field` so every form in the panel has the same label / control / hint rhythm.
 *
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.desc]
 * @param {string} [options.iconName]
 * @param {''|'auto'} [options.size] - `'auto'` sizes the dialog by its content (see `openModal`).
 * @param {HTMLElement[]|object[]} options.fields
 * @param {string} [options.submitLabel]
 * @param {string} [options.cancelLabel]
 * @param {() => (string|null)} [options.validate]
 * @param {() => Promise<any>} options.run - returning `false` keeps the dialog open without an error.
 * @param {() => void} [options.onDone]
 * @param {{ label: string, run: (helpers: object) => Promise<any> }} [options.secondary] - a second
 *   action in the same footer (Clear). Returning `false` keeps the dialog open.
 */
export function formModal({
  title,
  desc = '',
  iconName = '',
  size = '',
  fields = [],
  body: bodyAlias = [],
  submitLabel = 'Save',
  cancelLabel = 'Close',
  validate = null,
  run,
  onDone = null,
  secondary = null
}) {
  const { body, footer, close } = openModal(title, { desc, iconName, size });
  // `fields` (descriptors or nodes) is the documented shape; `body` stays accepted so older callers
  // keep working without a second implementation of the same dialog.
  const entries = Array.isArray(fields) && fields.length ? fields : Array.isArray(bodyAlias) ? bodyAlias : [];

  const message = el('div', { class: 'modal-error', role: 'alert', hidden: 'hidden' });
  const submit = el('button', { class: 'btn btn-primary', type: 'submit', text: submitLabel });
  const cancel = button(cancelLabel, { onclick: () => close() });

  // An optional SECOND action (Clear, for example). It shares the footer with the submit, so a dialog
  // never grows a second action row of its own, and the two can never run at the same time.
  let secondaryLabel = typeof secondary?.label === 'string' ? secondary.label : '';
  const secondaryButton = secondary?.run
    ? button(secondaryLabel, { size: '', onclick: () => runSecondary() })
    : null;

  const form = el('form', { class: 'modal-form', novalidate: 'novalidate' });
  form.append(...entries.map(toField), message);

  body.append(form);
  footer.append(
    el(
      'div',
      { class: 'modal-actions' },
      el('span', { class: 'modal-actions-spacer' }),
      cancel,
      secondaryButton,
      submit
    )
  );

  /** A descriptor becomes a labelled field; a node is used as it is. */
  function toField(entry) {
    if (!entry || entry.nodeType) return entry;
    const wrapper = el('div', { class: 'field' });
    if (entry.label) wrapper.append(el('label', { text: entry.label }));
    if (entry.control) wrapper.append(entry.control);
    if (entry.hint) wrapper.append(el('p', { class: 'field-hint', text: entry.hint }));
    return wrapper;
  }

  const showError = (text, tone = 'error') => {
    message.hidden = !text;
    message.textContent = text ?? '';
    message.className = text ? `notice is-${tone} modal-error` : 'modal-error';
  };

  /** Locks every action of the dialog while one of them is in flight — no duplicate submissions. */
  const lock = (busy) => {
    submit.disabled = busy;
    cancel.disabled = busy;
    if (secondaryButton) secondaryButton.disabled = busy;
  };

  const submitForm = async () => {
    if (submit.disabled || secondaryButton?.disabled) return;

    const problem = validate ? validate() : null;
    if (problem) {
      showError(problem);
      form.querySelector('input, select, textarea')?.focus();
      return;
    }

    const label = submit.textContent;
    lock(true);
    submit.textContent = `${label}…`;
    showError('');

    try {
      // `false` is the documented "nothing happened" answer: the dialog stays open, with what the user
      // typed, and no error is invented for a step that was simply not completed.
      const outcome = await run();
      if (outcome === false) return;
      close();
      onDone?.();
    } catch (error) {
      // The dialog stays open with what the user typed; the reason is friendly, never a stack trace.
      showError(error?.message || 'Changes could not be saved. Try again.');
    } finally {
      if (submit.isConnected) {
        lock(false);
        submit.textContent = label;
      }
    }
  };

  /**
   * Runs the dialog's SECOND action.
   *
   * It is handed three things and nothing else: `setLabel` (so a two-step confirmation can rename
   * itself), `showMessage` (an inline sentence in the dialog's own message slot) and `close`. Returning
   * `false` means the action did not complete — the dialog stays open, values intact, no error shown —
   * which is how "are you sure?" stays INSIDE this dialog instead of replacing it.
   */
  const runSecondary = async () => {
    if (!secondaryButton || secondaryButton.disabled || submit.disabled) return;

    const label = secondaryLabel;
    lock(true);
    secondaryButton.textContent = `${label}…`;
    showError('');

    try {
      const outcome = await secondary.run({
        setLabel: (next) => {
          secondaryLabel = typeof next === 'string' ? next : secondaryLabel;
          if (secondaryButton.isConnected) secondaryButton.textContent = secondaryLabel;
        },
        showMessage: (text, tone = 'warning') => showError(text ?? '', tone)
      });
      if (outcome === false) return;
      close();
      onDone?.();
    } catch (error) {
      showError(error?.message || 'That action could not be completed. Try again.');
    } finally {
      if (secondaryButton.isConnected) {
        lock(false);
        secondaryButton.textContent = secondaryLabel;
      }
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitForm();
  });
  submit.addEventListener('click', submitForm);

  return { close, submit };
}

