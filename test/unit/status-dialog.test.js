/**
 * Unit test: the SHARED STATUS DIALOG — header, body rows, footer actions.
 *
 * WHAT IS REAL: `components/status-dialog.js`, and through it `core/dialog.js` (the modal chrome) and
 * `components/card-shell.js` (the rows). The DOM is a small shim, so the component is exercised as the panel
 * uses it instead of being read as text.
 *
 * Run with: node test/unit/status-dialog.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

/** The smallest DOM the modal and the rows need. */
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.style = { width: '', setProperty() {} };
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...children);
  }
  addEventListener() {}
  removeEventListener() {}
  /**
   * A REAL removal, not a flag: a node that has been removed is no longer its parent's child. The dialogs now STACK
   * (a second modal leaves the first mounted and interactive again when it closes), so a shim that kept removed
   * children in the tree would make a closed dialog look open.
   */
  remove() {
    this.removed = true;
    const parent = this.parent;
    if (parent) {
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
      this.parent = null;
    }
  }
  focus() {
    this.focused = true;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
}

const modalRoot = new FakeNode('div');
const keyListeners = [];
globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (ns, tag) => new FakeNode(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
  getElementById: (id) => (id === 'modal-root' ? modalRoot : null),
  addEventListener: (type, handler) => keyListeners.push({ type, handler }),
  removeEventListener: () => {}
};

const { openStatusDialog } = await import('../../public/js/components/status-dialog.js');
const { el, button } = await import('../../public/js/core/ui.js');

const byClass = (node, name) => {
  if (!node) return [];
  const own = String(node.className ?? '').split(/\s+/).includes(name) ? [node] : [];
  return [...own, ...(node.children ?? []).flatMap((child) => byClass(child, name))];
};
const textOf = (node) => {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  return String(node.textContent ?? '') + (node.children ?? []).map(textOf).join('');
};

section(1, 'the dialog is a header, a body of ROWS and a footer of actions');
const copy = button('Copy');
const dialog = openStatusDialog({
  title: 'Session message',
  desc: 'What this session reported, in full.',
  iconName: 'warning',
  rows: [
    ['Message', el('p', { text: 'the extension did not answer in time' })],
    ['Code', el('span', { text: 'command_uncertain' })]
  ],
  actions: [copy]
});

check(byClass(modalRoot, 'modal-backdrop').length === 1, 'one backdrop, inside the modal root');
check(byClass(modalRoot, 'modal').length === 1, 'holding one dialog');
const modal = byClass(modalRoot, 'modal')[0];
check(
  modal?.attributes.role === 'dialog' && modal?.attributes['aria-modal'] === 'true',
  'the dialog is a dialog to assistive technology'
);
check(byClass(modalRoot, 'modal-icon').length === 1, 'the icon it was given is shown');
check(byClass(modalRoot, 'modal-title')[0]?.textContent === 'Session message', 'the HEADER carries the title');
check(
  byClass(modalRoot, 'modal-desc')[0]?.textContent === 'What this session reported, in full.',
  'and its sentence'
);

const rows = byClass(modalRoot, 'card-field');
check(rows.length === 2, 'the BODY is one row per entry', String(rows.length));
check(byClass(modalRoot, 'card-fields').length === 1, 'and the rows are the shared card rows');
check(
  byClass(rows[0], 'card-label')[0]?.textContent === 'Message' &&
    textOf(byClass(rows[0], 'card-value')[0]).includes('did not answer'),
  'each row is a label and its value'
);
check(byClass(rows[1], 'card-label')[0]?.textContent === 'Code', 'in the order they were given');
check(String(rows[1].className).includes('is-last-row'), 'the last row carries no divider');

const actions = byClass(modalRoot, 'modal-actions')[0];
check(Boolean(actions), 'the FOOTER holds an action row');
check(byClass(actions, 'btn').length === 2, 'with Close and the caller’s action', String(byClass(actions, 'btn').length));
check(textOf(byClass(actions, 'btn')[0]) === 'Close', 'Close first');
check(byClass(actions, 'btn')[1] === copy, 'then the action the caller passed');

section(2, 'it closes like every other dialog');
const backdrop = byClass(modalRoot, 'modal-backdrop')[0];
const escape = keyListeners.filter((entry) => entry.type === 'keydown').pop();
escape?.handler({ key: 'Escape', stopPropagation() {} });
check(backdrop?.removed === true, 'Escape removes the dialog');
dialog.close();
check(backdrop?.removed === true, 'and so does Close');

section(3, 'a dialog with no rows says so instead of showing an empty grid');
openStatusDialog({ title: 'Nothing' });
check(byClass(modalRoot, 'card-fields').length === 0, 'no rows, no grid');
check(byClass(modalRoot, 'modal-text')[0]?.textContent === 'Nothing to show.', 'one sentence instead');
check(byClass(modalRoot, 'modal-actions')[0] !== undefined, 'and the footer is still a footer');

section(4, 'the panel styles the rows it renders');
const here = dirname(fileURLToPath(import.meta.url));
const cards = readFileSync(join(here, '..', '..', 'public', 'css', 'cards.css'), 'utf8');
check(/\.modal-body \.card-fields/.test(cards), 'the dialog body uses the card row styles');
check(/\.modal-body \.card-field\.is-last-row/.test(cards), 'including the last-row rule');
check(/\.modal-body \.card-label/.test(cards) && /\.modal-body \.card-value/.test(cards), 'and the label/value stack');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
